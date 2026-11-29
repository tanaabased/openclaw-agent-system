import { bindCodexLauncher } from './codex-shell-launcher.ts';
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
    let launcher: Awaited<ReturnType<typeof bindCodexLauncher>>['finding'] | undefined;
    const result = await bindCodexWorkspace(options.pluginData, options.workspace, {
      allowInactive: options.allowInactive,
      ...(options.launcher || options.destination
        ? {
            async installLauncher(previous) {
              const installed = await bindCodexLauncher(options.destination, previous);
              launcher = installed.finding;
              return installed.record;
            },
          }
        : {}),
    });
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
