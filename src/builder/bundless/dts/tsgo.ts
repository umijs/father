import { chalk, semver, winPath } from '@umijs/utils';
import { createRequire } from 'module';
import path from 'path';
import type { ParsedCommandLine } from 'typescript';
import type * as ts7 from 'typescript7/dist/api/async/api';
import { pathToFileURL } from 'url';
import { logger } from '../../../utils';
import { emitWithCli, resolveCliEntry } from './tsgoCli';

type TsgoOptions = {
  cwd: string;
  getOutputDir?: (sourceFile: string) => string | undefined;
};

type DeclarationOutput = {
  file: string;
  content: string;
  sourceFile: string;
};

// Prefer a compatible API over any CLI, including an older direct installation
// alongside a newer alias. Never retry a failed compilation with another tool.
export function resolveTsgoCompiler(cwd: string) {
  const projectRequire = createRequire(path.resolve(cwd, 'package.json'));
  const supportsApi =
    'getBuiltinModule' in process &&
    typeof process.getBuiltinModule === 'function';
  let cli: string | undefined;
  for (const name of [
    'typescript',
    '@typescript/native',
    '@typescript/native-preview',
  ]) {
    const preview = name === '@typescript/native-preview';
    let packagePath: string;
    try {
      packagePath = projectRequire.resolve(`${name}/package.json`);
    } catch (error: any) {
      if (
        error.code !== 'MODULE_NOT_FOUND' &&
        error.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED'
      ) {
        throw error;
      }
      continue;
    }
    const { version, bin } = projectRequire(packagePath);
    if (!preview && (!semver.valid(version) || semver.major(version) < 7))
      continue;
    if (supportsApi && !preview && semver.satisfies(version, '>=7.1.2')) {
      return {
        kind: 'api',
        entry: projectRequire.resolve(`${name}/async`),
      } as const;
    }
    cli ??= resolveCliEntry(path.dirname(packagePath), name, bin);
    if (cli && !supportsApi) break;
  }
  if (cli) return { kind: 'cli', entry: cli } as const;
  throw new Error(
    'dts.compiler: "tsgo" requires a native TypeScript compiler. Install ' +
      '`typescript@^7.1.2` or `@typescript/native@npm:typescript@^7.1.2`.',
  );
}

function loadTsgoApi(entry: string): Promise<typeof ts7> {
  // Keep native import() for this ESM-only client in father's CommonJS build.
  const importModule = new Function('url', 'return import(url)');
  return importModule(pathToFileURL(entry).href);
}

function absolutePaths(
  options: {
    paths?: Record<string, string[]>;
    baseUrl?: string;
    pathsBasePath?: unknown;
  },
  configPath: string,
) {
  if (!options.paths) return;
  const base =
    options.baseUrl ||
    (options.pathsBasePath as string) ||
    path.dirname(configPath);
  return Object.fromEntries(
    Object.entries(options.paths).map(([pattern, targets]) => [
      pattern,
      targets.map((target) => winPath(path.resolve(base, target))),
    ]),
  );
}

function declarationOptions(options: {
  noEmit?: boolean;
  declarationMap?: boolean;
}) {
  if (options.noEmit) {
    logger.warn(
      'tsconfig.json `noEmit` is true, will not emit declaration files!',
    );
    return;
  }
  return {
    declaration: true,
    emitDeclarationOnly: true,
    declarationMap:
      options.declarationMap ?? process.env.NODE_ENV === 'development',
  };
}

function getCompilerOptions(config: ts7.ParsedCommandLine, configPath: string) {
  const declarations = declarationOptions(config.options);
  if (!declarations) return;
  // The parser still returns baseUrl and the directory that declared paths,
  // including when inherited. TS 7 rejects baseUrl during compilation.
  const options: ts7.RawCompilerOptions = {
    ...config.options,
    paths: absolutePaths(config.options, configPath),
    ...declarations,
    // Only father writes files. Existing declarations in outDir can also be
    // inputs on a rebuild and must not block in-memory emit with TS5055.
    suppressOutputPathCheck: true,
  };
  delete options.baseUrl;
  return options;
}

function resolveAlias(
  specifier: string,
  paths: Record<string, string[]>,
  declarations: Map<string, string>,
) {
  for (const [pattern, targets] of Object.entries(paths)) {
    const star = pattern.indexOf('*');
    let matched = '';
    if (star === -1) {
      if (pattern !== specifier) continue;
    } else {
      const prefix = pattern.slice(0, star);
      const suffix = pattern.slice(star + 1);
      if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix))
        continue;
      matched = specifier.slice(
        prefix.length,
        specifier.length - suffix.length,
      );
    }

    for (const target of targets) {
      const file = winPath(path.resolve(target.replace('*', matched)));
      for (const base of [file, `${file}/index`]) {
        for (const ext of ['', '.ts', '.tsx', '.mts', '.cts']) {
          const output = declarations.get(base + ext);
          if (output) return output;
        }
      }
    }
  }
}

