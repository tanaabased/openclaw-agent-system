import { codexCommandTools } from './codex-command-tools.ts';
import { codexShimFinding, reconcileCodexShims } from '../../paths/codex-declared-shims.ts';
import { codexLauncherLookup, inspectCodexLauncher } from '../identity/codex-shell-launcher.ts';
import codexHostAccess from '../codex-host-access.ts';
import { codexOpCredential, type CodexOpDependencies } from '../../credentials/codex-op.ts';
import codexStorageLocation, {
  canonicalCodexHome,
  codexLauncherStore,
} from '../storage/codex-storage.ts';
import { parseStorageConfig } from '../../manifest/storage-schema.ts';
import { readCodexConfiguration } from '../codex-configuration.ts';
import { pendingStorageMigration, storageLifecycles } from '../storage/storage-lifecycle.ts';
import { delimiter } from 'node:path';
import { codexInstanceStore } from '../tasks/dispatch/codex-assignment-claims.ts';
import instanceIdentity from '../identity/instance-identity.ts';

import { inspectCodexIntake } from '../codex-intake.ts';
import { inspectCodexPickup } from '../automations/codex-pickup-readiness.ts';
import { inspectCodexAutomations } from '../automations/codex-automations.ts';
import type {
  CodexAutomationInputs,
  CodexAutomationPlan,
} from '../automations/codex-automation-plan.ts';
import runCodexSetupProcess from '../codex-process-runner.ts';
import {
  inspectCodexWorkspaceBinding,
  type CodexWorkspaceBindingInspection,
} from '../identity/codex-workspace-binding.ts';
import {
  setupSkipWarnings,
  selectedSetupPhases,
  type InstallSetupOptions,
} from './install-options.ts';
import SetupLifecycleService from './setup-lifecycle.ts';
import createSetupCommandRunner, { type SetupProcessRunner } from './setup-runner.ts';
import {
  AgentSystemLifecycleError,
  type AgentSystemLifecycleFinding,
  type AgentSystemLifecycleReconcileResult,
} from '../../core/lifecycle-registry.ts';
import type { AgentSetupCommand } from '../../manifest/setup-schema.ts';
import { githubNotificationRuntimeDiagnostics } from '../../channels/github/notification-policy.ts';
import createEnvironmentExportLifecycle from '../../environment/export-lifecycle.ts';
import { resolveWorkspaceEnvironment } from '../../environment/service.ts';

interface CodexSetupSnapshot {
  agentId: string;
  bindingPath: string;
  credentialScope?: string;
  manifestDigest: string;
  manifestPath: string;
  workspaceDir: string;
  manifest: Extract<
    Extract<CodexWorkspaceBindingInspection, { status: 'bound' }>['preview'],
    { status: 'ready' }
  >['manifest'] & { status: 'loaded' };
}

export interface CodexSetupDependencies {
  op?: CodexOpDependencies;
  automationInputs?: CodexAutomationInputs;
  codexHome?: string;
  baseEnvironment?: Readonly<NodeJS.ProcessEnv>;
  inspectBinding?: typeof inspectCodexWorkspaceBinding;
  runCommandWithTimeout?: SetupProcessRunner;
  temporaryDirectory?: string;
  writeDebug?: (value: string) => void;
}

export class CodexSetupError extends Error {
  override name = 'CodexSetupError';

  constructor(
    readonly code: string,
    message: string,
    readonly partialInstall?: AgentSystemLifecycleReconcileResult & {
      findings: AgentSystemLifecycleFinding[];
    },
  ) {
    super(message);
  }
}

