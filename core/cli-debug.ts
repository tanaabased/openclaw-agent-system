import { AsyncLocalStorage } from 'node:async_hooks';
import debug from 'debug';

const scope = new AsyncLocalStorage<boolean>();
export function debugDefault(environment: Readonly<NodeJS.ProcessEnv>) {
  return /^(1|true|yes|on)$/iu.test(
    environment.AGENT_SYSTEM_DEBUG ?? environment.RUNNER_DEBUG ?? '',
  );
}

export function withCliDebug<T>(
  command: string,
  flag: boolean,
  environment: Readonly<NodeJS.ProcessEnv>,
  run: () => Promise<T>,
  runtimePath?: string,
) {
  const logger = debug('agent-system:cli');
  const enabled = flag || debugDefault(environment);
  if (
    flag ||
    environment.AGENT_SYSTEM_DEBUG !== undefined ||
    environment.RUNNER_DEBUG !== undefined
  )
    logger.enabled = enabled;
  logger(runtimePath ? 'run %s from %s' : 'run %s', command, ...(runtimePath ? [runtimePath] : []));
  return scope.run(enabled, run);
}

export function setupDebugEnabled(environment: Readonly<NodeJS.ProcessEnv>) {
  return scope.getStore() ?? environment.RUNNER_DEBUG === '1';
}

export function cliSetupDebugOutput() {
  return scope.getStore() ? (value: string) => process.stderr.write(value) : undefined;
}
