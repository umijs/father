import { execFileSync, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';

let cwd: string;

function write(file: string, content: string) {
  const target = path.join(cwd, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function configure(compilerOptions: Record<string, boolean>) {
  write(
    'tsconfig.json',
    JSON.stringify({
      compilerOptions: { skipLibCheck: true, types: [], ...compilerOptions },
      include: ['src', 'outside'],
    }),
  );
}

function run(
  command: 'build' | 'doctor',
  cache = false,
  configName = 'tsconfig.json',
) {
  const result = spawnSync(
    process.execPath,
    [path.resolve(__dirname, '../bin/father.js'), command],
    {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        APP_ROOT: cwd,
        FATHER_CACHE: cache ? '' : 'none',
        FATHER_CACHE_DIR: 'node_modules/.cache/father',
        FATHER_TSCONFIG_NAME: configName,
        NODE_PATH: '',
      },
    },
  );
  if (result.error) throw result.error;
  return { status: result.status, log: result.stdout + result.stderr };
}

function build(cache = false) {
  return run('build', cache);
}

function runTsc(mode: '-p' | '-b') {
  execFileSync(
    process.execPath,
    [require.resolve('typescript/bin/tsc'), mode, '.'],
    { cwd },
  );
}

function hasDeclaration() {
  return fs.existsSync(path.join(cwd, 'dist/esm/index.d.ts'));
}

beforeEach(() => {
  cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'father-dts-')));
  write('package.json', '{"name":"dts-build-fixture"}');
  write('src/index.ts', 'export const value = 1;');
  write(
    '.fatherrc.js',
    'export default { esm: { dts: { failOnError: true } } };',
  );
});

afterEach(() => {
  fs.rmSync(cwd, { recursive: true, force: true });
});

test('doctor names the selected TypeScript config when inputs are missing', () => {
  configure({ declaration: true });
  write('outside/other.ts', 'export const other = 1;');
  write(
    'tsconfig.build.json',
    JSON.stringify({
      compilerOptions: { declaration: true },
      include: ['outside'],
    }),
  );

  const result = run('doctor', false, 'tsconfig.build.json');
  expect(result.status).toBe(1);
  expect(result.log).toContain(
    'No source file included in tsconfig.build.json',
  );
  expect(result.log).toContain('Add source directory to tsconfig.build.json');
});

test('build names the selected TypeScript config when noEmit blocks declarations', () => {
  configure({ declaration: true });
  write(
    'tsconfig.build.json',
    JSON.stringify({
      extends: './tsconfig.json',
      compilerOptions: { noEmit: true },
    }),
  );

  const result = run('build', false, 'tsconfig.build.json');
  expect(result.status).toBe(1);
  expect(result.log).toContain('tsconfig.build.json `noEmit` is true');
});

test('doctor and build agree on a dot-prefixed input directory', () => {
  write('.fatherrc.js', "export default { cjs: { input: './src' } };");
  write('src-extra/index.ts', 'export const other = 2;');
  const configureInput = (dir: string) =>
    write(
      'tsconfig.json',
      JSON.stringify({
        compilerOptions: { declaration: true, skipLibCheck: true, types: [] },
        include: [dir],
      }),
    );
  const declaration = path.join(cwd, 'dist/cjs/index.d.ts');

  configureInput('src-extra');
  expect(run('doctor')).toMatchObject({
    status: 1,
    log: expect.stringContaining('No source file included in tsconfig.json'),
  });
  expect(build().status).toBe(0);
  expect(fs.existsSync(path.join(cwd, 'dist/cjs/index.js'))).toBe(true);
  expect(fs.existsSync(declaration)).toBe(false);

  configureInput('src');
  expect(run('doctor').status).toBe(0);
  expect(build().status).toBe(0);
  expect(fs.readFileSync(declaration, 'utf8')).toContain('declare const value');
});

test('dot-prefixed overrides and ignores still match build inputs', () => {
  configure({ declaration: true });
  write(
    '.fatherrc.js',
    `export default {
      esm: {
        input: './src/',
        overrides: { './src/feature': { output: 'dist/custom' } },
        ignores: ['./src/private/**'],
      },
    };`,
  );
  write('src/feature/index.ts', 'export const feature = 1;');
  write('src/private/index.ts', 'export const secret = 2;');

  expect(build().status).toBe(0);
  expect(hasDeclaration()).toBe(true);
  expect(fs.existsSync(path.join(cwd, 'dist/custom/index.d.ts'))).toBe(true);
  expect(fs.existsSync(path.join(cwd, 'dist/esm/feature'))).toBe(false);
  expect(fs.existsSync(path.join(cwd, 'dist/esm/private'))).toBe(false);
});

