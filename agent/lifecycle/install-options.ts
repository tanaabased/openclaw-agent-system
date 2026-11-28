import type { AgentManifest } from '../../manifest/types.ts';
import type { AgentSystemLifecycleWarning } from '../../core/lifecycle-registry.ts';

export interface InstallSetupOptions {
  skipSetup?: boolean;
  skipSetupHost?: boolean;
  skipSetupAgent?: boolean;
}

export function selectedSetupPhases(options: InstallSetupOptions): {
  skipSetupHost: boolean;
  skipSetupAgent: boolean;
} {
  return {
    skipSetupHost: options.skipSetup === true || options.skipSetupHost === true,
    skipSetupAgent: options.skipSetup === true || options.skipSetupAgent === true,
  };
}

export function setupSkipWarnings(
  options: InstallSetupOptions,
  manifest: AgentManifest,
): AgentSystemLifecycleWarning[] {
  const { skipSetupAgent, skipSetupHost } = selectedSetupPhases(options);
  if (skipSetupAgent && skipSetupHost)
    return manifest.setup || manifest.setupHost
      ? [
          {
            component: 'setup',
            code: 'setup-skipped',
            message: 'Setup was skipped; declared steps have not been verified or applied.',
          },
        ]
      : [];
  if (skipSetupHost && manifest.setupHost)
    return [
      {
        component: 'setup',
        code: 'setup-host-skipped',
        message: 'Host setup was skipped; declared steps have not been verified or applied.',
      },
    ];
  if (skipSetupAgent && manifest.setup)
    return [
      {
        component: 'setup',
        code: 'setup-agent-skipped',
        message: 'Agent setup was skipped; declared steps have not been verified or applied.',
      },
    ];
  return [];
}