function rewriteDtsPaths(
  content: string,
  currentDtsFile: string,
  paths: Record<string, string[]>,
  declarations: Map<string, string>,
) {
  return content.replace(
    /(from\s+|import\s*(?:\(\s*)?|module\s+)(['"])([^'"]+)\2/g,
    (raw, prefix: string, quote: string, specifier: string) => {
      const target = resolveAlias(specifier, paths, declarations);
      if (!target) return raw;
      const relative = winPath(
        path.relative(path.dirname(currentDtsFile), target),
      )
        .replace(/\.d\.[cm]?ts$/, '')
        .replace(/\/index$/, '');
      const request = relative.startsWith('.') ? relative : `./${relative}`;
      return `${prefix}${quote}${request}${quote}`;
    },
  );
}

function collectDeclarations(
  outputFiles: ReadonlyMap<string, { sourceFileName?: string; text: string }>,
  inputFiles: string[],
  getOutputDir: TsgoOptions['getOutputDir'],
  paths: ts7.RawCompilerOptions['paths'],
): DeclarationOutput[] {
  const inputs = new Set(inputFiles.map(winPath));
  const declarations = new Map<string, string>();
  const output: DeclarationOutput[] = [];

  // Watch builds and compiler overrides may request only part of the project.
  for (const [fileName, { sourceFileName, text }] of outputFiles) {
    if (!sourceFileName || !/\.d\.[cm]?ts(?:\.map)?$/.test(fileName)) continue;
    const sourceFile = winPath(sourceFileName);
    const file = path.basename(fileName);
    const isMap = file.endsWith('.map');
    const requested = inputs.has(sourceFile);
    if (!requested && (isMap || !paths)) continue;
    const dir = getOutputDir
      ? getOutputDir(sourceFile)
      : path.dirname(fileName);
    if (!dir) continue;
    if (paths && !isMap) declarations.set(sourceFile, path.join(dir, file));
    if (!requested) continue;
    let content = text;
    if (isMap) {
      const map = JSON.parse(text);
      map.file = file.slice(0, -4);
      map.sources = [winPath(path.relative(dir, sourceFile))];
      content = JSON.stringify(map);
    }
    output.push({ file, content, sourceFile });
  }

  if (paths) {
    for (const item of output) {
      if (item.file.endsWith('.map')) continue;
      item.content = rewriteDtsPaths(
        item.content,
        declarations.get(item.sourceFile)!,
        paths,
        declarations,
      );
    }
  }
  return output;
}

export async function getDeclarationsByTsgoCli(
  inputFiles: string[],
  opts: TsgoOptions,
  config: ParsedCommandLine,
  entry: string,
): Promise<DeclarationOutput[]> {
  const declarations = declarationOptions(config.options);
  if (!declarations) return [];
  const paths = absolutePaths(
    config.options,
    config.options.configFilePath as string,
  );
  const output = await emitWithCli(entry, opts.cwd, {
    ...config,
    options: { ...config.options, ...declarations, paths },
  });
  return collectDeclarations(output, inputFiles, opts.getOutputDir, paths);
}

export async function getDeclarationsByTsgo(
  inputFiles: string[],
  opts: TsgoOptions,
  configPath: string,
  entry: string,
): Promise<DeclarationOutput[]> {
  const ts = await loadTsgoApi(entry);
  const api = new ts.API({ cwd: opts.cwd });
  const report = (diagnostics: readonly ts7.Diagnostic[]) => {
    if (!diagnostics.length) return;
    const sorted = ts.sortAndDeduplicateDiagnostics(diagnostics);
    const message = ts.formatDiagnostics(sorted, api).trim();
    if (sorted.some((d) => d.category === ts.DiagnosticCategory.Error)) {
      logger.error(chalk.gray('[tsgo]'), message);
      throw new Error('Declaration generation failed.');
    }
    logger.warn(chalk.gray('[tsgo]'), message);
  };

  try {
    const config = await api.parseConfigFile(configPath);
    report(config.errors);
    const options = getCompilerOptions(config, configPath);
    if (!options) return [];
    const program = await api.createProgram(config.fileNames, options, {
      projectReferences: config.projectReferences,
    });
    try {
      // Emit diagnostics alone do not include all type errors.
      const diagnostics = await Promise.all([
        program.getProgramDiagnostics(),
        program.getSyntacticDiagnostics(),
        program.getGlobalDiagnostics(),
        program.getSemanticDiagnostics(),
      ]);
      report(diagnostics.flat());
      const result = await program.emitToString(ts.EmitOnly.OnlyDts);
      report(result.diagnostics);
      return collectDeclarations(
        result.outputFiles,
        inputFiles,
        opts.getOutputDir,
        options.paths,
      );
    } finally {
      await program.dispose();
    }
  } finally {
    await api.close();
  }
}
