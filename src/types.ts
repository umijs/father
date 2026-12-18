import type { Compiler } from '@umijs/bundler-webpack';
import type Autoprefixer from '@umijs/bundler-webpack/compiled/autoprefixer';
import type IWebpackChain from '@umijs/bundler-webpack/compiled/webpack-5-chain';
import type { IConfig as IBundlerWebpackConfig } from '@umijs/bundler-webpack/dist/types';
import type { IAdd, IModify, IServicePluginAPI, PluginAPI } from '@umijs/core';
import type { BundleOptions as IUtooPackBundleOptions } from '@utoo/pack';
import type { ITransformerItem } from './builder/bundless/loaders/javascript';
import type {
  IBundleConfig,
  IBundlessConfig,
  createConfigProviders,
} from './builder/config';
import type { IDoctorReport } from './doctor';
import type { IDoctorSourceParseResult } from './doctor/parser';
import type { IPreBundleConfig } from './prebundler/config';

export type {
  IBundlessLoader,
  IJSTransformer,
} from './builder/bundless/loaders/types';

export type IApi = PluginAPI &
  Omit<
    IServicePluginAPI,
    'modifyConfig' | 'modifyDefaultConfig' | 'config' | 'userConfig'
  > & {
    /**
     * add bundless js transformer
     */
    addJSTransformer: (item: ITransformerItem) => void;

    /**
     * checkup for doctor
     */
    addRegularCheckup: IAdd<
      {
        bundleConfigs: IBundleConfig[];
        bundlessConfigs: IBundlessConfig[];
        preBundleConfig: IPreBundleConfig;
      },
      IDoctorReport | IDoctorReport[0] | void
    >;
    addSourceCheckup: IAdd<
      {
        file: string;
        content: string;
      },
      IDoctorReport | IDoctorReport[0] | void
    >;
    addImportsCheckup: IAdd<
      {
        file: string;
        imports: IDoctorSourceParseResult['imports'];
        mergedAlias: Record<string, string[]>;
        mergedExternals: Record<string, string>;
        configProviders: ReturnType<typeof createConfigProviders>;
      },
      IDoctorReport | IDoctorReport[0] | void
    >;

    /**
     * config modify methods definition
     */
    modifyConfig: IModify<Omit<IFatherConfig, 'extends'>, null>;
    modifyDefaultConfig: IModify<Omit<IFatherConfig, 'extends'>, null>;

    /**
     * config definition
     */
    config: Omit<IFatherConfig, 'extends'>;
    userConfig: IFatherConfig;

    /**
     * lifecycle
     */
    onAllBuildComplete: () => void;
  };

export enum IFatherBuildTypes {
  BUNDLE = 'bundle',
  BUNDLESS = 'bundless',
}

export enum IFatherJSTransformerTypes {
  BABEL = 'babel',
  ESBUILD = 'esbuild',
  SWC = 'swc',
}

export enum IFatherPlatformTypes {
  NODE = 'node',
  BROWSER = 'browser',
}

export enum IFatherBundlessTypes {
  ESM = 'esm',
  CJS = 'cjs',
}

export enum IFatherBundlerTypes {
  WEBPACK = 'webpack',
  UTOO_PACK = 'utoopack',
}

export enum IFatherDtsCompilerTypes {
  TSC = 'tsc',
  TSGO = 'tsgo',
}

export interface IFatherDtsConfig {
  /**
   * declaration compiler
   * @default tsc
   * @experimental tsgo uses the TypeScript >=7.1.2 Compiler API (direct or
   * `@typescript/native` alias) on Node.js with `process.getBuiltinModule`.
   * Older setups temporarily use the TypeScript 7 or native-preview CLI
   * with an upgrade warning. Compilation errors do not trigger fallback.
   */
  compiler?: `${IFatherDtsCompilerTypes}`;

  /**
   * fail when a scheduled declaration cannot be generated
   * @default false
   */
  failOnError?: boolean;
}

export type IFatherUtooPackConfig = Partial<IUtooPackBundleOptions['config']>;

export interface IFatherBaseConfig {
  /**
   * compile platform
   * @default browser
   */
  platform?: `${IFatherPlatformTypes}`;

  /**
   * define global constants for source code, like webpack
   */
  define?: Record<string, string>;

  /**
   * configure module resolve alias, like webpack
   */
  alias?: Record<string, string>;

  /**
   * configure extra babel presets
   */
  extraBabelPresets?: IBundlerWebpackConfig['extraBabelPresets'];

  /**
   * configure extra babel plugins
   */
  extraBabelPlugins?: IBundlerWebpackConfig['extraBabelPlugins'];

  /**
   * configure transform runtime
   */
  transformRuntime?: {
    /**
     * absolute dir path which contains @babel/runtime
     */
    absoluteRuntime?: string;
  };

