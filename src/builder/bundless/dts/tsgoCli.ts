import { chalk, winPath } from '@umijs/utils';
import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';
import type { ParsedCommandLine } from 'typescript';
import { promisify } from 'util';
import { getCachePath, logger } from '../../../utils';

const execFileAsync = promisify(execFile);
const warnedProjects = new Set<string>();

export function resolveCliEntry(
  dir: string,
  name: string,
  bin?: string | Record<string, string>,
) {
  const command = name === '@typescript/native-preview' ? 'tsgo' : 'tsc';
  const declared = typeof bin === 'string' ? bin : bin?.[command];
  // Node on Windows and older Node versions need the JS entry behind an
  // extensionless ESM shim. Some preview releases only shipped bin/tsgo.js.
  for (const candidate of [
    declared && path.extname(declared) ? declared : undefined,
    `lib/${command}.js`,
    declared,
    `bin/${command}.js`,
    `bin/${command}`,
  ]) {
    if (!candidate) continue;
    const entry = path.resolve(dir, candidate);
    if (fs.existsSync(entry)) return entry;
  }
}

// Temporary compatibility path for older compiler packages and Node runtimes.
export async function emitWithCli(
  entry: string,
  cwd: string,
  config: ParsedCommandLine,
) {
  if (!warnedProjects.has(cwd)) {
    warnedProjects.add(cwd);
    logger.warn(
      '[tsgo] Using the legacy CLI. This fallback will be removed in a future release. ' +
        'Use TypeScript >=7.1.2 and Node.js with process.getBuiltinModule ' +
        '(20.16+ on Node 20, 22.3+ on Node 22, or a later LTS) for the Compiler API.',
    );
  }

  const ts: typeof import('typescript') = require('typescript');
  const configPath = config.options.configFilePath as string;
  const parent = path.resolve(cwd, getCachePath());
  fs.mkdirSync(parent, { recursive: true });
  const declarationDir = fs.mkdtempSync(path.join(parent, 'tsgo-dts-'));
  try {
    const rootDir = config.options.rootDir || path.dirname(configPath);
    const options = {
      rootDir,
      declarationDir,
      declaration: true,
      declarationMap: config.options.declarationMap,
      emitDeclarationOnly: true,
    };
    const project = path.join(declarationDir, 'tsconfig.json');
    // Keep relative compiler options anchored at the original config. The
    // temporary project needs an explicit file list and TS 7-compatible paths.
    fs.writeFileSync(
      project,
      JSON.stringify({
        extends: configPath,
        compilerOptions: {
          ...options,
          paths: config.options.paths,
          baseUrl: null,
          tsBuildInfoFile:
            config.options.incremental || config.options.composite
              ? path.join(declarationDir, 'tsconfig.tsbuildinfo')
              : undefined,
        },
        files: config.fileNames,
        include: [],
      }),
    );
    await execFileAsync(
      process.execPath,
      [entry, '--project', project, '--declarationDir', declarationDir],
      { cwd, maxBuffer: 64 * 1024 * 1024 },
    );

    const parsed = { ...config, options: { ...config.options, ...options } };
    const output = new Map<string, { sourceFileName: string; text: string }>();
    for (const sourceFileName of parsed.fileNames) {
      for (const file of ts.getOutputFileNames(parsed, sourceFileName, false)) {
        if (/\.d\.[cm]?ts(?:\.map)?$/.test(file) && fs.existsSync(file)) {
          output.set(winPath(file), {
            sourceFileName,
            text: fs.readFileSync(file, 'utf8'),
          });
        }
      }
    }
    return output;
  } catch (error: any) {
    const message = [error.stdout, error.stderr].filter(Boolean).join('\n');
    if (!message) throw error;
    logger.error(chalk.gray('[tsgo]'), message.trim());
    throw new Error('Declaration generation failed.');
  } finally {
    fs.rmSync(declarationDir, { recursive: true, force: true });
  }
}
