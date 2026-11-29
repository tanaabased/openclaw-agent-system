import { join } from 'node:path';

import { bindCodexLauncher } from './codex-shell-launcher.ts';
import { codexLauncherStore, codexStoragePaths } from '../storage/codex-storage.ts';
import withWorkflowLock from '../storage/workflow-lock.ts';
import {
  bindCodexWorkspace,
  inspectCodexWorkspaceBinding,
  previewCodexWorkspace,
  unbindCodexWorkspace,
  type CodexWorkspacePreview,
} from './codex-workspace-binding.ts';

export interface BindingOptions {
  allowInactive: boolean;
  confirm: boolean;
  launcher?: boolean;
  destination?: string;
  pluginData?: string;
  workspace?: string;
}

function summarizePreview(preview: CodexWorkspacePreview) {
  if (preview.status === 'invalid-workspace') return preview;
  const manifest = preview.manifest;
  if (manifest.status === 'unmanaged') {
    return {
      status: 'ready' as const,
      workspaceDir: preview.workspaceDir,
      manifest: { status: 'missing' },
    };
  }
  if (manifest.status === 'invalid') {
    return {
      status: 'ready' as const,
      workspaceDir: preview.workspaceDir,
      manifest: {
        status: 'invalid',
        path: manifest.path,
        diagnostics: manifest.diagnostics.map(({ code, message }) => ({ code, message })),
      },
    };
  }
  return {
    status: 'ready' as const,
    workspaceDir: preview.workspaceDir,
    manifest: {
      status: 'valid',
      path: manifest.path,
      digest: manifest.digest,
      agentId: manifest.manifest.agent.id,
      diagnostics: manifest.diagnostics.map(({ code, message }) => ({ code, message })),
    },
  };
}

export async function codexBindingCommand(action: string, options: BindingOptions) {
  if ((options.launcher || options.destination) && action !== 'bind')
    throw new Error('launcher installation requires a confirmed bind');
  if (action === 'preview') {
    if (!options.workspace) throw new Error('--workspace is required');
    if (options.pluginData || options.confirm || options.allowInactive) {
      throw new Error('preview accepts only --workspace');
    }
    return summarizePreview(await previewCodexWorkspace(options.workspace));
  }

  if (!options.pluginData) throw new Error('--plugin-data is required');
  if (action === 'inspect') {
    if (options.workspace || options.confirm || options.allowInactive) {
      throw new Error('inspect accepts only --plugin-data');
    }
    const inspection = await inspectCodexWorkspaceBinding(options.pluginData);
    return inspection.status === 'bound'
      ? {
          status: 'bound',
          path: inspection.path,
          binding: inspection.binding,
          preview: summarizePreview(inspection.preview),
        }
      : inspection;
  }
  if (action === 'bind') {
    if (!options.workspace) throw new Error('--workspace is required');
    if (!options.confirm) throw new Error('binding changes require --confirm');
    const pluginData = options.pluginData;
    const result = await bindCodexWorkspace(pluginData, options.workspace, {
      allowInactive: options.allowInactive,
    });
    let launcher;
    if (result.status === 'bound' && (options.launcher || options.destination)) {
      const preview = result.preview;
      const manifest =
        preview.status === 'ready' && preview.manifest.status === 'loaded'
          ? preview.manifest.manifest
          : undefined;
      try {
        launcher = await withWorkflowLock(
          join(codexStoragePaths(pluginData).installationRoot, 'codex-launcher'),
          'Codex shell launcher',
          async () => {
            const store = await codexLauncherStore(pluginData, manifest);
            const previous = await store.readCodexLauncher();
            const { finding, record } = await bindCodexLauncher(options.destination, previous);
            if (record) {
              await store.install();
              await store.write([
                { table: 'codexLaunchers', action: 'save', row: { id: 'launcher', value: record } },
              ]);
            }
            return finding;
          },
        );
      } catch (error) {
        launcher = {
          component: 'shell-launcher',
          status: 'drift' as const,
          code: 'launcher-install-failed',
          message:
            error instanceof Error ? error.message : 'could not save Codex launcher metadata.',
          remediation: 'check Agent System installation storage, then rerun Codex Binding.',
        };
      }
    }
    return {
      ...result,
      preview: summarizePreview(result.preview),
      ...(launcher && { launcher }),
    };
  }
  if (action === 'unbind') {
    if (options.workspace || options.allowInactive) {
      throw new Error('unbind accepts only --plugin-data and --confirm');
    }
    if (!options.confirm) throw new Error('binding changes require --confirm');
    return unbindCodexWorkspace(options.pluginData);
  }

  throw new Error(`unsupported binding action: ${action}`);
}
