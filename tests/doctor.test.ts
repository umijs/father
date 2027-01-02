import fs from 'fs';
import { mockProcessExit } from 'jest-mock-process';
import os from 'os';
import path from 'path';
import { createConfigProviders } from '../src/builder/config';
import * as cli from '../src/cli/cli';
import { getSourceDirs } from '../src/doctor';

const CASES_DIR = path.join(__dirname, 'fixtures/doctor');
const mockExit = mockProcessExit();
const logSpy = jest.spyOn(console, 'log');

/**
 * jest will intercept ERR_REQUIRE_ESM to show transformer hint
 * so we need to mock esm module to throw real error
 */
jest.mock('./fixtures/doctor/errors/node_modules/esm/index.js', () => {
  throw new (class extends Error {
    code = 'ERR_REQUIRE_ESM';
  })();
});

afterAll(() => {
  logSpy.mockRestore();
  mockExit.mockRestore();
  delete process.env.APP_ROOT;
  jest.unmock('./fixtures/doctor/errors/node_modules/esm/index.js');
});

test('doctor: keep sibling inputs while deduplicating nested directories', () => {
  const { bundless } = createConfigProviders(
    {
      esm: { input: 'src', overrides: { 'src/nested': {} } },
      cjs: { input: 'src-extra' },
    },
    {},
    path.join(CASES_DIR, 'health'),
  );
  const inputs = [...bundless.esm!.configs, ...bundless.cjs!.configs];
  expect(getSourceDirs([], inputs)).toEqual(['src', 'src-extra']);
});

test('doctor: warn checkups', async () => {
  process.env.APP_ROOT = path.join(CASES_DIR, 'warns');
  await cli.run({
    args: { _: ['doctor'], $0: 'node' },
  });

  // DUP_IN_PEER_DEPS
  expect(console.log).toHaveBeenCalledWith(
    expect.stringContaining('peerDependency'),
  );

  // EFFECTS_IN_SIDE_EFFECTS
  expect(console.log).toHaveBeenCalledWith(
    expect.stringContaining('sideEffect syntax'),
  );

  // PREFER_BABEL_RUNTIME
  expect(console.log).toHaveBeenCalledWith(
    expect.stringContaining('@babel/runtime'),
  );

  // PREFER_PACK_FILES
  expect(console.log).toHaveBeenCalledWith(
    expect.stringContaining('No `files` field'),
  );

  // PREFER_NO_CSS_MODULES
  expect(console.log).toHaveBeenCalledWith(
    expect.stringContaining('CSS Modules'),
  );

  // PREFER_PEER_DEPS
  expect(console.log).toHaveBeenCalledWith(
    expect.stringContaining('multi-instance risk'),
  );
});

test('doctor: error checkups', async () => {
  process.env.APP_ROOT = path.join(CASES_DIR, 'errors');
  await cli.run({
    args: { _: ['doctor'], $0: 'node' },
  });

  // PHANTOM_DEPS
  expect(console.log).toHaveBeenCalledWith(
    expect.stringContaining('Source depends on'),
  );

  // PHANTOM_DEPS no standard library
  expect(console.log).toHaveBeenCalledWith(
    expect.not.stringContaining('child_process'),
  );

  // EFFECTS_IN_SIDE_EFFECTS
  expect(console.log).toHaveBeenCalledWith(
    expect.stringContaining('styles lost'),
  );

  // PACK_FILES_MISSING
  expect(console.log).toHaveBeenCalledWith(
    expect.stringMatching(/dist-extra.*will not be published/),
  );

  // CASE_SENSITIVE_PATHS
  // The resolver must find camelCase.ts through the mismatched import first.
  if (fs.existsSync(path.join(CASES_DIR, 'errors/src/CamelCase.ts'))) {
    expect(console.log).toHaveBeenCalledWith(
      expect.stringMatching(/CamelCase.*corresponding path.*camelCase\.ts/),
    );
  }

  // TSCONFIG_RISK
  expect(console.log).toHaveBeenCalledWith(
    expect.stringContaining('No source file included in tsconfig.json'),
  );

  // CJS_IMPORT_PURE_ESM
  // expect(console.log).toHaveBeenCalledWith(
  //   expect.stringContaining('ERR_REQUIRE_ESM'),
  // );

  // process.exit(1)
  expect(mockExit).toHaveBeenCalledWith(1);
});

test('doctor: health', async () => {
  process.env.APP_ROOT = path.join(CASES_DIR, 'health');
  await cli.run({
    args: { _: ['doctor'], $0: 'node' },
  });

  expect(console.log).toHaveBeenCalledWith(
    expect.stringContaining('looks fine'),
  );
});

test.each([
  { entry: 'dist\\doctor', output: 'dist/doctor', included: false },
  { entry: '././dist', output: 'dist/doctor', included: false },
  { entry: 'dist', output: './dist/../dist-extra', included: false },
  { entry: './dist/', output: 'dist-extra/../dist/doctor', included: true },
  { entry: 'dist/', output: 'dist\\doctor', included: path.sep === '\\' },
])(
  'doctor: checks output $output against files entry $entry',
  async ({ entry, output, included }) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'father-doctor-'));
    try {
      fs.writeFileSync(
        path.join(cwd, 'package.json'),
        JSON.stringify({ name: 'doctor-fixture', files: [entry] }),
      );
      fs.writeFileSync(
        path.join(cwd, '.fatherrc.js'),
        `export default ${JSON.stringify({ cjs: { output } })};`,
      );
      process.env.APP_ROOT = cwd;
      logSpy.mockClear();
      await cli.run({ args: { _: ['doctor'], $0: 'node' } });
      expect(logSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          included ? 'looks fine' : 'will not be published',
        ),
      );
      if (!included) {
        expect(logSpy).toHaveBeenCalledWith(expect.stringContaining(output));
      }
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  },
);