  /**
   * output sourcemap
   */
  sourcemap?: boolean;

  /**
   * compile targets
   */
  targets?: Record<string, number>;

  /**
   * bundler type - webpack or utoopack
   */
  bundler?: `${IFatherBundlerTypes}`;

  /**
   * root path for utoopack
   *
   * when you use utoopack under monorepo, you should use this set monorepo rootPath
   *
   * it will help find the root node_modules for utoopack resolver.
   */
  rootPath?: string;

  /**
   * configure TypeScript declaration generation
   */
  dts?: IFatherDtsConfig;
}

export interface IFatherBundlessConfig extends IFatherBaseConfig {
  /**
   * choose .js/.mjs/.cjs by package type and match declaration extensions
   * @default false
   */
  autoExtension?: boolean;

  /**
   * complete module references in JavaScript and declarations independently
   * @default each extension option follows autoExtension (false by default)
   */
  redirect?: {
    js?: { extension?: boolean };
    dts?: { extension?: boolean };
  };

  /**
   * source code directory
   * @default src
   */
  input?: string;

  /**
   * output directory
   */
  output?: string;

  /**
   * specific transformer
   * @note  father will auto-select transformer by default (babel for browser files, esbuild for node files)
   */
  transformer?: `${IFatherJSTransformerTypes}`;

  /**
   * override config for each sub-directory or file via key-value
   */
  overrides?: Record<
    string,
    Omit<IFatherBundlessConfig, 'input'> & IFatherBaseConfig
  >;

  /**
   * ignore specific directories & files via ignore syntax
   */
  ignores?: string[];

  /**
   * compiler parallel
   */
  parallel?: boolean;
}

export interface IFatherBundleConfig extends IFatherBaseConfig {
  /**
   * bundle entry config
   * @default src/index.{js,ts,jsx,tsx}
   * @note    support to override config for each entry via key-value
   */
  entry?:
    | string
    | Record<string, Omit<IFatherBundleConfig, 'entry'> & IFatherBaseConfig>;

  /**
   * bundle output path
   * @default dist/umd
   */
  output?: string | { path?: string; filename?: string };

  /**
   * extract CSS
   * @default true
   */
  extractCSS?: boolean;

  /**
   * external dependencies
   * @note  like umi externals
   */
  externals?: IBundlerWebpackConfig['externals'];

  /**
   * modify webpack config via webpack-chain
   */
  chainWebpack?: (
    memo: IWebpackChain,
    args: { env: string; webpack: Compiler['webpack'] },
  ) => IWebpackChain;

  /**
   * configure postcss
   */
  postcssOptions?: IBundlerWebpackConfig['postcssLoader'];

  /**
   * configure autoprefixer
   */
  autoprefixer?: Autoprefixer.Options;

  /**
   * output library name
   */
  name?: string;

  /**
   * configure less variables
   */
  theme?: Record<string, string>;

  /**
   * output unminified js file
   * @default false
   * @note When set to true, unminified js file will be generated in the same directory without sourcemap.
   */
  generateUnminified?: boolean;

  /**
   * copy
   */
  copy?: IBundlerWebpackConfig['copy'];

  /**
   * scope hoisting
   */
  concatenateModules?: boolean;

  /**
   * configure utoopack
   */
  utoopack?: IFatherUtooPackConfig;
}

export interface IFatherPreBundleConfig {
  /**
   * output directory
   * @default compiled
   */
  output?: string;
  /**
   * dependencies or entries need to be pre-bundled
   */
  deps: string[] | Record<string, { minify?: boolean; dts?: boolean }>;

  /**
   * extra dep declarations need to be pre-bundled
   */
  extraDtsDeps?: string[];

  /**
   * extra dependencies & declarations need to be externalized
   * @note  all deps & package.json dependencies will be added to externals by default
   */
  extraExternals?: Record<string, string>;
}

export interface IFatherConfig extends IFatherBaseConfig {
  extends?: string;

  /**
   * bundler config (umd)
   */
  umd?: IFatherBundleConfig;

  /**
   * transformer config (esm)
   */
  esm?: IFatherBundlessConfig & {
    /**
     * resolve dependency subpaths for packages without exports
     * @default false
     */
    resolveDepSubpath?: boolean;

    /**
     * output directory
     * @default dist/esm
     */
    output?: string;
  };

  /**
   * transformer config (cjs)
   */
  cjs?: IFatherBundlessConfig & {
    /**
     * output directory
     * @default dist/cjs
     */
    output?: string;
  };

  /**
   * deps pre-bundle config
   */
  prebundle?: IFatherPreBundleConfig;

  /**
   * extra plugins
   */
  plugins?: string[];

  /**
   * extra presets
   */
  presets?: string[];
}