function unavailable(inspection: CodexWorkspaceBindingInspection): never {
  if (inspection.status === 'unbound') {
    throw new CodexSetupError('codex-workspace-unbound', 'No Codex workspace is bound.');
  }
  if (inspection.status === 'invalid') {
    throw new CodexSetupError(inspection.code, inspection.message);
  }
  if (inspection.preview.status === 'invalid-workspace') {
    throw new CodexSetupError(inspection.preview.code, inspection.preview.message);
  }
  if (inspection.preview.manifest.status === 'unmanaged') {
    throw new CodexSetupError(
      'manifest-missing',
      'The bound workspace has no agent.yaml manifest.',
    );
  }
  if (inspection.preview.manifest.status === 'invalid') {
    throw new CodexSetupError('manifest-invalid', 'The bound workspace manifest is invalid.');
  }
  throw new CodexSetupError('codex-setup-unavailable', 'Codex setup is unavailable.');
}

export async function codexBindingSnapshot(
  pluginData: string,
  inspectBinding = inspectCodexWorkspaceBinding,
): Promise<CodexSetupSnapshot> {
  const inspection = await inspectBinding(pluginData);
  if (
    inspection.status !== 'bound' ||
    inspection.preview.status !== 'ready' ||
    inspection.preview.manifest.status !== 'loaded'
  ) {
    unavailable(inspection);
  }
  const loaded = inspection.preview.manifest;
  return {
    agentId: loaded.manifest.agent.id,
    bindingPath: inspection.path,
    credentialScope: inspection.binding.credentialScope,
    workspaceDir: inspection.preview.workspaceDir,
    manifestPath: loaded.path,
    manifestDigest: loaded.digest,
    manifest: loaded,
  };
}

export function sameBindingSnapshot(left: CodexSetupSnapshot, right: CodexSetupSnapshot): boolean {
  return (
    left.agentId === right.agentId &&
    left.bindingPath === right.bindingPath &&
    left.credentialScope === right.credentialScope &&
    left.workspaceDir === right.workspaceDir &&
    left.manifestPath === right.manifestPath &&
    left.manifestDigest === right.manifestDigest
  );
}

/** Resolve through this profile's enrollment, preserving shared environment precedence. */
export async function resolveCodexSelectedEnvironment(
  pluginData: string,
  selected: CodexSetupSnapshot,
  names: ReadonlySet<string>,
  dependencies: CodexSetupDependencies,
  signal?: AbortSignal,
) {
  const manifest = selected.manifest.manifest;
  const environment = manifest.environment;
  const credential = await codexOpCredential(pluginData, dependencies.op);
  return resolveWorkspaceEnvironment(
    {
      ...manifest,
      environment: {
        ...environment,
        required: environment?.required?.filter((name) => names.has(name)),
        set: Object.fromEntries(
          Object.entries(environment?.set ?? {}).filter(([name]) => names.has(name)),
        ),
      },
    },
    selected.workspaceDir,
    {
      hostEnvironment: dependencies.baseEnvironment ?? process.env,
      ...(credential && {
        opEnvironmentService: {
          load: () => credential.loadBindingEnvironment(selected.manifestDigest, names, signal),
        },
      }),
    },
  );
}

