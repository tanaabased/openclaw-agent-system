import { basename, dirname, join, resolve } from 'node:path';

import codexProfileShimPath from './codex-profile-shim-path.ts';
import { inspectCodexLauncher } from '../agent/identity/codex-shell-launcher.ts';
import type {
  AgentSystemLifecycleFinding,
  AgentSystemLifecycleReconcileResult,
} from '../core/lifecycle-registry.ts';
import type { AgentManifest } from '../manifest/types.ts';
import declaredShims, { DeclaredShimDirectoryError } from './declared-shims.ts';

export const codexShimDirectory = (pluginData: string) => join(pluginData, 'declared-bin');

async function check(
  pluginData: string,
  manifest: AgentManifest,
  repair: boolean,
  inspectedLauncher?: Awaited<ReturnType<typeof inspectCodexLauncher>>,
  launcherOptions?: Parameters<typeof inspectCodexLauncher>[0],
) {
  const directory = codexShimDirectory(pluginData);
  const contextual = [
    ...(manifest.git ? ['git'] : []),
    ...(manifest.github ? ['gh'] : []),
    ...(manifest.google ? ['gog'] : []),
  ];
  const ids = [
    ...contextual,
    // node and codex bootstrap the public launcher and remain available by explicit tool id.
    ...Object.keys(manifest.tools ?? {}).filter((id) => id !== 'node' && id !== 'codex'),
  ];
  const launcher = ids.length
    ? (inspectedLauncher ?? (await inspectCodexLauncher(launcherOptions)))
    : undefined;
  if (launcher && (launcher.status !== 'healthy' || !launcher.path)) return { directory, launcher };
  const dataRoot = dirname(resolve(pluginData));
  if (
    ids.length &&
    (basename(dataRoot) !== 'data' ||
      basename(dirname(dataRoot)) !== 'plugins' ||
      !basename(pluginData).startsWith('agent-system-'))
  ) {
    return {
      directory,
      launcher: {
        component: 'declared-tools',
        status: 'drift' as const,
        code: 'declared-shims-profile-unavailable',
        message: 'run agent-system install from the selected Codex profile to generate its shims.',
      },
    };
  }
  const changed = await declaredShims(
    directory,
    launcher?.path ?? '',
    ids,
    repair,
    dirname(dirname(dataRoot)),
    contextual,
  );
  return { directory, changed, configured: ids.length > 0, contextual: contextual.length > 0 };
}

const component = 'declared-tools';
export async function codexShimFinding(
  pluginData: string,
  manifest: AgentManifest,
  launcher: Awaited<ReturnType<typeof inspectCodexLauncher>>,
  workspace?: string,
  environment: Readonly<NodeJS.ProcessEnv> = process.env,
  signal?: AbortSignal,
): Promise<AgentSystemLifecycleFinding[]> {
  try {
    const result = await check(pluginData, manifest, false, launcher);
    // doctor already reports the launcher prerequisite under its own component.
    if (result.launcher) return result.launcher.component === component ? [result.launcher] : [];
    if (!result.changed && !result.configured) return [];
    return [
      ...(workspace && result.contextual
        ? [await codexProfileShimPath(result.directory, workspace, environment, false, signal)]
        : []),
      {
        component,
        status: result.changed ? 'drift' : 'healthy',
        code: result.changed ? 'declared-shims-drift' : 'declared-shims-ready',
        message: result.directory,
        ...(result.changed && { remediation: 'run agent-system install.' }),
      },
    ];
  } catch (error) {
    if (!(error instanceof DeclaredShimDirectoryError)) throw error;
    return [
      {
        component,
        status: 'blocked',
        code: 'declared-shims-directory-invalid',
        message: error.message,
        remediation: 'move the conflicting entry aside, then run agent-system install.',
      },
    ];
  }
}

export async function reconcileCodexShims(
  pluginData: string,
  manifest: AgentManifest,
  launcherOptions: Parameters<typeof inspectCodexLauncher>[0],
  workspace?: string,
) {
  const result = await check(pluginData, manifest, true, undefined, launcherOptions);
  const report: AgentSystemLifecycleReconcileResult = { outcomes: [], warnings: [] };
  if (result.launcher)
    report.warnings.push({
      component,
      code: result.launcher.code,
      message: [
        result.launcher.message,
        'remediation' in result.launcher && result.launcher.remediation,
      ]
        .filter(Boolean)
        .join(' '),
    });
  else if (result.configured || result.changed)
    report.outcomes.push({
      component,
      status: result.changed ? 'updated' : 'unchanged',
      code: 'declared-shims-ready',
      message: result.directory,
    });
  if (workspace && result.contextual) {
    const path = await codexProfileShimPath(
      result.directory,
      workspace,
      launcherOptions?.environment ?? process.env,
      true,
      launcherOptions?.signal,
    );
    if (path.status === 'healthy')
      report.outcomes.push({
        component: path.component,
        status: path.updated ? 'updated' : 'unchanged',
        code: path.code,
        message: path.message,
      });
    else
      report.warnings.push({
        component: path.component,
        code: path.code,
        message: [path.message, path.remediation].join(' '),
      });
  }
  return report;
}
