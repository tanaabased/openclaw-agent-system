import { basename, dirname, join, resolve } from 'node:path';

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
  // Both executables bootstrap the public launcher. They may still be invoked by explicit tool id.
  const ids = Object.keys(manifest.tools ?? {}).filter((id) => id !== 'node' && id !== 'codex');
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
  );
  return { directory, changed, configured: ids.length > 0 };
}

const component = 'declared-tools';
export async function codexShimFinding(
  pluginData: string,
  manifest: AgentManifest,
  launcher: Awaited<ReturnType<typeof inspectCodexLauncher>>,
): Promise<AgentSystemLifecycleFinding[]> {
  try {
    const result = await check(pluginData, manifest, false, launcher);
    // doctor already reports the launcher prerequisite under its own component.
    if (result.launcher) return result.launcher.component === component ? [result.launcher] : [];
    if (!result.changed && !result.configured) return [];
    return [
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
  return report;
}