async function runtime(
  pluginData: string,
  signal: AbortSignal | undefined,
  dependencies: CodexSetupDependencies,
) {
  const inspectBinding = dependencies.inspectBinding ?? inspectCodexWorkspaceBinding;
  const selected = await codexBindingSnapshot(pluginData, inspectBinding);
  const baseEnvironment = dependencies.baseEnvironment ?? process.env;
  const run = createSetupCommandRunner({
    baseEnvironment,
    inheritOpenClawEnvironment: false,
    runCommandWithTimeout: dependencies.runCommandWithTimeout ?? runCodexSetupProcess,
    writeDebug: dependencies.writeDebug ?? ((value) => process.stderr.write(value)),
    ...(dependencies.temporaryDirectory === undefined
      ? {}
      : { temporaryDirectory: dependencies.temporaryDirectory }),
  });
  const runStep = (
    command: AgentSetupCommand,
    target: { workspaceDir: string },
    commandSignal?: AbortSignal,
  ) =>
    run(
      command,
      {
        workspaceDir: target.workspaceDir,
        executableDirectories: (baseEnvironment.PATH ?? '').split(delimiter),
      },
      commandSignal,
    );
  const lifecycle = new SetupLifecycleService({ run: runStep, runPreAgent: runStep });
  const context = {
    manifest: selected.manifest.manifest,
    workspaceDir: selected.workspaceDir,
    runtime: 'codex' as const,
    ...(signal === undefined ? {} : { signal }),
    async assertCurrent() {
      const current = await codexBindingSnapshot(pluginData, inspectBinding).catch(
        (error: unknown) => {
          if (!(error instanceof CodexSetupError)) throw error;
          throw new AgentSystemLifecycleError('setup', error.code, error.message, { cause: error });
        },
      );
      if (!sameBindingSnapshot(selected, current)) {
        throw new AgentSystemLifecycleError(
          'setup',
          'codex-setup-stale',
          'The Codex workspace binding or manifest changed during setup.',
        );
      }
    },
  };
  const storage = storageLifecycles(
    codexStorageLocation(pluginData, selected.manifest.manifest),
    undefined,
    await canonicalCodexHome(dependencies.codexHome),
  );
  const environmentExport = createEnvironmentExportLifecycle({
    target: () => ({
      root: pluginData,
      owner: [
        'codex',
        selected.bindingPath,
        selected.workspaceDir,
        selected.agentId,
        selected.credentialScope ?? '',
      ],
    }),
    async resolve(input) {
      const environment = input.manifest.environment!;
      const names = new Set([...environment.export!.variables, ...(environment.required ?? [])]);
      return resolveCodexSelectedEnvironment(
        pluginData,
        selected,
        names,
        dependencies,
        input.signal,
      );
    },
  });
  return { context, environmentExport, lifecycle, selected, storage };
}

async function opFindings(pluginData: string, dependencies: CodexSetupDependencies) {
  const credential = await codexOpCredential(pluginData, dependencies.op);
  return credential ? [await credential.inspect()] : [];
}

