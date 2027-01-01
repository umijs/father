import { chalk, fsExtra, winPath } from '@umijs/utils';
import { AsyncLocalStorage } from 'async_hooks';
import fs from 'fs';
import path from 'path';
import tsPathsTransformer from 'typescript-transform-paths';
import { IFatherDtsCompilerTypes } from '../../../types';
import { getCache, getCachePath, logger } from '../../../utils';
import { getContentHash } from '../../utils';
import {
  getDeclarationsByTsgo,
  getDeclarationsByTsgoCli,
  resolveTsgoCompiler,
} from './tsgo';

const tsconfigCache = new AsyncLocalStorage<{
  paths: Map<string, string | undefined>;
  configs: Map<string, import('typescript').ParsedCommandLine>;
}>();

// Limit reuse to a file batch so watch rebuilds also pick up changes to
// extended configs and the files matched by include/exclude.
export function withTsconfigCache<T>(callback: () => T): T {
  return tsconfigCache.run({ paths: new Map(), configs: new Map() }, callback);
}

type ParsedTsconfig = ReturnType<typeof getTsconfig>;

/**
 * get tsconfig.json path for specific path
 */
export function getTsconfigPath(cwd: string) {
  const cache = tsconfigCache.getStore()?.paths;
  const cacheKey = JSON.stringify([
    path.resolve(cwd),
    process.env.FATHER_TSCONFIG_NAME,
  ]);
  if (cache?.has(cacheKey)) return cache.get(cacheKey);

  // use require() rather than import(), to avoid jest runner to fail
  // ref: https://github.com/nodejs/node/issues/35889
  const ts: typeof import('typescript') = require('typescript');

  const configPath = ts.findConfigFile(
    cwd,
    ts.sys.fileExists,
    process.env.FATHER_TSCONFIG_NAME,
  );
  cache?.set(cacheKey, configPath);
  return configPath;
}

/**
 * get parsed tsconfig.json for specific path
 * ref: https://github.com/privatenumber/get-tsconfig#how-can-i-use-typescript-to-parse-tsconfigjson
 * NOTE: the result is shared by all callers within a `withTsconfigCache` batch,
 * copy it before making any changes
 */
export function getTsconfig(cwd: string) {
  // use require() rather than import(), to avoid jest runner to fail
  // ref: https://github.com/nodejs/node/issues/35889
  const ts: typeof import('typescript') = require('typescript');
  const tsconfigPath = getTsconfigPath(cwd);

  if (tsconfigPath) {
    const cache = tsconfigCache.getStore()?.configs;
    const cacheKey = path.resolve(tsconfigPath);
    const cached = cache?.get(cacheKey);
    if (cached) return cached;

    const tsconfigFile = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
    const config = ts.parseJsonConfigFileContent(
      tsconfigFile.config,
      ts.sys,
      path.dirname(tsconfigPath),
      undefined,
      // specify config file path like tsc, to ensure type roots behavior same as tsc
      // ref: https://github.com/microsoft/TypeScript/blob/0464e91c8b67579a4ed840e5783575a493c958e0/src/compiler/program.ts#L2325
      tsconfigPath,
    );
    cache?.set(cacheKey, config);
    return config;
  }
}

export function getTsconfigDisplayPath(
  cwd: string,
  config: NonNullable<ParsedTsconfig>,
) {
  const file = config.options.configFilePath;
  return typeof file === 'string'
    ? winPath(path.relative(cwd, file))
    : 'tsconfig.json';
}

function getTransformPaths(tsconfig: NonNullable<ParsedTsconfig>, cwd: string) {
  const transformPaths: Record<string, string[]> = {};

  // remove paths which out of cwd, to avoid transform to relative path by ts-paths-transformer
  Object.keys(tsconfig.options.paths || {}).forEach((item) => {
    const pathAbsTarget = path.resolve(
      tsconfig.options.pathsBasePath as string,
      tsconfig.options.paths![item][0],
    );

    if (winPath(pathAbsTarget).startsWith(`${winPath(cwd)}/`)) {
      transformPaths[item] = tsconfig.options.paths![item];
    } else {
      logger.debug(
        `Skip transform ${item} from tsconfig.paths, because it's out of cwd.`,
      );
    }
  });

  return transformPaths;
}

/**
 * get declarations for specific files
 */
