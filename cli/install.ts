import { createClackPrompter } from 'openclaw/plugin-sdk/setup-runtime';
import { formatErrorMessage } from 'openclaw/plugin-sdk/error-runtime';

import { AutomationError } from '../agent/automations/automation-errors.ts';
import { retainAutomationGatewayDiagnostic } from '../agent/automations/automation-gateway-diagnostic.ts';
import { retainSessionDispatchDiagnostic } from '../credentials/session-dispatch-diagnostic.ts';

import { manifestNotices } from './diagnostic-notices.ts';
import confirmSessionDispatch from './session-dispatch-consent.ts';
import { presentInstall, presentInstallFailure } from './lifecycle-output.ts';
import presentCliCommand from './presentation.ts';
import confirmSetupInstall, { type SetupConsentOptions } from './setup-consent.ts';
import {
  AgentInstallError,
  type default as AgentInstallService,
} from '../agent/lifecycle/install-service.ts';
import type AgentManifestService from '../manifest/service.ts';
import {
  type CliOutput,
  type CliStyles,
  writeCliDiagnosticNotices,
  writeCliJson,
} from './output.ts';
import { AgentSystemLifecycleError } from '../core/lifecycle-registry.ts';
import { selectedSetupPhases } from '../agent/lifecycle/install-options.ts';

export interface InstallAgentSystemOptions extends Pick<
  SetupConsentOptions,
  | 'yes'
  | 'nonInteractive'
  | 'skipSetup'
  | 'skipSetupHost'
  | 'skipSetupAgent'
  | 'environment'
  | 'input'
  | 'prompt'
> {
  installService: Pick<AgentInstallService, 'install'> &
    Partial<Pick<AgentInstallService, 'sessionDispatchPlan'>>;
  json: boolean;
  manifestService: Pick<AgentManifestService, 'loadForCommandDirectory'>;
  output: CliOutput;
  rebuildCodexPath?: boolean;
  manualSessionDispatch?: boolean;
  setExitCode(code: number): void;
  styles?: CliStyles;
  terminalColumns?: number;
  workspaceDir: string;
}

/** Reconcile every configured lifecycle component for the current workspace manifest. */
async function installAgentSystem(options: InstallAgentSystemOptions): Promise<void> {
  const result = await options.manifestService.loadForCommandDirectory(options.workspaceDir, 'cli');
  if (result.status !== 'loaded') {
    writeCliDiagnosticNotices(options, manifestNotices(result));
    options.setExitCode(1);
    return;
  }

  writeCliDiagnosticNotices(options, manifestNotices(result));
  let sessionDispatchConsent = false;
  try {
    const plan = await options.installService.sessionDispatchPlan?.(
      result.manifest,
      options.manualSessionDispatch,
    );
    if (plan?.enrollmentRequired) {
      sessionDispatchConsent = await confirmSessionDispatch(
        { ...options, runtime: 'openclaw' },
        plan.consumers,
      );
      if (!sessionDispatchConsent) {
        writeCliDiagnosticNotices(options, [
          {
            severity: 'error',
            message:
              'session dispatch enrollment was not approved; use interactive install or --yes. code=session-dispatch-approval-required',
          },
        ]);
        if (options.json)
          writeCliJson(options.output, {
            status: 'blocked',
            code: 'session-dispatch-approval-required',
          });
        options.setExitCode(1);
        return;
      }
    }
  } catch {
    writeCliDiagnosticNotices(options, [
      {
        severity: 'error',
        message:
          'session dispatch enrollment could not be inspected; no installation changes were made. code=session-dispatch-inspection-failed',
      },
    ]);
    if (options.json)
      writeCliJson(options.output, {
        status: 'blocked',
        code: 'session-dispatch-inspection-failed',
      });
    options.setExitCode(1);
    return;
  }
  if (
    !(await confirmSetupInstall({
      ...options,
      runtime: 'openclaw',
      prompt: options.prompt ?? ((input) => createClackPrompter(process.stderr).confirm(input)),
      setup: result.manifest.setup,
      setupHost: result.manifest.setupHost,
      workspaceDir: result.scope.workspaceDir,
    }))
  ) {
    const message = 'install: installation cancelled before making changes. code=setup-declined';
    writeCliDiagnosticNotices(options, [{ severity: 'notice', message }]);
    options.setExitCode(1);
    return;
  }
  try {
    const selection = selectedSetupPhases(options);
    const installed = await options.installService.install({
      runtime: 'openclaw',
      ...(options.manualSessionDispatch ? { manualSessionDispatch: true } : {}),
      ...(sessionDispatchConsent
        ? {
            sessionDispatchConsent: true,
            async assertCurrent() {
              const current = await options.manifestService.loadForCommandDirectory(
                options.workspaceDir,
                'cli',
              );
              if (
                current.status !== 'loaded' ||
                current.digest !== result.digest ||
                current.path !== result.path ||
                current.scope.workspaceDir !== result.scope.workspaceDir
              )
                throw new AgentInstallError(
                  'The manifest changed after session dispatch consent; rerun Install.',
                  'session-dispatch-plan-changed',
                );
            },
          }
        : {}),
      manifest: result.manifest,
      workspaceDir: result.scope.workspaceDir,
      ...(selection.skipSetupHost ? { skipSetupHost: true } : {}),
      ...(selection.skipSetupAgent ? { skipSetupAgent: true } : {}),
      ...(options.rebuildCodexPath ? { rebuildCodexPath: true } : {}),
    });
    const partial = installed.outcomes.some(({ status }) => status === 'deferred');
    presentInstall(
      options,
      partial ? { ...installed, status: 'partial' } : installed,
      result.manifest.agent.id,
    );
    if (partial) options.setExitCode(2);
  } catch (error) {
    const failure = error instanceof AgentSystemLifecycleError ? error : undefined;
    const automationGatewayDiagnostic =
      failure?.component === 'automations' &&
      failure.cause instanceof AutomationError &&
      (failure.cause.diagnostic || failure.code.startsWith('automation-gateway-'))
        ? retainAutomationGatewayDiagnostic(failure.cause.diagnostic)
        : undefined;
    const blocked = {
      component:
        failure?.component ?? (error instanceof AgentInstallError ? 'credentials' : 'install'),
      code: failure?.code ?? (error instanceof AgentInstallError ? error.code : 'install-failed'),
      message: error instanceof Error ? error.message : 'Installation failed.',
      ...(failure?.stepId ? { stepId: failure.stepId } : {}),
      ...(automationGatewayDiagnostic ? { automationGatewayDiagnostic } : {}),
      ...(failure?.sessionDispatchDiagnostic
        ? {
            sessionDispatchDiagnostic: retainSessionDispatchDiagnostic(
              failure.sessionDispatchDiagnostic,
            ),
          }
        : {}),
    };
    presentInstallFailure(options, {
      agentId: result.manifest.agent.id,
      workspaceDir: result.scope.workspaceDir,
      blocked,
      progress: failure?.progress,
      diagnosticMessage: formatErrorMessage(error),
    });
    options.setExitCode(1);
  }
}

export default presentCliCommand(installAgentSystem);
