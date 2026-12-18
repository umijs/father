import {
  chalk,
  chokidar,
  debug,
  glob,
  lodash,
  rimraf,
  winPath,
} from '@umijs/utils';
import fs from 'fs';
import path from 'path';
import {
  DEBUG_BUNDLESS_NAME,
  DEFAULT_BUNDLESS_IGNORES,
  WATCH_DEBOUNCE_STEP,
} from '../../constants';
import { logger } from '../../utils';
import type { BundlessConfigProvider } from '../config';
import getDeclarations, { withTsconfigCache } from './dts';
import type { IDeclarationResult, ILoaderArgs } from './loaders';
import runLoaders from './loaders';
import { IJSTransformer, IJSTransformerFn } from './loaders/types';
import {
  finalizeOutputs,
  getDeclarationFile,
  getOutputFile,
  getRuntimePath,
} from './output';
import createParallelLoader from './parallelLoader';

const debugLog = debug(DEBUG_BUNDLESS_NAME);
let parallelLoader: ReturnType<typeof createParallelLoader> | undefined;
/**
 * loader item type
 */
interface ILoaderItem {
  id: string;
  test: string | RegExp | ((path: string) => boolean);
  loader: string;
  options?: Record<string, any>;
}

export type Loaders = ILoaderItem[];

const loaders: ILoaderItem[] = [];

/**
 * add loader
 * @param item  loader item
 */
export function addLoader(item: ILoaderItem) {
  // only support simple test type currently, because the webpack condition is too complex
  // refer: https://github.com/webpack/webpack/blob/0f6c78cca174a73184fdc0d9c9c2bd376b48557c/lib/rules/RuleSetCompiler.js#L211
  if (
    !['string', 'function'].includes(typeof item.test) &&
    !(item.test instanceof RegExp)
  ) {
    throw new Error(
      `Unsupported loader test in \`${item.id}\`, only string, function and regular expression are available.`,
    );
  }

  loaders.push(item);
}

const transformers: Record<string, IJSTransformer> = {};

export interface ITransformerItem {
  id: string;
  transformer: string;
}

export type Transformers = Record<string, IJSTransformer>;

/**
 * add javascript transformer
 * @param item
 */
export function addTransformer(item: ITransformerItem) {
  const mod = require(item.transformer);
  const transformer: IJSTransformerFn = mod.default || mod;
  transformers[item.id] = {
    fn: transformer,
    resolvePath: item.transformer,
  };
}

/**
 * replace extension for path
 */
function replacePathExt(filePath: string, ext: string) {
  const parsed = path.parse(filePath);

  return path.join(parsed.dir, `${parsed.name}${ext}`);
}

/**
 * transform specific files
 */
function transformFiles(
  files: string[],
  opts: {
    cwd: string;
    configProvider: BundlessConfigProvider;
    watch?: true;
    incremental?: boolean;
  },
): Promise<number> {
  return withTsconfigCache(() => runTransformFiles(files, opts));
}