test('a literal ! in a directory name is distinct from ignore negation', () => {
  write(
    '.fatherrc.js',
    `export default {
      cjs: {
        input: './!private',
        overrides: { './!private/feature': { output: 'dist/custom' } },
        ignores: ['./!private/drop/**'],
      },
      esm: { ignores: ['./!private/**', '!./src/index.ts'] },
    };`,
  );
  write('!private/index.ts', 'export const keep = 1;');
  write('!private/feature/index.ts', 'export const feature = 2;');
  write('!private/drop/index.ts', 'export const drop = 3;');
  write('src/other.ts', 'export const other = 4;');

  expect(build().status).toBe(0);
  expect(fs.existsSync(path.join(cwd, 'dist/cjs/index.js'))).toBe(true);
  expect(fs.existsSync(path.join(cwd, 'dist/custom/index.js'))).toBe(true);
  expect(fs.existsSync(path.join(cwd, 'dist/cjs/feature'))).toBe(false);
  expect(fs.existsSync(path.join(cwd, 'dist/cjs/drop'))).toBe(false);
  expect(fs.existsSync(path.join(cwd, 'dist/esm/index.js'))).toBe(true);
  expect(fs.existsSync(path.join(cwd, 'dist/esm/other.js'))).toBe(false);
});

test.each(['{}', '{ failOnError: false }'])(
  'declaration emit blocked by a diagnostic outside the build can still succeed with dts: %s',
  (dts) => {
    write('.fatherrc.js', `export default { esm: {}, dts: ${dts} };`);
    configure({ declaration: true, noEmitOnError: true });
    write('outside/index.ts', 'export const invalid: string = 1;');

    expect(build()).toMatchObject({ status: 0 });
    expect(hasDeclaration()).toBe(false);
  },
);

test('failOnError reports the diagnostic that blocked declaration emit', () => {
  configure({ declaration: true, noEmitOnError: true });
  write('outside/index.ts', 'export const invalid: string = 1;');

  const result = build();
  expect(result).toMatchObject({
    status: 1,
    log: expect.stringContaining('Declaration generation failed.'),
  });
  expect(result.log).toContain('TS2322');
  expect(hasDeclaration()).toBe(false);
});

test('failOnError accepts cached declarations unless a new diagnostic blocks emit', () => {
  configure({ declaration: true, noEmitOnError: true });
  write('outside/index.ts', 'export const valid: string = "value";');

  expect(build(true)).toMatchObject({ status: 0 });
  expect(hasDeclaration()).toBe(true);
  expect(build(true)).toMatchObject({ status: 0 });
  expect(hasDeclaration()).toBe(true);

  write('outside/index.ts', 'export const invalid: string = 1;');
  expect(build(true)).toMatchObject({
    status: 1,
    log: expect.stringContaining('TS2322'),
  });
  expect(hasDeclaration()).toBe(false);
});

test('failOnError fails when noEmit prevents scheduled declaration output', () => {
  configure({ declaration: true, noEmit: true });

  const result = build();
  expect(result).toMatchObject({
    status: 1,
    log: expect.stringContaining('Declaration generation failed.'),
  });
  expect(result.log).toContain('src/index.ts');
  expect(hasDeclaration()).toBe(false);
});

test('formats inherit failOnError and subdirectory overrides can disable it', () => {
  configure({ declaration: true, noEmit: true });
  write(
    '.fatherrc.js',
    `export default {
      dts: { failOnError: true },
      esm: {
        dts: { compiler: 'tsc' },
        overrides: { 'src/relaxed': { dts: { failOnError: false } } },
      },
    };`,
  );
  write('src/relaxed/index.ts', 'export const value = 2;');

  const result = build();
  expect(result).toMatchObject({
    status: 1,
    log: expect.stringContaining('src/index.ts'),
  });
  expect(result.log).not.toContain('src/relaxed/index.ts');

  fs.unlinkSync(path.join(cwd, 'src/index.ts'));
  expect(build()).toMatchObject({ status: 0 });
});

function configureTsgo(
  compiler: 'api' | 'typescript' | '@typescript/native-preview' = 'api',
) {
  write(
    '.fatherrc.js',
    "export default { esm: { dts: { compiler: 'tsgo', failOnError: true } } };",
  );
  const native = path.dirname(require.resolve('typescript7/package.json'));
  if (compiler !== 'api') {
    // Simulate the legacy package layout but run a real compiler on the CLI.
    const dir = `node_modules/${compiler}`;
    const bin = compiler === 'typescript' ? 'tsc' : 'tsgo';
    write(
      `${dir}/package.json`,
      JSON.stringify({
        name: compiler,
        version: compiler === 'typescript' ? '7.0.2' : '7.0.0-dev.20260629.1',
        bin: { [bin]: `./bin/${bin}.js` },
      }),
    );
    const cli = pathToFileURL(path.join(native, 'lib/tsc.js')).href;
    write(`${dir}/bin/${bin}.js`, `import(${JSON.stringify(cli)});`);
    return;
  }

  const modules = path.join(cwd, 'node_modules');
  fs.mkdirSync(modules, { recursive: true });
  fs.symlinkSync(native, path.join(modules, 'typescript'), 'junction');
}

