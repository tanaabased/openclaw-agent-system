import { realpath } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join } from 'node:path';

import { connectCodexThreads } from '../agent/codex-thread-client.ts';
import type { AgentSystemLifecycleFinding } from '../core/lifecycle-registry.ts';
import { nativeObject } from '../utils/native-object.ts';

/** Use Codex's versioned profile editor so comments, other settings and concurrent edits survive. */
export default async function codexProfileShimPath(
  directory: string,
  workspace: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  repair: boolean,
  signal?: AbortSignal,
): Promise<AgentSystemLifecycleFinding & { updated?: boolean }> {
  const component = 'codex-shell-path';
  const home = await realpath(dirname(dirname(dirname(dirname(directory)))));
  const ready = {
    component,
    status: 'healthy' as const,
    code: 'codex-shim-path-ready',
    message: directory,
  };
  const drift = {
    component,
    status: 'drift' as const,
    code: 'codex-shim-path-drift',
    message: 'Codex shells do not resolve the profile shims first.',
    remediation: 'Run agent-system install.',
  };
  const manual = {
    ...drift,
    code: 'codex-shim-path-override',
    remediation:
      'Prepend ' +
      directory +
      ' to the overriding Codex shell PATH and set allow_login_shell to false.',
  };
  function path(config: unknown): string | undefined {
    if (
      !nativeObject(config) ||
      !nativeObject(config.shell_environment_policy) ||
      !nativeObject(config.shell_environment_policy.set)
    )
      return;
    const value = config.shell_environment_policy.set.PATH;
    return typeof value === 'string' ? value : undefined;
  }
  let connection: Awaited<ReturnType<typeof connectCodexThreads>> | undefined;
  try {
    connection = await connectCodexThreads(workspace, home, { signal });
    const { request } = connection;
    const read = () => request('config/read', { cwd: workspace, includeLayers: true });
    const config = await read();
    const layer =
      Array.isArray(config.layers) &&
      config.layers.find(
        (entry) =>
          nativeObject(entry) &&
          nativeObject(entry.name) &&
          entry.name.type === 'user' &&
          entry.name.file === join(home, 'config.toml'),
      );
    if (!layer || !nativeObject(layer.config) || typeof layer.version !== 'string')
      throw new Error('Codex profile configuration unavailable.');
    const configured = path(layer.config);
    const first = (value?: string) => value?.split(delimiter)[0] === directory;
    function effective(result: Record<string, unknown>) {
      return (
        nativeObject(result.config) &&
        first(path(result.config)) &&
        result.config.allow_login_shell === false
      );
    }
    if (first(configured) && layer.config.allow_login_shell === false)
      return effective(config) ? ready : manual;
    if ((configured !== undefined && !first(configured)) || layer.config.allow_login_shell === true)
      return manual;
    if (!repair) return drift;
    const entries = (configured ?? environment.PATH ?? '')
      .split(delimiter)
      .filter((entry) => isAbsolute(entry) && !entry.startsWith(join(home, 'tmp') + '/'));
    if (entries.every((entry) => entry === directory)) return manual;
    await connection.request('config/batchWrite', {
      filePath: join(home, 'config.toml'),
      expectedVersion: layer.version,
      edits: [
        {
          keyPath: 'shell_environment_policy.set.PATH',
          value: [...new Set([directory, ...entries])].join(delimiter),
          mergeStrategy: 'replace',
        },
        { keyPath: 'allow_login_shell', value: false, mergeStrategy: 'replace' },
      ],
    });
    return effective(await read()) ? { ...ready, updated: true } : manual;
  } catch {
    signal?.throwIfAborted();
    return {
      component,
      status: 'blocked',
      code: 'codex-shim-path-unavailable',
      message: 'Could not verify the shell PATH in the selected Codex profile.',
      remediation:
        'Check that Codex can read its profile configuration, then rerun agent-system install.',
    };
  } finally {
    await connection?.close();
  }
}
