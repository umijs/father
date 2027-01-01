import { winPath } from '@umijs/utils';
import path from 'path';
import {
  getTsconfig,
  getTsconfigDisplayPath,
  getTsconfigPath,
} from '../../builder/bundless/dts';
import type { IApi } from '../../types';

export default (api: IApi) => {
  api.addRegularCheckup(({ bundlessConfigs }) => {
    if (bundlessConfigs.length) {
      const tsconfigPath = getTsconfigPath(api.cwd);
      // only check when tsconfig.json is in cwd
      const tsconfig =
        tsconfigPath?.includes(winPath(api.cwd)) && getTsconfig(api.cwd);

      if (tsconfig && tsconfig.options.declaration) {
        // Include the separator so a sibling like src-extra cannot match src.
        const inputs = bundlessConfigs.map(({ input }) =>
          winPath(path.join(api.cwd, input, path.sep)),
        );
        const hasSource = tsconfig.fileNames.some((file) =>
          inputs.some((input) => winPath(file).startsWith(input)),
        );

        if (!hasSource) {
          const configName = getTsconfigDisplayPath(api.cwd, tsconfig);
          return {
            type: 'error',
            problem: `No source file included in ${configName}, so even if the \`declaration\` option is enabled, no \`.d.ts\` dist files will be generated`,
            solution: `Add source directory to ${configName} \`include\` option, or disable the \`declaration\` option if you don't need \`.d.ts\` dist files`,
          };
        }
      }
    }
  });
};