test.each(['typescript', '@typescript/native-preview'] as const)(
  'tsgo uses the legacy %s CLI and recommends upgrading',
  (compiler) => {
    configureTsgo(compiler);
    configure({ declaration: true, declarationMap: true });
    const result = build();
    expect(result.status).toBe(0);
    expect(result.log).toContain('7.1.2');
    const declaration = path.join(cwd, 'dist/esm/index.d.ts');
    expect(fs.readFileSync(declaration, 'utf8')).toContain(
      'export declare const value = 1;',
    );
    expect(
      JSON.parse(fs.readFileSync(`${declaration}.map`, 'utf8')),
    ).toMatchObject({
      file: 'index.d.ts',
      sources: ['../../src/index.ts'],
    });
  },
);

test('failOnError detects missing declarations after a successful CLI exit', () => {
  configureTsgo('@typescript/native-preview');
  configure({ declaration: true });
  write(
    'node_modules/@typescript/native-preview/bin/tsgo.js',
    'require("fs").writeFileSync("tsgo-called", "");',
  );
  const result = build();
  expect(fs.existsSync(path.join(cwd, 'tsgo-called'))).toBe(true);
  expect(result.status).toBe(1);
  expect(result.log).toContain('No declaration files emitted for');
  expect(result.log).toContain('src/index.ts');
  expect(hasDeclaration()).toBe(false);
});

test('tsgo explains how to install the compiler when missing', () => {
  write(
    '.fatherrc.js',
    "export default { esm: { dts: { compiler: 'tsgo' } } };",
  );
  configure({ declaration: true });
  const result = build();
  expect(result.status).toBe(1);
  expect(result.log).toContain('@typescript/native@npm:typescript@^7.1.2');
});

test('strict tsgo builds match nested source paths on fresh and cached loads', () => {
  configureTsgo();
  configure({ declaration: true, declarationMap: true });
  write('src/nested/index.ts', 'export const nested = 2;');

  for (let run = 0; run < 2; run++) {
    expect(build(true)).toMatchObject({ status: 0 });
    const dir = path.join(cwd, 'dist/esm');
    expect(fs.readFileSync(path.join(dir, 'index.d.ts'), 'utf8')).toContain(
      'export declare const value = 1;',
    );
    const nested = path.join(dir, 'nested/index.d.ts');
    expect(fs.readFileSync(nested, 'utf8')).toContain(
      'export declare const nested = 2;',
    );
    expect(
      JSON.parse(fs.readFileSync(`${nested}.map`, 'utf8')).sources,
    ).toEqual(['../../../src/nested/index.ts']);
  }
});

test('tsgo does not overwrite or conflict with existing declaration inputs', () => {
  configureTsgo();
  write(
    'tsconfig.json',
    JSON.stringify({
      compilerOptions: {
        declaration: true,
        rootDir: 'src',
        outDir: 'generated',
      },
      include: ['src', 'generated'],
      exclude: ['node_modules'],
    }),
  );
  write('generated/index.d.ts', 'export declare const previous: number;');
  expect(build()).toMatchObject({ status: 0 });
  expect(hasDeclaration()).toBe(true);
  expect(
    fs.readFileSync(path.join(cwd, 'generated/index.d.ts'), 'utf8'),
  ).toContain('previous');
});

test('tsgo reports declaration emit diagnostics', () => {
  configureTsgo();
  configure({ declaration: true });
  write('src/index.ts', 'export const Value = class { private x = 1 };');
  const result = build();
  expect(result.status).toBe(1);
  expect(result.log).toContain('TS4094');
  expect(hasDeclaration()).toBe(false);
});

test('tsgo reports type errors even when declaration emit is allowed', () => {
  configureTsgo();
  configure({ declaration: true });
  write('src/index.ts', 'export const invalid: string = 1;');
  const result = build();
  expect(result.status).toBe(1);
  expect(result.log).toContain('TS2322');
  expect(result.log).not.toContain('legacy CLI');
  expect(result.log).toContain('src/index.ts');
  expect(hasDeclaration()).toBe(false);
});

