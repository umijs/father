import { JSMinifier } from '@umijs/bundler-webpack/dist/types';
import { winPath } from '@umijs/utils';
import assert from 'assert';
import { Minimatch } from 'minimatch';
import path from 'path';
import { loadConfig } from 'tsconfig-paths';
import * as MappingEntry from 'tsconfig-paths/lib/mapping-entry';
import {
  IApi,
  IFatherBaseConfig,
  IFatherBuildTypes,
  IFatherBundleConfig,
  IFatherBundlessConfig,
  IFatherBundlessTypes,
  IFatherConfig,
  IFatherDtsConfig,
  IFatherJSTransformerTypes,
  IFatherPlatformTypes,
} from '../types';
import { logger } from '../utils';

/**
 * declare bundler config
 */
export interface IBundleConfig
  extends IFatherBaseConfig,
    Omit<IFatherBundleConfig, 'entry' | 'output'> {
  type: IFatherBuildTypes.BUNDLE;
  jsMinifier: JSMinifier;
  entry: string;
  output: {
    filename: string;
    path: string;
  };
}

/**
 * declare bundless config
 */
export interface IBundlessConfig
  extends IFatherBaseConfig,
    Omit<IFatherBundlessConfig, 'input' | 'overrides'> {
  type: IFatherBuildTypes.BUNDLESS;
  format: IFatherBundlessTypes;
  input: string;
  parallel: boolean;
  resolveDepSubpath?: boolean;
  output: NonNullable<IFatherBundlessConfig['output']>;
}

/**
 * declare union builder config
 */
export type IBuilderConfig = IBundleConfig | IBundlessConfig;

/**
 * generate bundle filename by package name
 */