export async function withCodexSetupSignal<T>(run: (signal: AbortSignal) => Promise<T>) {
  const controller = new AbortController();
  const interrupt = () => controller.abort('SIGINT');
  const terminate = () => controller.abort('SIGTERM');
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', terminate);
  try {
    return await run(controller.signal);
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
}

function blockedScheduleInspection(
  code: string,
): Pick<
  CodexAutomationPlan,
  'status' | 'actions' | 'findings' | 'sidebarPlacement' | 'conversations'
> {
  return { status: 'blocked', actions: [], findings: [{ id: 'schedules', code }] };
}

/** inspect standalone setup and desired/saved automation state without applying repairs. */
export async function inspectCodexSetup(
  pluginData: string,
  signal?: AbortSignal,
  dependencies: CodexSetupDependencies = {},
  source: 'codex' | 'operator-cli' = 'codex',
) {
  const { context, environmentExport, lifecycle, selected, storage } = await runtime(
    pluginData,
    signal,
    dependencies,
  );
  const notificationDiagnostics = githubNotificationRuntimeDiagnostics(
    context.manifest.github?.notifications,
    'codex',
  );
  const databaseFindings = (
    await Promise.all(storage.map((database) => database.inspect(context)))
  ).flat();
  // Workflow-record findings can leave other consumers usable. Block dependent checks only
  // when the database itself cannot be used or its installation source is missing.
  const storageBlocker =
    databaseFindings.find(
      ({ status, code, component }) =>
        status === 'blocked' &&
        (code.startsWith(`${component}-`) || code === 'automation-storage-source-missing'),
    ) ?? databaseFindings.find(pendingStorageMigration);
  const intake = storageBlocker
    ? {
        version: 1,
        status: 'blocked',
        code: storageBlocker.code,
        remediation: storageBlocker.remediation,
        baselineAt: null,
        checkpoint: null,
        blocker: null,
        records: [],
        storage: undefined,
      }
    : await inspectCodexIntake(pluginData, dependencies);
  const environment = dependencies.baseEnvironment ?? process.env;
  // Storage health is reported separately; unrecorded launchers still use discovery.
  const saved = await codexLauncherStore(pluginData, context.manifest)
    .then((store) => store.readCodexLauncher())
    .catch(() => undefined);
  const launcher = await inspectCodexLauncher({ saved, environment, signal });
  const lookup = await codexLauncherLookup(launcher, environment.PATH, source === 'operator-cli');
  const scheduleBlocker =
    storageBlocker ??
    databaseFindings.find(
      ({ code }) =>
        code === 'automation-ownership-invalid' || code === 'automation-thread-ownership-invalid',
    );
  return {
    status: 'inspected' as const,
    agentId: selected.agentId,
    workspaceDir: selected.workspaceDir,
    manifestDigest: selected.manifestDigest,
    intake,
    findings: [
      launcher,
      ...lookup,
      ...(await codexShimFinding(
        pluginData,
        context.manifest,
        launcher,
        context.workspaceDir,
        environment,
        signal,
      )),
      ...(!storageBlocker && (context.manifest.github || context.manifest.google)
        ? await (
            await codexCommandTools(pluginData, selected, dependencies, signal)
          ).lifecycle.inspect(context, false, { skipSetup: true })
        : []),
      ...(await opFindings(pluginData, dependencies)),
      ...(storageBlocker
        ? [
            {
              component: 'issue-pickup',
              status: 'blocked' as const,
              code: storageBlocker.code,
              message: 'Issue pickup readiness requires usable Agent System storage.',
            },
          ]
        : await inspectCodexPickup(pluginData, dependencies)),
      ...(intake.storage && intake.storage.level !== 'normal'
        ? [
            {
              component: 'github-notifications',
              status: 'warning' as const,
              code: 'dispatch-storage-' + intake.storage.level,
              message: intake.storage.message,
            },
          ]
        : []),
      ...(await lifecycle.inspect(context)),
      ...(await environmentExport.inspect(context)).map<AgentSystemLifecycleFinding>((finding) => ({
        ...finding,
        component: environmentExport.id,
      })),
      ...databaseFindings,
      ...(storageBlocker
        ? []
        : (await instanceIdentity(codexInstanceStore(pluginData)).inspect!(context)).map(
            (finding) => ({ ...finding, component: 'instance-identity' }),
          )),
      ...notificationDiagnostics.map<AgentSystemLifecycleFinding>((diagnostic) => ({
        component: 'github-notifications',
        ...diagnostic,
      })),
    ],
    automations: scheduleBlocker
      ? blockedScheduleInspection(scheduleBlocker.code)
      : await inspectCodexAutomations(pluginData, dependencies.automationInputs, dependencies, {
          doctor: true,
        }).catch((error: unknown) => {
          if (!(error instanceof AgentSystemLifecycleError)) throw error;
          return blockedScheduleInspection(error.code);
        }),
  };
}

/** reconcile standalone setup and report automation work requiring native app sync. */
export async function installCodexSetup(
  pluginData: string,
  signal?: AbortSignal,
  dependencies: CodexSetupDependencies = {},
  options: InstallSetupOptions & {
    confirm?(snapshot: Pick<CodexSetupSnapshot, 'manifest' | 'workspaceDir'>): Promise<boolean>;
  } = {},
) {
  const { context, environmentExport, lifecycle, selected, storage } = await runtime(
    pluginData,
    signal,
    dependencies,
  );
  if (options.confirm && !(await options.confirm(selected)))
    throw new CodexSetupError('setup-declined', 'installation cancelled before making changes.');
  const notificationDiagnostics = githubNotificationRuntimeDiagnostics(
    context.manifest.github?.notifications,
    'codex',
  );
  const blockedCredentials = (await opFindings(pluginData, dependencies)).filter(
    (finding) => finding.status === 'blocked',
  );
  await context.assertCurrent();
  parseStorageConfig((await readCodexConfiguration(pluginData))?.storage);
  const { skipSetupHost, skipSetupAgent } = selectedSetupPhases(options);
  const result: AgentSystemLifecycleReconcileResult = { outcomes: [], warnings: [] };
  try {
    for (const database of storage) {
      await context.assertCurrent();
      result.outcomes.push(...(await database.reconcile(context)).outcomes);
    }
    result.warnings.push(...setupSkipWarnings(options, context.manifest));
    if (!skipSetupHost || !skipSetupAgent) {
      await context.assertCurrent();
      const setup = await lifecycle.reconcile(
        context,
        skipSetupHost ? 'agent' : skipSetupAgent ? 'host' : undefined,
      );
      result.outcomes.push(...setup.outcomes);
      result.warnings.push(...setup.warnings);
    }
    const instance = await instanceIdentity(codexInstanceStore(pluginData)).reconcile!(context);
    result.outcomes.push(
      ...instance.outcomes.map((outcome) => ({ ...outcome, component: 'instance-identity' })),
    );
    await context.assertCurrent();
    if (context.manifest.github || context.manifest.google) {
      const tools = await codexCommandTools(pluginData, selected, dependencies, signal);
      const changes = await tools.lifecycle.reconcile(context, { skipSetup: true });
      result.outcomes.push(...changes.outcomes);
      result.warnings.push(...changes.warnings);
    }
    await context.assertCurrent();
    const shims = await reconcileCodexShims(
      pluginData,
      context.manifest,
      {
        saved: await (await codexLauncherStore(pluginData, context.manifest)).readCodexLauncher(),
        environment: dependencies.baseEnvironment ?? process.env,
        signal,
      },
      context.workspaceDir,
    );
    result.outcomes.push(...shims.outcomes);
    result.warnings.push(...shims.warnings);
    const exportSettings = context.manifest.environment?.export;
    const bindingBlocked = blockedCredentials.some(({ code }) =>
      code.startsWith('codex-op-binding-'),
    );
    if (exportSettings && (!exportSettings.variables.length || !bindingBlocked)) {
      try {
        const exported = await environmentExport.reconcile(context);
        result.outcomes.push(
          ...exported.outcomes.map((outcome) => ({ ...outcome, component: environmentExport.id })),
        );
      } catch (error) {
        if (!(error instanceof AgentSystemLifecycleError)) throw error;
        const finding = {
          code: error.code,
          component: error.component,
          message: error.rawMessage,
          status: 'blocked' as const,
        };
        throw new CodexSetupError(error.code, error.rawMessage, {
          ...result,
          findings: [...blockedCredentials, finding],
        });
      }
    }
  } catch (error) {
    if (
      signal?.aborted ||
      codexHostAccess(error) ||
      (!result.outcomes.length && !result.warnings.length)
    )
      throw error;
    if (error instanceof CodexSetupError) {
      if (error.partialInstall) throw error;
      throw new CodexSetupError(error.code, error.message, { ...result, findings: [] });
    }
    const failure =
      error instanceof AgentSystemLifecycleError
        ? error
        : new AgentSystemLifecycleError(
            'install',
            'install-failed',
            error instanceof Error ? error.message : 'Installation failed.',
            { cause: error },
          );
    throw failure.withInstallProgress(result, [{ component: 'lifecycle' }]);
  }
  // local setup does not receive enrolled credentials; do not hand off to automation sync when blocked.
  const [blocker] = blockedCredentials;
  if (blocker) {
    throw new CodexSetupError(blocker.code, blocker.message, {
      ...result,
      findings: blockedCredentials,
    });
  }
  // Setup may replace this runtime. Automation inspection and sync must load the installed code.
  return {
    status: 'requires-native-app-sync' as const,
    agentId: selected.agentId,
    workspaceDir: selected.workspaceDir,
    manifestDigest: selected.manifestDigest,
    ...result,
    warnings: [
      ...result.warnings,
      ...notificationDiagnostics.map(({ code, message }) => ({
        component: 'github-notifications',
        code,
        message,
      })),
    ],
    automations: { status: 'requires-fresh-inspection' as const },
  };
}
