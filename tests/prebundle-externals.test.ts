import path from 'path';
import { getConfig } from '../src/prebundler/config';

const cwd = path.join(__dirname, 'fixtures/prebundle/auto-externals');

function externals(version: string, extraExternals = {}) {
  const config = getConfig({
    cwd,
    pkg: { dependencies: { minimatch: version } },
    userConfig: { deps: { test: { dts: false } }, extraExternals },
  });
  return Object.values(config.deps)[0].nccConfig.externals;
}

test('only reuses compatible project dependencies by default', () => {
  // The fixture requires exactly minimatch 3.1.2.
  expect(externals('3.1.2')).toEqual({ minimatch: 'minimatch' });
  expect(externals('1.0.0')).toEqual({});
  expect(externals('^3.1.0')).toEqual({});
  expect(externals('workspace:*')).toEqual({ minimatch: 'minimatch' });
});

test('an explicit external takes precedence over a version mismatch', () => {
  const override = { minimatch: 'other' };
  expect(externals('1.0.0', override)).toEqual(override);
});