export function getAutoBundleFilename(pkgName?: string) {
  return pkgName ? pkgName.replace(/^@[^/]+\//, '') : 'index';
}

/**
 *
 * convert alias from tsconfig paths
 * @export
 * @param {string} cwd
 */
export function convertAliasByTsconfigPaths(cwd: string) {
  const config = loadConfig(cwd);
  const bundle: Record<string, string> = {};
  const bundless: typeof bundle = {};

  if (config.resultType === 'success') {
    const { absoluteBaseUrl, paths } = config;

    let absolutePaths = MappingEntry.getAbsoluteMappingEntries(
      absoluteBaseUrl,
      paths,
      true,
    );

    absolutePaths.forEach((entry) => {
      if (entry.pattern === '*') return;

      const [physicalPathPattern] = entry.paths;
      const name = entry.pattern.replace(/\/\*$/, '');
      const target = winPath(physicalPathPattern).replace(/\/\*$/, '');

      bundle[name] = target;

      // for bundless, only convert paths which within cwd
      if (target.startsWith(`${winPath(cwd)}/`)) {
        bundless[name] = target;
      }
    });
  }

  return { bundle, bundless };
}

// Globs with a leading ./ are filtered by the default hidden-directory ignore.
// Use the same directory spelling for discovery, overrides and file matching.
function normalizeInput(input: string) {
  return winPath(path.join(input, '.'));
}

function ignoreInput(input: string) {
  // A directory name must not become a negation or a comment.
  return /^[!#]/.test(input) ? `./${input}/**` : `${input}/**`;
}

function inheritDtsFailOnError(
  parent: IFatherDtsConfig | undefined,
  child: IFatherDtsConfig | undefined,
) {
  if (!child) return parent;
  if (child.failOnError !== undefined || parent?.failOnError === undefined) {
    return child;
  }
  return { ...child, failOnError: parent.failOnError };
}

/**
 * normalize user config to bundler configs
 * @param userConfig  config from user
 */
export function normalizeUserConfig(
  userConfig: IFatherConfig,
  pkg: IApi['pkg'],
) {
  const configs: IBuilderConfig[] = [];
  const { umd, esm, cjs, ...baseConfig } = userConfig;

  // normalize umd config
  if (umd) {
    const entryConfig = umd.entry;
    const output =
      typeof umd.output === 'object' ? umd.output : { path: umd.output };
    const bundleConfig: Omit<IBundleConfig, 'entry' | 'output' | 'jsMinifier'> =
      {
        type: IFatherBuildTypes.BUNDLE,
        ...baseConfig,

        // override base configs from umd config
        ...umd,
      };

    if (typeof entryConfig === 'object') {
      Object.entries(entryConfig).forEach(([entry, singleConfig]) => {
        const outputConfig = singleConfig.output;

        const entryOutput =
          typeof outputConfig === 'object'
            ? outputConfig
            : { path: outputConfig };
        assert(
          !(
            singleConfig.generateUnminified &&
            entryOutput.filename?.includes('.min')
          ),
          'if set generateUnminified enabled, you need to delete ".min" in the output filename config',
        );

        const minifiedConfig = {
          ...bundleConfig,
          ...singleConfig,
          entry,
          jsMinifier: JSMinifier.terser,
          output: {
            filename: entryOutput.filename
              ? entryOutput.filename.replace(
                  /(\.js)?$/,
                  singleConfig.generateUnminified ? '.min.js' : '.js',
                )
              : `${path.parse(entry).name}.min.js`,
            path: entryOutput.path || output.path || 'dist/umd',
          },
        };

        if (singleConfig.generateUnminified) {
          const unminifiedConfig = {
            ...bundleConfig,
            ...singleConfig,
            entry,
            jsMinifier: JSMinifier.none,
            output: {
              filename: entryOutput.filename || `${path.parse(entry).name}.js`,
              path: entryOutput.path || output.path || 'dist/umd',
            },
          };
          configs.push(unminifiedConfig, minifiedConfig);
        } else {
          configs.push(minifiedConfig);
        }
      });
    } else {
      const defaultEntry = entryConfig || 'src/index';
      const defaultFileName = getAutoBundleFilename(pkg.name);
      if (umd.generateUnminified) {
        assert(
          !output.filename?.includes('.min'),
          'if set generateUnminified enabled, you need to delete ".min" in the output filename config',
        );
        configs.push({
          ...bundleConfig,
          entry: defaultEntry,
          jsMinifier: JSMinifier.none,
          output: {
            filename: output.filename
              ? `${output.filename}`
              : `${defaultFileName}.js`,
            path: output.path || 'dist/umd',
          },
        });
      }

      configs.push({
        ...bundleConfig,
        entry: defaultEntry,
        jsMinifier: JSMinifier.terser,
        output: {
          filename: output.filename
            ? output.filename.replace(
                /(\.js)?$/,
                umd.generateUnminified ? '.min.js' : '.js',
              )
            : `${defaultFileName}.min.js`,
          path: output.path || 'dist/umd',
        },
      });
    }
  }

  // normalize esm config
  Object.entries({
    ...(esm ? { esm } : {}),
    ...(cjs ? { cjs } : {}),
  }).forEach(([formatName, formatConfig]) => {
    const {
      input = 'src',
      overrides: rawOverrides = {},
      ...esmBaseConfig
    } = formatConfig;
    const overrides = Object.fromEntries(
      Object.entries(rawOverrides).map(([dir, config]) => [
        normalizeInput(dir),
        config,
      ]),
    );
    const defaultPlatform =
      formatName === 'esm'
        ? IFatherPlatformTypes.BROWSER
        : IFatherPlatformTypes.NODE;
    const bundlessConfig: Omit<IBundlessConfig, 'input' | 'output'> = {
      type: IFatherBuildTypes.BUNDLESS,
      format: formatName as IFatherBundlessTypes,
      platform: userConfig.platform || defaultPlatform,
      parallel: false,
      ...baseConfig,
      ...esmBaseConfig,
      dts: inheritDtsFailOnError(baseConfig.dts, esmBaseConfig.dts),
    };

    // generate config for input
    const rootConfig = {
      input: normalizeInput(input),

      // default to output to dist
      output: `dist/${formatName}`,

      // default to use auto transformer
      transformer:
        bundlessConfig.platform === IFatherPlatformTypes.NODE
          ? IFatherJSTransformerTypes.ESBUILD
          : IFatherJSTransformerTypes.BABEL,

      ...bundlessConfig,

      // transform overrides inputs to ignores
      ignores: Object.keys(overrides)
        .map(ignoreInput)
        .concat(bundlessConfig.ignores || []),
    };
    configs.push(rootConfig);

    // generate config for overrides
    Object.keys(overrides).forEach((oInput) => {
      const overridePlatform =
        overrides[oInput].platform || bundlessConfig.platform;

      // validate override input
      if (!oInput.startsWith(`${rootConfig.input}/`)) {
        throw new Error(
          `Override input ${oInput} must be a subpath of ${formatName}.input!`,
        );
      }

      configs.push({
        // default to use auto transformer
        transformer:
          overridePlatform === IFatherPlatformTypes.NODE
            ? IFatherJSTransformerTypes.ESBUILD
            : IFatherJSTransformerTypes.BABEL,

        // default to output relative root config
        output: `${rootConfig.output}/${winPath(
          path.relative(rootConfig.input, oInput),
        )}`,

        ...bundlessConfig,

        // override all configs for different input
        ...overrides[oInput],
        dts: inheritDtsFailOnError(bundlessConfig.dts, overrides[oInput].dts),

        // specific different input
        input: oInput,

        // transform another child overrides to ignores
        // for support to transform src/a and src/a/child with different configs
        ignores: Object.keys(overrides)
          .filter((i) => i.startsWith(oInput) && i !== oInput)
          .map(ignoreInput)
          .concat(bundlessConfig.ignores || []),
      });
    });
  });

  return configs;
}

function createIgnoreMatcher(pattern: string) {
  const matcher = new Minimatch(pattern, { dot: true });
  // Minimatch has already parsed negation. Match the file with the same
  // prefix so ./!private stays literal and !./src still negates.
  const prefix = matcher.pattern.match(/^(?:\.\/)+/)?.[0] || '';
  return {
    negate: matcher.negate,
    match: (filePath: string) => matcher.match(prefix + filePath),
  };
}

class Minimatcher {
  matcher?: InstanceType<typeof Minimatch>;

  ignoreMatchers: ReturnType<typeof createIgnoreMatcher>[] = [];

  constructor(pattern: string, ignores: string[] = []) {
    this.matcher = new Minimatch(`${pattern}/**`, {
      nonegate: true,
      nocomment: true,
    });
    ignores.forEach((i) => {
      this.ignoreMatchers.push(createIgnoreMatcher(i));

      // see also: https://github.com/isaacs/node-glob/blob/main/common.js#L37
      if (i.slice(-3) === '/**') {
        this.ignoreMatchers.push(
          createIgnoreMatcher(i.replace(/(\/\*\*)+$/, '')),
        );
      }
    });
  }

  match(filePath: string) {
    let flag = false;

    // check input match
    if (this.matcher!.match(filePath)) {
      flag = true;

      for (const m of this.ignoreMatchers) {
        // mark flag false if filePath match ignore matcher
        if (m.match(filePath)) {
          flag = false;

          // stop check if current ignore glob not start with "!"
          // but for the negate glob, we should continue to find other negate glob which exclude current filePath
          if (!m.negate) break;
        } else if (m.negate) {
          // stop check and mark flag true, if some negate glob exclude current filePath
          flag = true;
          break;
        }
      }
    }

    return flag;
  }
}

class ConfigProvider {
  pkg: ConstructorParameters<typeof ConfigProvider>[0];

  constructor(pkg: IApi['pkg']) {
    this.pkg = pkg;
  }

  onConfigChange() {
    // not implemented
  }
}

export class BundleConfigProvider extends ConfigProvider {
  type = IFatherBuildTypes.BUNDLE;

  configs: IBundleConfig[] = [];

  constructor(
    configs: IBundleConfig[],
    pkg: ConstructorParameters<typeof ConfigProvider>[0],
  ) {
    super(pkg);
    this.configs = configs;
  }
}

export class BundlessConfigProvider extends ConfigProvider {
  type = IFatherBuildTypes.BUNDLESS;

  configs: IBundlessConfig[] = [];

  input = '';

  output = '';

  matchers: InstanceType<typeof Minimatcher>[] = [];

  constructor(
    configs: IBundlessConfig[],
    pkg: ConstructorParameters<typeof ConfigProvider>[0],
  ) {
    super(pkg);
    this.configs = configs;
    this.input = configs[0].input;
    this.output = configs[0].output!;
    configs.forEach((config) => {
      this.matchers.push(new Minimatcher(config.input, config.ignores));
    });
  }

  // TODO 这里匹配有问题，会先匹配到全局的，例如 src/async 会被 src/** 匹配到
  getConfigForFile(filePath: string) {
    return this.configs[this.matchers.findIndex((m) => m.match(filePath))];
  }
}

export function createConfigProviders(
  userConfig: IFatherConfig,
  pkg: IApi['pkg'],
  cwd: string,
) {
  const providers: {
    bundless: { esm?: BundlessConfigProvider; cjs?: BundlessConfigProvider };
    bundle?: BundleConfigProvider;
  } = { bundless: {} };
  const configs = normalizeUserConfig(userConfig, pkg);

  // convert alias from tsconfig paths
  const aliasFromPaths = convertAliasByTsconfigPaths(cwd);
  logger.debug('Convert alias from tsconfig.json:', aliasFromPaths);

  const { bundle, bundless } = configs.reduce(
    (r, config) => {
      if (config.type === IFatherBuildTypes.BUNDLE) {
        config.alias = { ...aliasFromPaths.bundle, ...config.alias };
        r.bundle.push(config);
      } else if (config.type === IFatherBuildTypes.BUNDLESS) {
        config.alias = { ...aliasFromPaths.bundless, ...config.alias };
        // Handling file suffixes only bundless mode needs to be handled
        for (let target in config.alias) {
          // If the file suffix is js remove the suffix
          const aPath = config.alias[target];
          config.alias![target] = aPath.replace(/\.(t|j)sx?$/, '');
        }

        r.bundless[config.format].push(config);
      }

      return r;
    },
    { bundle: [], bundless: { esm: [], cjs: [] } } as {
      bundle: IBundleConfig[];
      bundless: { esm: IBundlessConfig[]; cjs: IBundlessConfig[] };
    },
  );

  if (bundle.length) {
    providers.bundle = new BundleConfigProvider(bundle, pkg);
  }

  if (bundless.cjs.length) {
    providers.bundless.cjs = new BundlessConfigProvider(bundless.cjs, pkg);
  }

  if (bundless.esm.length) {
    providers.bundless.esm = new BundlessConfigProvider(bundless.esm, pkg);
  }

  return providers;
}