export default async function getDeclarations(
  inputFiles: string[],
  opts: {
    cwd: string;
    compiler?: `${IFatherDtsCompilerTypes}`;
    getOutputDir?: (sourceFile: string) => string | undefined;
    failOnError?: boolean;
  },
) {
  if (opts.compiler === IFatherDtsCompilerTypes.TSGO) {
    const configPath = getTsconfigPath(opts.cwd);
    if (!configPath) return [];
    const compiler = resolveTsgoCompiler(opts.cwd);
    if (compiler.kind === 'api') {
      return getDeclarationsByTsgo(
        inputFiles,
        opts,
        configPath,
        compiler.entry,
      );
    }
    return getDeclarationsByTsgoCli(
      inputFiles,
      opts,
      getTsconfig(opts.cwd)!,
      compiler.entry,
    );
  }

  const cache = getCache('bundless-dts');
  const enableCache = process.env.FATHER_CACHE !== 'none';
  const tscCacheDir = path.join(opts.cwd, getCachePath(), 'tsc');
  if (enableCache) {
    // make tsc cache dir
    fsExtra.ensureDirSync(tscCacheDir);
  }

  const output: { file: string; content: string; sourceFile: string }[] = [];
  // use require() rather than import(), to avoid jest runner to fail
  // ref: https://github.com/nodejs/node/issues/35889
  const ts: typeof import('typescript') = require('typescript');
  const parsedTsconfig = getTsconfig(opts.cwd);
  // Declaration generation adjusts compiler options for its own emit. Keep
  // those changes out of the configuration shared with loaders in this batch.
  const tsconfig = parsedTsconfig && {
    ...parsedTsconfig,
    options: { ...parsedTsconfig.options },
  };

  if (tsconfig) {
    const configName = getTsconfigDisplayPath(opts.cwd, tsconfig);

    // check tsconfig error
    /* istanbul ignore if -- @preserve */
    if (tsconfig.errors.length) {
      throw new Error(
        `Error parsing ${configName} content: ${chalk.redBright(
          ts.flattenDiagnosticMessageText(tsconfig.errors[0].messageText, '\n'),
        )}`,
      );
    }

    // warn if noEmit is true
    /* istanbul ignore if -- @preserve */
    if (tsconfig.options.declaration && tsconfig.options.noEmit === true) {
      logger.warn(
        `${configName} \`noEmit\` is true, will not emit declaration files!`,
      );

      return output;
    }

    // enable declarationMap by default in development mode
    if (
      process.env.NODE_ENV === 'development' &&
      tsconfig.options.declaration &&
      tsconfig.options.declarationMap !== false
    ) {
      tsconfig.options.declarationMap = true;
    }

    const transformPaths = getTransformPaths(tsconfig, opts.cwd);

    // enable incremental for cache
    if (enableCache && typeof tsconfig.options.incremental === 'undefined') {
      tsconfig.options.incremental = true;
      tsconfig.options.tsBuildInfoFile = path.join(
        tscCacheDir,
        'dts.tsbuildinfo',
      );
    }

    const tsHost = ts.createIncrementalCompilerHost(tsconfig.options);
    const useDefaultBuildInfo =
      tsconfig.options.incremental === true &&
      tsconfig.options.tsBuildInfoFile === undefined;
    const createHash = tsHost.createHash;
    if (useDefaultBuildInfo && createHash) {
      // Father redirects declarations. Keep its file versions and emit
      // signatures distinct so tsc won't skip writing its own outputs.
      tsHost.createHash = (text) => createHash(`father-dts:${text}`);
    }

    const cacheKeys = inputFiles.reduce<Record<string, string>>(
      (ret, file) => ({
        ...ret,
        // format: {path:contenthash}
        [file]: [file, getContentHash(fs.readFileSync(file, 'utf-8'))].join(
          ':',
        ),
      }),
      {},
    );
    const cacheRets: Record<string, typeof output> = {};

    tsHost.writeFile = (fileName, content, _a, _b, sourceFiles) => {
      const sourceFile = sourceFiles?.[0].fileName;

      if (fileName === tsconfig.options.tsBuildInfoFile) {
        // save incremental cache
        fsExtra.writeFileSync(tsconfig.options.tsBuildInfoFile, content);
      } else if (
        enableCache &&
        useDefaultBuildInfo &&
        fileName.endsWith('.tsbuildinfo')
      ) {
        fsExtra.ensureDirSync(path.dirname(fileName));
        fsExtra.writeFileSync(fileName, content);
      } else if (sourceFile) {
        // write d.ts & d.ts.map and save cache
        const ret = {
          file: path.basename(fileName),
          content,
          sourceFile,
        };

        // only collect dts for input files, to avoid output error in watch mode
        // ref: https://github.com/umijs/father-next/issues/43
        if (inputFiles.includes(sourceFile)) {
          const index = output.findIndex(
            (out) => out.file === ret.file && out.sourceFile === ret.sourceFile,
          );
          if (index > -1) {
            output.splice(index, 1, ret);
          } else {
            output.push(ret);
          }
        }

        // group cache by file (d.ts & d.ts.map)
        // always save cache even if it's not input file, to avoid cache miss
        // because it probably can be used in next bundless run
        const cacheKey =
          cacheKeys[sourceFile] ||
          [
            sourceFile,
            getContentHash(fs.readFileSync(sourceFile, 'utf-8')),
          ].join(':');

        cacheRets[cacheKey] ??= [];
        cacheRets[cacheKey].push(ret);
      }
    };

    // use cache first
    inputFiles.forEach((file) => {
      const cacheRet = cache.getSync(cacheKeys[file], '');
      if (cacheRet) {
        output.push(...cacheRet);
      }
    });

    let rootNames = tsconfig.fileNames;
    if (
      enableCache &&
      useDefaultBuildInfo &&
      tsconfig.options.emitDeclarationOnly
    ) {
      // tsc -b can skip a declaration-only project before comparing hashes.
      // An in-memory root distinguishes Father's redirected emit from tsc's
      // project without changing the user's compiler options or writing files.
      const { readFile, fileExists } = tsHost;
      let marker = winPath(path.join(tscCacheDir, 'father.d.ts'));
      while (fileExists(marker)) marker += '.d.ts';
      tsHost.readFile = (file) =>
        file === marker ? 'export {};' : readFile(file);
      tsHost.fileExists = (file) => file === marker || fileExists(file);
      rootNames = [...rootNames, marker];
    }

    const incrProgram = ts.createIncrementalProgram({
      rootNames,
      options: tsconfig.options,
      host: tsHost,
    });

    // using ts-paths-transformer to transform tsconfig paths to relative path
    // reason: https://github.com/microsoft/TypeScript/issues/30952
    // ref: https://www.npmjs.com/package/typescript-transform-paths
    // proxy pathsPatterns to avoid transform paths out of cwd
    // ref: https://github.com/LeDDGroup/typescript-transform-paths/blob/06c317839ca2f2426ad5c39c640e231f739af115/src/transformer.ts#L136-L140
    const proxyTs = new Proxy(ts, {
      get(target: any, prop) {
        // typescript internal method since 4.4.x
        const PROXY_KEY = 'tryParsePatterns';

        return prop === PROXY_KEY
          ? () => target[PROXY_KEY](transformPaths)
          : target[prop];
      },
    });
    const program = incrProgram.getProgram();
    const transformers = {
      afterDeclarations: [
        tsPathsTransformer(
          program,
          { afterDeclarations: true },
          // specific typescript instance, because this plugin is incompatible with typescript@4.9.x currently
          // but some project may declare typescript and some dependency manager will hoist project's typescript
          // rather than father's typescript for this plugin
          { ts: proxyTs },
        ),
      ],
    };
    const emitDeclarations = (source?: import('typescript').SourceFile) => {
      const emitter = source ? program : incrProgram;
      return emitter.emit(source, undefined, undefined, true, transformers);
    };
    const result = emitDeclarations();
    const emitDiagnostics = [...result.diagnostics];

    // The project's build info can outlive Father's declaration cache. Use
    // the underlying program for inputs the incremental builder skipped.
    if (useDefaultBuildInfo && !result.emitSkipped) {
      const declarations = new Set<string>();
      const maps = new Set<string>();
      for (const item of output) {
        (item.file.endsWith('.map') ? maps : declarations).add(item.sourceFile);
      }
      for (const file of inputFiles) {
        if (
          declarations.has(file) &&
          (!tsconfig.options.declarationMap || maps.has(file))
        ) {
          continue;
        }
        const source = program.getSourceFile(file);
        if (source) {
          emitDiagnostics.push(...emitDeclarations(source).diagnostics);
        }
      }
    }

    // save cache
    // why save cache before check compile error?
    // because ts compiler will compile files incrementally in the next time, so the correct d.ts files may lost if not save cache
    // and don't worry the wrong d.ts save to cache, it will be override by the new content in the next time
    Object.keys(cacheRets).forEach((key) => cache.setSync(key, cacheRets[key]));

    // check compile error
    // ref: https://github.com/microsoft/TypeScript/wiki/Using-the-Compiler-API#a-minimal-compiler
    const allDiagnostics = ts
      .getPreEmitDiagnostics(program)
      .concat(emitDiagnostics);
    // An error outside the build inputs can block declaration emit for the
    // whole project. Cached declarations can hide that failure.
    const emitBlocked =
      opts.failOnError && tsconfig.options.noEmitOnError && result.emitSkipped;
    const diagnostics = emitBlocked
      ? ts.sortAndDeduplicateDiagnostics(allDiagnostics)
      : allDiagnostics.filter(
          (d) => !d.file || inputFiles.includes(d.file.fileName),
        );

    /* istanbul ignore if -- @preserve */
    if (diagnostics.length) {
      diagnostics.forEach((d) => {
        const fragments: string[] = [];

        // show file path & line number
        if (d.file && d.start) {
          const rltPath = winPath(path.relative(opts.cwd, d.file!.fileName));
          const loc = ts.getLineAndCharacterOfPosition(d.file!, d.start!);

          fragments.push(
            `${chalk.blueBright(rltPath)}:${
              // correct line number & column number, ref: https://github.com/microsoft/TypeScript/blob/93f2d2b9a1b2f8861b49d76bb5e58f6e9f2b56ee/src/compiler/tracing.ts#L185
              `${chalk.yellow(loc.line + 1)}:${chalk.yellow(
                loc.character + 1,
              )} -`
            }`,
          );
        }

        // show error code
        fragments.push(chalk.gray(`TS${d.code}:`));
        // show error message
        fragments.push(ts.flattenDiagnosticMessageText(d.messageText, '\n'));

        logger.error(fragments.join(' '));
      });
      throw new Error('Declaration generation failed.');
    }
  }

  return output;
}