async function runTransformFiles(
  files: string[],
  opts: Parameters<typeof transformFiles>[1],
) {
  try {
    let count = 0;
    const outputs: { file: string; sourceFile: string }[] = [];
    let bundlessPromises = [];
    let declarationFileMap = new Map<
      string,
      {
        outputDir: string;
        compiler?: IDeclarationResult[2];
        failOnError?: boolean;
      }
    >();

    // process all matched items
    for (let item of files) {
      const config = opts.configProvider.getConfigForFile(item);
      const itemAbsPath = path.join(opts.cwd, item);

      if (config) {
        let itemDistPath = path.join(
          config.output!,
          path.relative(config.input, item),
        );
        let itemDistAbsPath = config.autoExtension
          ? getOutputFile(itemAbsPath, opts.cwd, opts.configProvider)
          : path.join(opts.cwd, itemDistPath);
        if (config.autoExtension)
          itemDistPath = path.relative(opts.cwd, itemDistAbsPath);
        outputs.push({
          file: /\.d\.[cm]?ts$/.test(itemDistAbsPath)
            ? itemDistAbsPath
            : getRuntimePath(itemDistAbsPath),
          sourceFile: itemAbsPath,
        });
        const parentPath = path.dirname(itemDistAbsPath);

        // create parent directory if not exists
        if (!fs.existsSync(parentPath)) {
          fs.mkdirSync(parentPath, { recursive: true });
        }
        const loaderArgs: ILoaderArgs = {
          fileAbsPath: itemAbsPath,
          fileDistPath: itemDistPath,
          loaders,
          transformers,
          opts: {
            config,
            pkg: opts.configProvider.pkg,
            cwd: opts.cwd,
            itemDistAbsPath,
          },
        };
        if (config.parallel) {
          parallelLoader ||= createParallelLoader();
          for (const key in transformers) {
            if (loaderArgs.transformers.hasOwnProperty(key)) {
              delete transformers[key].fn;
            }
          }
          bundlessPromises.push(parallelLoader.run(loaderArgs));
        } else {
          bundlessPromises.push(runLoaders(loaderArgs));
        }
        count += 1;
      } else {
        debugLog(`No config matches ${chalk.gray(item)}, skip`);
      }
    }
    const results = await Promise.all(bundlessPromises);
    lodash.forEach(results, (item) => {
      if (item) {
        // Match TypeScript's slash-separated source names for both output
        // directory lookups and failOnError checks. Keep output dirs native.
        declarationFileMap.set(winPath(item[0]), {
          outputDir: item[1],
          compiler: item[2],
          failOnError: item[3],
        });
      }
    });

    if (declarationFileMap.size) {
      logger.quietExpect.event(
        `Generate declaration file${declarationFileMap.size > 1 ? 's' : ''}...`,
      );
      const declarationGroups = lodash.groupBy(
        [...declarationFileMap.entries()],
        ([, meta]) => meta.compiler || 'tsc',
      );

      for (const [compiler, entries] of Object.entries(declarationGroups)) {
        const outputDirs = new Map(
          entries.map(([file, meta]) => [file, meta.outputDir]),
        );
        const strictFiles = entries
          .filter(([, meta]) => meta.failOnError)
          .map(([file]) => file);
        const declarations = await getDeclarations(
          entries.map(([file]) => file),
          {
            cwd: opts.cwd,
            compiler: compiler as IDeclarationResult[2],
            getOutputDir(sourceFile) {
              const dir = outputDirs.get(sourceFile);
              if (dir) return dir;
              // An unchanged alias target can be relocated by an override.
              const relative = winPath(path.relative(opts.cwd, sourceFile));
              if (opts.configProvider.getConfigForFile(relative)) {
                return path.dirname(
                  getOutputFile(sourceFile, opts.cwd, opts.configProvider),
                );
              }
            },
            failOnError: strictFiles.length > 0,
          },
        );

        if (strictFiles.length) {
          const declaredFiles = new Set(
            declarations
              .filter(({ file }) => /\.d\.[cm]?ts$/.test(file))
              .map(({ sourceFile }) => winPath(sourceFile)),
          );
          const missingFiles = strictFiles.filter(
            (file) => !declaredFiles.has(file),
          );
          if (missingFiles.length) {
            const paths = missingFiles
              .map((file) => winPath(path.relative(opts.cwd, file)))
              .join('\n');
            throw new Error(
              `Declaration generation failed. No declaration files emitted for:\n${paths}`,
            );
          }
        }

        declarations.forEach((item) => {
          const config = opts.configProvider.getConfigForFile(
            winPath(path.relative(opts.cwd, item.sourceFile)),
          )!;
          const filename = config.autoExtension
            ? getDeclarationFile(
                item.file,
                getOutputFile(item.sourceFile, opts.cwd, opts.configProvider),
              )
            : item.file;
          const file = path.join(outputDirs.get(item.sourceFile)!, filename);
          fs.writeFileSync(file, item.content, 'utf-8');
          outputs.push({ file, sourceFile: item.sourceFile });
        });
      }
    }

    // Run after all JS, assets and declarations exist, including cache hits.
    finalizeOutputs(outputs, opts.cwd, opts.configProvider);

    return count;
  } catch (err: any) {
    if (opts.watch) {
      logger.error(err.message);
      return 0;
    } else {
      throw err;
    }
  }
}

// overload normal/watch mode
function bundless(
  opts: Omit<Parameters<typeof transformFiles>[1], 'watch'>,
): Promise<void>;
function bundless(
  opts: Parameters<typeof transformFiles>[1],
): Promise<chokidar.FSWatcher>;

