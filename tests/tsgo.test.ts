import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { resolveTsgoApi } from '../src/builder/bundless/dts/tsgo';
import { distToMap } from './utils';

const CASE_DIR = path.join(__dirname, 'fixtures/tsgo-dts');

describe('resolve the project TypeScript compiler API', () => {
  let cwd: string;

  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'father-tsgo-'));
  });

  afterEach(() => {
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  function install(name: string, version: string) {
    const dir = path.join(cwd, 'node_modules', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'typescript',
        version,
        exports: { './package.json': './package.json', './async': './api.js' },
      }),
    );
    fs.writeFileSync(path.join(dir, 'api.js'), '');
    return fs.realpathSync(path.join(dir, 'api.js'));
  }

  test('prefers a direct installation over the native alias', () => {
    const direct = install('typescript', '7.1.2');
    install('@typescript/native', '7.1.3');
    expect(resolveTsgoApi(cwd)).toBe(direct);
  });

  test('uses the alias when the direct installation is too old', () => {
    install('typescript', '7.0.2');
    const alias = install('@typescript/native', '7.1.2');
    expect(resolveTsgoApi(cwd)).toBe(alias);
  });

  test('requires an upgrade instead of running a legacy compiler', () => {
    install('typescript', '7.0.2');
    install('@typescript/native', '7.1.1');
    install('@typescript/native-preview', '7.2.0');
    expect(() => resolveTsgoApi(cwd)).toThrow('typescript@^7.1.2');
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
