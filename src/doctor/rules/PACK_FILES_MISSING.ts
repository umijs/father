import path from 'path';
import type { IDoctorReport } from '..';
import type { IApi } from '../../types';

// Match whole directory names so "dist" covers "dist/cjs" but not "dist-extra".
function directoryPrefix(dir: string) {
  return dir && !dir.endsWith('/') ? `${dir}/` : dir;
}

export default (api: IApi) => {
  api.addRegularCheckup(
    ({ bundleConfigs, bundlessConfigs, preBundleConfig }) => {
      if (api.pkg.files) {
        // npm accepts one leading ./ or / and preserves backslashes in files rules.
        const files: string[] = api.pkg.files.map((file: string) =>
          directoryPrefix(file.replace(/^\.?\//, '')),
        );
        const entities: string[] = [];
        const errors: IDoctorReport = [];

        // dist entities
        bundleConfigs.forEach((c) => entities.push(c.output.path));
        bundlessConfigs.forEach((c) => entities.push(c.output));
        Object.values(preBundleConfig.deps).forEach((c) =>
          entities.push(path.relative(api.cwd, path.dirname(c.output))),
        );
        Object.values(preBundleConfig.dts).forEach((c) =>
          entities.push(path.relative(api.cwd, path.dirname(c.output))),
        );

        // TODO: main/module entities
        // TODO: outside import entities (eg: template)

        entities.forEach((output) => {
          // Match the builder's path.join and keep literal backslashes on POSIX.
          const outputPath = path.join(api.cwd, output);
          const dir = directoryPrefix(
            path.relative(api.cwd, outputPath).split(path.sep).join('/'),
          );
          if (files.every((f) => !dir.startsWith(f))) {
            errors.push({
              type: 'error',
              problem: `The output entity \'${output}\` is not in the \`files\` field of the package.json file, it will not be published`,
              solution: 'Add it to the `files` field of the package.json file',
            });
          }
        });

        return errors;
      }
    },
  );
};
