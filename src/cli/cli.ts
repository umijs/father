import { deepmerge, yParser } from '@umijs/utils';
import { BUILD_COMMANDS, DEV_COMMAND } from '../constants';
import { Service } from '../service/service';
import { logger } from '../utils';
import {
  checkLocal,
  checkVersion as checkNodeVersion,
  setNoDeprecation,
  setNodeTitle,
} from './node';

interface IOpts {
  args?: yParser.Arguments;
}

export async function run(_opts?: IOpts) {
  checkNodeVersion();
  checkLocal();
  setNodeTitle();
  setNoDeprecation();

  const args =
    _opts?.args ||
    yParser(process.argv.slice(2), {
      alias: {
        version: ['v'],
        help: ['h'],
      },
      boolean: ['version'],
    });
  const command = args._[0];
  // Exit cleanly on Ctrl+C so pnpm does not report an error.
  /* istanbul ignore next -- @preserve */
  const handleSigint = () => process.exit(0);

  if (command === DEV_COMMAND) {
    process.env.NODE_ENV = 'development';
    process.on('SIGINT', handleSigint);
  } else if (BUILD_COMMANDS.includes(command)) {
    process.env.NODE_ENV = 'production';
  }

  // set quiet mode for logger
  if (args.quiet) logger.setQuiet(args.quiet);

  try {
    const service = new Service();

    await service.run2({
      name: command,
      args: deepmerge({}, args),
    });

    // handle restart for dev command
    if (command === DEV_COMMAND) {
      async function listener(data: any) {
        if (data?.type === 'RESTART') {
          // Remove this run's listeners before registering the next ones.
          process.off('message', listener);
          process.off('SIGINT', handleSigint);

          // restart
          run({ args });
        }
      }

      process.on('message', listener);
    }
  } catch (e: any) {
    logger.error(e);
    process.exit(1);
  }
}
