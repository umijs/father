import { execFileSync, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { resolveTsgoCompiler } from '../src/builder/bundless/dts/tsgo';
import { distToMap } from './utils';

const CASE_DIR = path.join(__dirname, 'fixtures/tsgo-dts');

describe('resolve the project TypeScript compiler', () => {
  let cwd: string;

  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'father-tsgo-'));
  });

  afterEach(() => {
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  function install(name: string, version: string) {
    const dir = path.join(cwd, 'node_modules', name);
    const bin = name === '@typescript/native-preview' ? 'tsgo' : 'tsc';
    fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'typescript',
        version,
        bin: { [bin]: `./bin/${bin}` },
        exports: { './package.json': './package.json', './async': './api.js' },
      }),
    );
    fs.writeFileSync(path.join(dir, 'api.js'), '');
    fs.writeFileSync(path.join(dir, 'bin', bin), '');
    fs.writeFileSync(path.join(dir, 'lib', `${bin}.js`), '');
    // Windows may expand an 8.3 temporary directory during module resolution.
    return {
      api: expect.stringContaining(path.join('node_modules', name, 'api.js')),
      cli: expect.stringContaining(
        path.join('node_modules', name, 'lib', `${bin}.js`),
      ),
    };
  }

  test('prefers a direct installation over the native alias', () => {
    const direct = install('typescript', '7.1.2');
    install('@typescript/native', '7.1.3');
    expect(resolveTsgoCompiler(cwd)).toEqual({
      kind: 'api',
      entry: direct.api,
    });
  });

  test('uses the alias when the direct installation is too old', () => {
    install('typescript', '7.0.2');
    const alias = install('@typescript/native', '7.1.2');
    expect(resolveTsgoCompiler(cwd)).toEqual({ kind: 'api', entry: alias.api });
  });

  test('prefers the direct TypeScript 7 CLI over the alias and preview', () => {
    const direct = install('typescript', '7.0.2');
    install('@typescript/native', '7.1.1');
    install('@typescript/native-preview', '7.2.0');
    expect(resolveTsgoCompiler(cwd)).toEqual({
      kind: 'cli',
      entry: direct.cli,
    });
  });

  test('supports the TypeScript 7.0 CLI under the native alias', () => {
    install('typescript', '6.0.2');
    const alias = install('@typescript/native', '7.0.2');
    expect(resolveTsgoCompiler(cwd)).toEqual({ kind: 'cli', entry: alias.cli });
  });

  test('never runs the TypeScript 6 CLI or the preview API', () => {
    install('typescript', '6.0.2');
    install('@typescript/native', '6.0.2');
    const preview = install('@typescript/native-preview', '7.2.0');
    expect(resolveTsgoCompiler(cwd)).toEqual({
      kind: 'cli',
      entry: preview.cli,
    });
  });
});

// Exercise native ESM loading in Node, outside Jest's CommonJS runtime.
test('builds declarations and maps with the side-by-side native API', () => {
  execFileSync(
    process.execPath,
    [path.resolve(__dirname, '../bin/father.js'), 'build'],
    {
      cwd: CASE_DIR,
      env: { ...process.env, APP_ROOT: CASE_DIR, FATHER_CACHE: 'none' },
    },
  );
  const files = distToMap(path.join(CASE_DIR, 'dist'));
  expect(files['esm/index.d.ts']).toContain("from './value'");
  expect(files['esm/value.d.ts']).toContain(
    'export declare const value = "tsgo"',
  );
  expect(JSON.parse(files['esm/index.d.ts.map'])).toMatchObject({
    file: 'index.d.ts',
    sources: ['../../src/index.ts'],
  });
});

test('older Node versions use the CLI and warn only once across rebuilds', () => {
  const dts = path.resolve(__dirname, '../dist/builder/bundless/dts');
  const result = spawnSync(
    process.execPath,
    [
      '-e',
      `
      const getDeclarations = require(process.argv[1]).default;
      const path = require('path');
      delete process.getBuiltinModule;
      const files = ['index.ts', 'value.ts'].map(name => path.resolve('src', name));
      const build = () => getDeclarations(files, { cwd: process.cwd(), compiler: 'tsgo' });
      (async () => {
        await build();
        console.log(JSON.stringify(await build()));
      })();
    `,
      dts,
    ],
    {
      cwd: CASE_DIR,
      encoding: 'utf8',
      env: { ...process.env, FATHER_CACHE: 'none' },
    },
  );
  expect(result.status).toBe(0);
  expect(result.stderr.match(/legacy CLI/g)).toHaveLength(1);
  expect(result.stdout).toContain("from './value'");
});

test('only returns requested sources and keeps intermediate output in memory', () => {
  const dts = path.resolve(__dirname, '../dist/builder/bundless/dts');
  const stdout = execFileSync(
    process.execPath,
    [
      '-e',
      `
    const getDeclarations = require(process.argv[1]).default;
    const path = require('path');
    const source = path.resolve('src/index.ts');
    getDeclarations([source], {
      cwd: process.cwd(),
      compiler: 'tsgo',
      getOutputDir: file => path.resolve(file.endsWith('index.ts') ? 'dist/esm' : 'dist/values'),
    }).then(result => console.log(JSON.stringify(result)));
  `,
      dts,
    ],
    {
      cwd: CASE_DIR,
      encoding: 'utf8',
      // A regular file in place of the cache directory prevents temp-file emit.
      env: {
        ...process.env,
        FATHER_CACHE: 'none',
        FATHER_CACHE_DIR: 'src/index.ts',
      },
    },
  );

  const files: { file: string; content: string }[] = JSON.parse(stdout);
  expect(files.map((item) => item.file).sort()).toEqual([
    'index.d.ts',
    'index.d.ts.map',
  ]);
  expect(files.find((item) => item.file === 'index.d.ts')?.content).toContain(
    "from '../values/value'",
  );
  expect(fs.existsSync(path.join(CASE_DIR, 'src/index.d.ts'))).toBe(false);
});
