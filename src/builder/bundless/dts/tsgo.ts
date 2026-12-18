import { chalk, semver, winPath } from '@umijs/utils';
import { createRequire } from 'module';
import path from 'path';
import type * as ts7 from 'typescript7/dist/api/async/api';
import { pathToFileURL } from 'url';
import { logger } from '../../../utils';

type TsgoOptions = {
  cwd: string;
  getOutputDir?: (sourceFile: string) => string | undefined;
};

type DeclarationOutput = {
  file: string;
  content: string;
  sourceFile: string;
};

// Resolve at the project, even when father has its own legacy TypeScript.
export function resolveTsgoApi(cwd: string) {
  const projectRequire = createRequire(path.resolve(cwd, 'package.json'));
  for (const name of ['typescript', '@typescript/native']) {
    try {
      const { version } = projectRequire(`${name}/package.json`);
      if (semver.satisfies(version, '>=7.1.2')) {
        return projectRequire.resolve(`${name}/async`);
      }
    } catch (error: any) {
      if (
        error.code !== 'MODULE_NOT_FOUND' &&
        error.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED'
      ) {
        throw error;
      }
    }
  }
  throw new Error(
    'dts.compiler: "tsgo" requires TypeScript >=7.1.2. Install or upgrade to ' +
      '`typescript@^7.1.2` or `@typescript/native@npm:typescript@^7.1.2`. ' +
      '`@typescript/native-preview` is no longer supported.',
  );
}

function loadTsgoApi(cwd: string): Promise<typeof ts7> {
  const entry = resolveTsgoApi(cwd);
  // Keep native import() for this ESM-only client in father's CommonJS build.
  const importModule = new Function('url', 'return import(url)');
  return importModule(pathToFileURL(entry).href);
}

function getCompilerOptions(config: ts7.ParsedCommandLine, configPath: string) {
  // The parser still returns baseUrl and the directory that declared paths,
  // including when inherited. TS 7 rejects baseUrl during compilation.
  const options: ts7.RawCompilerOptions & { pathsBasePath?: string } = {
    ...config.options,
    declaration: true,
    emitDeclarationOnly: true,
    // Only father writes files. Existing declarations in outDir can also be
    // inputs on a rebuild and must not block in-memory emit with TS5055.
    suppressOutputPathCheck: true,
  };
  if (options.paths) {
    const base =
      options.baseUrl || options.pathsBasePath || path.dirname(configPath);
    options.paths = Object.fromEntries(
      Object.entries(options.paths).map(([pattern, targets]) => [
        pattern,
        targets.map((target) => winPath(path.resolve(base, target))),
      ]),
    );
  }
  delete options.baseUrl;
  if (
    process.env.NODE_ENV === 'development' &&
    options.declarationMap !== false
  ) {
    options.declarationMap = true;
  }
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
  outputFiles: ts7.EmitOutput['outputFiles'],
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

export async function getDeclarationsByTsgo(
  inputFiles: string[],
  opts: TsgoOptions,
  configPath: string,
): Promise<DeclarationOutput[]> {
  const ts = await loadTsgoApi(opts.cwd);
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
    if (config.options.noEmit) {
      logger.warn(
        'tsconfig.json `noEmit` is true, will not emit declaration files!',
      );
      return [];
    }
    const options = getCompilerOptions(config, configPath);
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