test('tsgo reports errors outside the build that block declaration emit', () => {
  configureTsgo();
  configure({ declaration: true, noEmitOnError: true });
  write('outside/index.ts', 'export const invalid: string = 1;');
  const result = build();
  expect(result.status).toBe(1);
  expect(result.log).toContain('TS2322');
  expect(result.log).toContain('outside/index.ts');
  expect(hasDeclaration()).toBe(false);
});

test('failOnError fails when tsgo returns no declarations', () => {
  configureTsgo();
  configure({ declaration: true, noEmit: true });
  const result = build();
  expect(result).toMatchObject({
    status: 1,
    log: expect.stringContaining('No declaration files emitted for'),
  });
  expect(result.log).toContain('src/index.ts');
  expect(hasDeclaration()).toBe(false);
});

test('failOnError allows builds with declaration generation disabled', () => {
  configure({ declaration: false });

  expect(build()).toMatchObject({ status: 0 });
  expect(fs.existsSync(path.join(cwd, 'dist/esm/index.js'))).toBe(true);
  expect(hasDeclaration()).toBe(false);
});

test('writes and updates default build info for explicit incremental builds', () => {
  write(
    'tsconfig.json',
    JSON.stringify({
      compilerOptions: {
        declaration: true,
        incremental: true,
        outDir: 'dist/incremental',
        skipLibCheck: true,
        types: [],
      },
      include: ['src'],
    }),
  );
  const buildInfo = path.join(cwd, 'dist/incremental/tsconfig.tsbuildinfo');

  expect(build(true)).toMatchObject({ status: 0 });
  expect(hasDeclaration()).toBe(true);
  expect(fs.existsSync(buildInfo)).toBe(true);
  const previous = fs.readFileSync(buildInfo, 'utf8');

  write('src/index.ts', 'export const changed = 2;');
  expect(build(true)).toMatchObject({ status: 0 });
  expect(fs.readFileSync(buildInfo, 'utf8')).not.toBe(previous);
});

test.each(['cleared', 'disabled'])(
  'restores declarations with default build info and a %s Father cache',
  (mode) => {
    configure({ declaration: true, declarationMap: true, incremental: true });
    if (mode === 'cleared') {
      write('.fatherrc.js', 'export default { esm: {} };');
    }

    expect(build(true)).toMatchObject({ status: 0 });
    const buildInfo = path.join(cwd, 'tsconfig.tsbuildinfo');
    const previous = fs.readFileSync(buildInfo, 'utf8');
    const declaration = path.join(cwd, 'dist/esm/index.d.ts');
    const map = `${declaration}.map`;
    const expected = fs.readFileSync(declaration, 'utf8');
    const expectedMap = fs.readFileSync(map, 'utf8');
    expect(expected).toContain('export declare const value = 1;');
    expect(JSON.parse(expectedMap).file).toBe('index.d.ts');

    if (mode === 'cleared') {
      fs.rmSync(path.join(cwd, 'node_modules/.cache/father'), {
        recursive: true,
      });
    }
    expect(build(mode !== 'disabled')).toMatchObject({ status: 0 });
    expect(fs.readFileSync(declaration, 'utf8')).toBe(expected);
    expect(fs.readFileSync(map, 'utf8')).toBe(expectedMap);
    expect(fs.readFileSync(buildInfo, 'utf8')).toBe(previous);
  },
);

test.each([false, true])(
  'tsc still emits its own declarations after Father with composite: %s',
  (composite) => {
    configure({ declaration: true, incremental: true, composite });
    expect(build(true)).toMatchObject({ status: 0 });
    expect(hasDeclaration()).toBe(true);

    runTsc('-p');
    expect(fs.readFileSync(path.join(cwd, 'src/index.d.ts'), 'utf8')).toContain(
      'export declare const value = 1;',
    );
  },
);

test('tsc -b emits and refreshes declaration-only outputs after Father', () => {
  configure({
    declaration: true,
    declarationMap: true,
    incremental: true,
    composite: true,
    emitDeclarationOnly: true,
  });
  const declaration = path.join(cwd, 'src/index.d.ts');
  const map = `${declaration}.map`;

  expect(build(true)).toMatchObject({ status: 0 });
  expect(fs.existsSync(declaration)).toBe(false);
  runTsc('-b');
  expect(fs.readFileSync(declaration, 'utf8')).toContain('const value = 1;');
  const previousMap = fs.readFileSync(map, 'utf8');

  write('src/index.ts', 'export const changedName = 2;');
  expect(build(true)).toMatchObject({ status: 0 });
  runTsc('-b');
  expect(fs.readFileSync(declaration, 'utf8')).toContain(
    'const changedName = 2;',
  );
  expect(fs.readFileSync(map, 'utf8')).not.toBe(previousMap);
});