async function bundless(
  opts: Parameters<typeof transformFiles>[1],
): Promise<void | chokidar.FSWatcher> {
  const statusText = `Bundless for ${chalk.yellow(
    opts.configProvider.input,
  )} directory to ${chalk.yellow(
    opts.configProvider.configs[0].format,
  )} format`;

  logger.info(statusText);

  const startTime = Date.now();
  let count = 0;
  if (!opts.incremental) {
    const matches = glob.sync(`${opts.configProvider.input}/**`, {
      cwd: opts.cwd,
      ignore: DEFAULT_BUNDLESS_IGNORES,
      nodir: true,
    });
    count = await transformFiles(matches, opts);
  }

  if (!opts.watch) {
    // output result for normal mode
    logger.quietExpect.event(
      `Transformed successfully in ${
        Date.now() - startTime
      } ms (${count} files)`,
    );
  } else {
    // watching for watch mode
    logger.quietExpect.event(
      `Start watching ${opts.configProvider.input} directory...`,
    );

    // debounce transform to combine multiple changes
    const handleTransform = (() => {
      const pendingSet = new Set<string>();
      const startTransform = lodash.debounce(() => {
        transformFiles([...pendingSet], opts);
        pendingSet.clear();
        logger.quietOnly.info(statusText);
      }, WATCH_DEBOUNCE_STEP);

      return (filePath: string) => {
        pendingSet.add(filePath);
        startTransform();
      };
    })();
    const watcher = chokidar
      .watch(opts.configProvider.input, {
        cwd: opts.cwd,
        ignoreInitial: true,
        ignored: DEFAULT_BUNDLESS_IGNORES,
        // to avoid catch temp file from some special file-system
        // ex. a.txt => a.txt.12344345 in CloudIDE
        awaitWriteFinish: {
          stabilityThreshold: 20,
          pollInterval: 10,
        },
      })
      .on('add', handleTransform)
      .on('change', handleTransform)
      .on('unlink', (rltFilePath) => {
        const isTsFile = /\.tsx?$/.test(rltFilePath);
        const config = opts.configProvider.getConfigForFile(rltFilePath);

        // no config means it was ignored in current compile-time
        // such as esm file in cjs compile-time
        if (config) {
          const fileDistAbsPath = path.join(
            opts.cwd,
            config.output!,
            path.relative(config.input, rltFilePath),
          );
          // TODO: collect real emit files
          const emitted = getOutputFile(
            path.resolve(opts.cwd, rltFilePath),
            opts.cwd,
            opts.configProvider,
          );
          const relatedFiles = config.autoExtension
            ? [
                emitted,
                `${emitted}.map`,
                ...(isTsFile && !/\.d\.ts$/.test(rltFilePath)
                  ? [
                      getDeclarationFile(
                        replacePathExt(emitted, '.d.ts'),
                        emitted,
                      ),
                      getDeclarationFile(
                        replacePathExt(emitted, '.d.ts.map'),
                        emitted,
                      ),
                    ]
                  : []),
              ]
            : isTsFile
            ? [
                replacePathExt(fileDistAbsPath, '.js'),
                replacePathExt(fileDistAbsPath, '.d.ts'),
                replacePathExt(fileDistAbsPath, '.d.ts.map'),
              ]
            : [fileDistAbsPath];
          const relatedMainFile = relatedFiles.find((item) =>
            fs.existsSync(item),
          );

          if (relatedMainFile) {
            relatedFiles.forEach((file) => rimraf.sync(file));
            logger.quietExpect.event(
              `Bundless ${chalk.gray(
                path.relative(opts.cwd, relatedMainFile),
              )} is removed`,
            );
          }
        }
      })
      .on('unlinkDir', (rltDirPath: string) => {
        const config = opts.configProvider.getConfigForFile(rltDirPath);

        // no config means it was ignored in current compile-time
        // such as esm file in cjs compile-time
        if (config) {
          const dirDistAbsPath = path.join(
            opts.cwd,
            config.output!,
            path.relative(config.input, rltDirPath),
          );

          // there are file removal logs above, so we don't need to log here
          rimraf.sync(dirDistAbsPath);
        }
      });

    return watcher;
  }
}

export default bundless;
