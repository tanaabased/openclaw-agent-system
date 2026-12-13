import { parseStorageConfig } from '../manifest/storage-schema.ts';
import { retainOpenClawTurnInput } from '../agent/openclaw-turn-binding.ts';
import OpenClawAssignmentClaims from '../agent/tasks/dispatch/openclaw-assignment-claims.ts';
import GitHubAssignmentClaimClient from '../channels/github/provider/assignment-claim-client.ts';
import { commandTerminationGraceMs } from '../api/cli-budget.ts';
import createGitHubStatusChannel from '../channels/github/channel.ts';
import createGitHubChannelLifecycle from '../agent/lifecycle/github-channel-lifecycle.ts';
import notificationAutomationReadiness, {
  type NotificationScheduler,
} from '../agent/automations/automation-readiness.ts';
import OpenClawNotifications from '../agent/openclaw-notifications.ts';
import OpenClawNotificationReset from '../agent/openclaw-notification-reset.ts';
import { openclawIntakeAutomationId } from '../agent/automations/openclaw-intake-policy.ts';
import { readFile, realpath } from 'node:fs/promises';
import preserveHostedGitPrecedence from './openclaw-hosted-git.ts';

import OpenClawIntake from '../agent/openclaw-intake.ts';
import resolveOpenClawCommandWorktree from '../agent/tasks/context/openclaw-command-worktree.ts';
import isPathContained from '../utils/is-path-contained.ts';
import createIntakeTool from '../tools/intake/tool.ts';
import { storageLifecycles } from '../agent/storage/storage-lifecycle.ts';
import {
  initializeOpenClawStorage,
  openClawInstallationBackend,
  openClawStorageLifecycle,
  readOpenClawStorageConfig,
} from '../agent/storage/openclaw-storage.ts';
import type { AgentManifest } from '../manifest/types.ts';
import { issuePickupAutomationId } from '../agent/automations/issue-pickup-jobs.ts';
import createDispatchTool from '../tools/dispatch/tool.ts';
import { bindInstanceStore, bindPickupStore } from '../agent/storage/pickup-backend.ts';
import instanceIdentity from '../agent/identity/instance-identity.ts';
import executeOpenClawDeliveryGit from './openclaw-delivery-git.ts';
import GitHubWorkEventClient from '../channels/github/provider/work-event-client.ts';
import IssueDeliveryProvider from '../channels/github/publication/issue-delivery.ts';
import GitHubWorkEventApiClient from '../channels/github/provider/work-event-api-client.ts';
import GitHubWorkItemClient from '../channels/github/provider/work-item-client.ts';
import { join, resolve } from 'node:path';

import { listAgentIds } from 'openclaw/plugin-sdk/agent-scope-runtime';
import type { OpenClawConfig } from 'openclaw/plugin-sdk/config-contracts';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/plugin-entry';
import { parseAgentSessionKey } from 'openclaw/plugin-sdk/routing';
import { runPluginCommandWithTimeout } from 'openclaw/plugin-sdk/run-command';

import { withPrivateStateLock } from './private-state-lock-context.ts';
import createGoogleCapability from '../tools/google/capability.ts';
import createGitCapability from '../tools/git/capability.ts';
import createGitHubCapability from '../tools/github/capability.ts';
import resolveCodexCommandAgentId from '../agent/identity/resolve-codex-command-id.ts';
import registerAgentCommandSecurity from '../agent/command-security.ts';
import AutomationService from '../agent/automations/automation-service.ts';
import automationGatewayDiagnostic from '../agent/automations/automation-gateway-diagnostic.ts';
import gatewayErrorDiagnostic from '../utils/gateway-error-diagnostic.ts';
import { nativeObject } from '../utils/native-object.ts';
import {
  listNativeAutomations,
  observedAutomation,
  requestAutomationGateway,
  type AutomationGateway,
} from '../agent/automations/automation-gateway.ts';
import { AutomationError } from '../agent/automations/automation-errors.ts';
import BoundCommandService from '../agent/bound-command-service.ts';
import { opDigest } from '../environment/op-cache.ts';
import AgentCommandAuthority from '../agent/command-authority.ts';
import AgentDoctorService from '../agent/lifecycle/doctor-service.ts';
import AgentEnvironmentService, { resolveWorkspaceEnvironment } from '../environment/service.ts';
import createEnvironmentExportLifecycle from '../environment/export-lifecycle.ts';
import AgentInstallService from '../agent/lifecycle/install-service.ts';
import createSessionDispatchCredential from '../credentials/session-dispatch-runtime.ts';
import createSessionDispatchLifecycle from '../agent/lifecycle/session-dispatch-lifecycle.ts';
import createCollaborationLifecycleContribution from '../agent/lifecycle/collaboration-lifecycle.ts';
import AgentLifecycleApproval from '../agent/lifecycle/lifecycle-approval.ts';
import createInstallTool from '../tools/install/tool.ts';
import createDoctorTool from '../tools/doctor/tool.ts';
import createModelRoutingTool from '../tools/model-routing/tool.ts';
import { registerLifecycleApprovalHook } from './lifecycle-approval-hook.ts';
import AutomationLifecycleAuthority, {
  verifyAutomationLifecycleRun,
} from '../agent/automations/automation-lifecycle-authority.ts';
import registerAutomationLifecycleHooks from './automation-lifecycle-hook.ts';
import registerAutomationPromptHooks from './automation-prompt-hook.ts';
import { resolveAutomationPrompt } from '../agent/automations/automation-prompt.ts';
import registerAutomationReportHooks from './automation-report-hook.ts';
import { reconcileAutomationReport } from '../agent/automations/automation-report-delivery.ts';
import automationLifecycleCommand from '../cli/automation-lifecycle.ts';
import SetupCommandService from '../agent/lifecycle/setup-command-service.ts';
import SetupLifecycleService from '../agent/lifecycle/setup-lifecycle.ts';
import createAgentLifecycleContribution from '../agent/identity/lifecycle.ts';
import waitForGatewayAgent from '../agent/identity/wait-for-gateway-agent.ts';
import createModelLifecycleContribution from '../agent/models/model-lifecycle.ts';
import createCodexPluginLifecycleContribution from '../agent/lifecycle/codex-plugin-lifecycle.ts';
import codexPluginRequirement from './codex-plugin-metadata.ts';
import ensurePrivateStateDirectories from './ensure-private-state-directories.ts';
import acquirePrivateStateFileLock from './private-state-file-lock.ts';
import parseModelCatalogRows from '../agent/models/model-catalog.ts';
import createMemoryLifecycleContribution from '../agent/lifecycle/memory-lifecycle.ts';
import {
  createMemorySecretProviderConfiguration,
  memorySecretProviderAlias,
} from '../agent/lifecycle/memory-secret-provider-configuration.ts';
import inspectMemoryIndex, {
  inspectMemoryEmbedding,
  type MemoryStatusDependencies,
} from '../agent/lifecycle/inspect-memory-status.ts';
import AgentManifestService, { type ManifestLoadTrigger } from '../manifest/service.ts';
import AgentPathService from '../paths/service.ts';
import CodexPathConfigService from '../paths/codex-config-service.ts';
import createCredentialStores from '../credentials/registry.ts';
import { resolveFileCredentialStoreRoot } from '../credentials/file-store.ts';
import AgentSystemLifecycleRegistry from './lifecycle-registry.ts';
import { createAgentSystemLifecycleLogger, createAgentSystemLogger } from './logger.ts';
import OpCredentialInput from '../credentials/op-input.ts';
import OpCredentialManager from '../credentials/op-manager.ts';
import OpCredentialService from '../credentials/op-service.ts';
import OpEnvironmentService from '../environment/op-service.ts';
import processOpCache from '../environment/op-process-cache.ts';
import createPathLifecycleContribution from '../paths/lifecycle.ts';
import PathProjectionStore from '../paths/projection-store.ts';
import registerAgentSystemCli from '../cli/register.ts';
import agentSystemCliMetadata from '../cli/metadata.ts';
import registerAgentCommandAuthority from './register-agent-command-authority.ts';
import registerAgentSystemHooks from './register-hooks.ts';
import { declaredTool } from '../tools/declared/tool.ts';
import AgentSystemToolRegistry from '../api/registry.ts';
import AgentSystemToolRuntime from '../api/runtime.ts';
import runStreamingProcess from '../agent/codex-process-runner.ts';
import createToolCliRunner from '../api/cli-runner.ts';
import createToolAccessLifecycleContribution from '../api/access-lifecycle.ts';
import createAgentToolAccessGrants from '../api/tool-access-grants.ts';
import WorkspaceGitignoreService from '../paths/workspace-gitignore-service.ts';
import WorkspaceBackupService from '../agent/backup/backup-service.ts';
import readLifecycleConfig from './read-lifecycle-config.ts';
import resolvePackageDirectory from './package-directory.ts';
import registerOpCache from './register-op-cache.ts';
import { requestOpCacheGateway } from '../cli/credentials-cache.ts';

/** Assemble and register the complete Agent System runtime. */
export default function registerAgentSystem(api: OpenClawPluginApi, runtimeUrl: string): void {
  const packageDir = resolvePackageDirectory(api, runtimeUrl);
  const logger = createAgentSystemLogger(api.logger, api.id);
  const lifecycleLogger = createAgentSystemLifecycleLogger(api.logger, api.id, {
    getChildLogger(bindings) {
      return api.runtime.logging.getChildLogger(bindings);
    },
  });
  const privateStateRoot = resolveFileCredentialStoreRoot(process.env);
  const readRuntimeConfig = () => api.runtime.config.current() as OpenClawConfig;
  const sqliteInstallation = {
    agentRoot: join(api.runtime.state.resolveStateDir(), 'agent-system-storage'),
    installationRoot: join(
      privateStateRoot ?? api.runtime.state.resolveStateDir(),
      'agent-system-instance',
    ),
    schemaRoot: join(packageDir, 'agent', 'storage'),
    readInstallationBackend: async () => openClawInstallationBackend(readRuntimeConfig()),
    async readAgentBackend(agentId: string) {
      const loaded = await manifestServiceRef.current?.loadForAgentId(agentId);
      return loaded?.status === 'loaded' ? loaded.manifest.storage?.backend : undefined;
    },
  };
  parseStorageConfig(api.pluginConfig?.storage);
  const storage = { sqliteInstallation };
  const readConfig = readLifecycleConfig;
  const storageSettings: Parameters<typeof openClawStorageLifecycle>[0] = {
    readConfig: readOpenClawStorageConfig,
    readRuntimeConfig,
    mutateConfigFile: (params) => api.runtime.config.mutateConfigFile(params),
  };
  const sessionDispatch = createSessionDispatchCredential({
    logger: lifecycleLogger,
    stateDir: api.runtime.state.resolveStateDir(),
    readConfig: readRuntimeConfig,
  });
  const cliEntry = process.argv[1] ? resolve(process.argv[1]) : undefined;
  const openClawCommand = cliEntry ? [process.execPath, cliEntry] : ['openclaw'];
  const memoryStatusDependencies = (
    agentId: string,
    workspaceDir: string,
    deep: boolean,
  ): MemoryStatusDependencies => ({
    readCli: () =>
      runPluginCommandWithTimeout({
        argv: [
          ...openClawCommand,
          'memory',
          'status',
          '--agent',
          agentId,
          ...(deep ? ['--deep'] : []),
          '--json',
        ],
        cwd: workspaceDir,
        timeoutMs: deep ? 120_000 : 30_000,
      }),
    async request(method, params) {
      const { callGatewayFromCli } = await import('openclaw/plugin-sdk/gateway-runtime');
      return callGatewayFromCli(method, { timeout: String(deep ? 120_000 : 30_000) }, params, {
        progress: false,
        scopes: ['operator.read'],
        sharedStateMode: 'read-only',
      });
    },
  });
  const toolLauncherDirectory = process.env.AGENT_SYSTEM_TOOL_LAUNCHER_DIR?.trim();
  const excludedToolExecutableDirectories = [
    join(packageDir, 'bin'),
    ...(toolLauncherDirectory ? [toolLauncherDirectory] : []),
  ];
  const currentUid = process.getuid?.();
  const credentialStores = createCredentialStores({
    currentUid,
    environment: process.env,
    platform: process.platform,
  });
  const opCredentialService = new OpCredentialService({
    hostEnvironment: process.env,
    stores: credentialStores,
  });
  const opCredentialInput = new OpCredentialInput({
    hostEnvironment: process.env,
    input: process.stdin,
    output: process.stderr,
  });
  const cacheId = opDigest([packageDir, api.runtime.state.resolveStateDir(), privateStateRoot]);
  const opCache = processOpCache({
    packageDir,
    stateDir: api.runtime.state.resolveStateDir(),
    credentialRoot: privateStateRoot,
  });
  const opEnvironmentService = new OpEnvironmentService({
    cache: opCache,
    credentialService: opCredentialService,
    integrationVersion: api.version ?? 'dev',
    readCachePolicy() {
      const config = readRuntimeConfig();
      const pluginConfig = config.plugins?.entries?.['agent-system']?.config;
      opCache.configureContext([cacheId, config.agents, pluginConfig]);
      return pluginConfig?.opCache;
    },
  });
  registerOpCache(api, opEnvironmentService);
  const credentialManager = new OpCredentialManager({
    credentialService: opCredentialService,
    environmentService: opEnvironmentService,
    async invalidate(agentId) {
      opEnvironmentService.flush(agentId);
      try {
        await requestOpCacheGateway('flush', agentId);
        return 'confirmed';
      } catch {
        return 'pending';
      }
    },
  });
  const gitignoreService = new WorkspaceGitignoreService();
  const pathService = new AgentPathService({
    shimRoot: api.runtime.state.resolveStateDir(),
    basePath: process.env.PATH ?? '',
    codexConfigService: new CodexPathConfigService({ gitignoreService }),
    mutateConfigFile(params) {
      return api.runtime.config.mutateConfigFile(params);
    },
    packageDir,
    projectionStore: new PathProjectionStore(sqliteInstallation),
    readConfig,
  });

  // Agent inspection and reconciliation run only after synchronous plugin registration completes.
  const environmentServiceRef: { current?: AgentEnvironmentService } = {};
  const manifestServiceRef: { current?: AgentManifestService } = {};
  const lifecycleEnvironmentService = {
    invalidateCredentials(agentId: string) {
      opEnvironmentService.flush(agentId);
    },
    loadForAgentId(agentId: string, trigger?: ManifestLoadTrigger) {
      const service = environmentServiceRef.current;
      if (!service) throw new Error('Agent System environment service is unavailable.');
      return service.loadForAgentId(agentId, trigger);
    },
    loadForWorkspace(
      workspaceDir: string,
      expectedAgentId?: string,
      trigger?: ManifestLoadTrigger,
    ) {
      const service = environmentServiceRef.current;
      if (!service) throw new Error('Agent System environment service is unavailable.');
      return service.loadForWorkspace(workspaceDir, expectedAgentId, trigger);
    },
  };
  const lifecycleManifestService = {
    loadForAgentId(agentId: string, trigger?: ManifestLoadTrigger) {
      const service = manifestServiceRef.current;
      if (!service) throw new Error('Agent System manifest service is unavailable.');
      return service.loadForAgentId(agentId, trigger);
    },
  };
  const runCli = createToolCliRunner((argv, options) =>
    options.inheritStdio || options.stdinStream || options.writeOutput
      ? runStreamingProcess(argv, options)
      : api.runtime.system.runCommandWithTimeout(argv, options),
  );
  const capabilityDependencies = {
    runCli,
    baseEnvironment: process.env,
    ...(currentUid === undefined ? {} : { currentUid }),
    excludedExecutableDirectories: excludedToolExecutableDirectories,
    ...(process.env.HOME ? { homeDirectory: process.env.HOME } : {}),
  };
  const gitCapability = createGitCapability({
    ...storage,
    ...capabilityDependencies,
    environmentService: lifecycleEnvironmentService,
    gitignoreService,
    manifestService: lifecycleManifestService,
    packageDir,
  });
  const githubCapability = createGitHubCapability({
    ...capabilityDependencies,
    environmentService: lifecycleEnvironmentService,
    mutateConfigFile(params) {
      return api.runtime.config.mutateConfigFile(params);
    },
    openClawStateDir: api.runtime.state.resolveStateDir(),
    privateStateRoot,
    readConfig,
  });
  const googleCapability = createGoogleCapability({
    ...capabilityDependencies,
    ...storage,
    environmentService: lifecycleEnvironmentService,
    privateStateRoot,
  });
  let readScheduler: (() => NotificationScheduler | undefined) | undefined;
  const instanceStore = bindInstanceStore(sqliteInstallation);
  const taskContext = {
    ...storage,
    root: join(privateStateRoot ?? api.runtime.state.resolveStateDir(), 'agent-system-intake-v2'),
    resetRoot: join(
      privateStateRoot ?? api.runtime.state.resolveStateDir(),
      'agent-system-dispatch-v2',
    ),
    namespace: api.runtime.state.resolveStateDir(),
    manifestService: lifecycleManifestService,
  };
  const intakeV2: OpenClawIntake = new OpenClawIntake({
    ...taskContext,
    // tool registrations need not share the service-start closure; use enrolled read authority.
    readiness: (manifest, workspace, automationId, expectedNativeId, signal) =>
      sessionDispatch.use({ signal: signal ?? AbortSignal.timeout(25000) }, (request) =>
        notificationAutomationReadiness(
          automationService,
          manifest,
          workspace,
          undefined,
          async (method, params) => {
            try {
              const result = await request(method, params);
              if (!nativeObject(result))
                throw new AutomationError('automation-native-response-invalid');
              return result;
            } catch (error) {
              throw new AutomationError(
                'automation-observation-unavailable',
                automationGatewayDiagnostic(method, error),
              );
            }
          },
          automationId,
          expectedNativeId,
        ),
      ),
    readinessFailure: (error) =>
      logger.warn(
        'github-intake: automation-observation-unavailable ' +
          JSON.stringify(
            error instanceof AutomationError && error.diagnostic
              ? error.diagnostic
              : gatewayErrorDiagnostic(error),
          ),
      ),
    async connect(input, signal) {
      const connected = await githubCapability.accountClient.connect(input, 'service', signal);
      return new GitHubWorkEventClient(connected);
    },
  });
  const automationDependencies = {
    ...storage,
    pickup: {
      prepare: (manifest: AgentManifest, workspace: string) =>
        intakeV2.preparePickup(manifest, workspace),
      activate: async (
        manifest: AgentManifest,
        id: string,
        nativeId: string,
        previousNativeId?: string,
      ) => {
        const store = await bindPickupStore(
          sqliteInstallation,
          manifest.agent.id,
          manifest.storage?.backend,
        );
        await store.activate(id, nativeId, previousNativeId);
      },
    },
    profile: api.runtime.state.resolveStateDir(),
    command: openClawCommand,
    environment: Object.fromEntries(
      ['OPENCLAW_PROFILE', 'OPENCLAW_STATE_DIR', 'OPENCLAW_CONFIG_PATH'].flatMap((name) =>
        process.env[name] ? [[name, process.env[name]!]] : [],
      ),
    ),
    manifestService: lifecycleManifestService,
  };
  const automationService = new AutomationService({
    ...automationDependencies,
    async readSchedules() {
      const scheduler = readScheduler?.();
      if (scheduler?.isEnabled) {
        const enabled = await scheduler.isEnabled();
        const jobs = (await scheduler.list({ includeDisabled: true })).map(observedAutomation);
        return { enabled, jobs };
      }

      // run-scoped tool registrations may not share the gateway service closure.
      return sessionDispatch.use({}, async (request) => {
        const read: AutomationGateway = async (method, params) => {
          if (method !== 'cron.status' && method !== 'cron.list')
            throw new AutomationError('automation-inspection-incomplete');
          const result = await request(method, params);
          if (!nativeObject(result))
            throw new AutomationError('automation-native-response-invalid');
          return result;
        };
        const before = await read('cron.status', {});
        const jobs = await listNativeAutomations(read);
        const after = await read('cron.status', {});
        if (
          typeof before.enabled !== 'boolean' ||
          before.enabled !== after.enabled ||
          before.jobs !== jobs.length ||
          after.jobs !== jobs.length
        )
          throw new AutomationError('automation-inspection-incomplete');
        return { enabled: before.enabled, jobs };
      });
    },
  });
  registerAutomationReportHooks(api, automationService, async (store, executionId) => {
    try {
      await reconcileAutomationReport({
        store,
        executionId,
        credential: sessionDispatch,
        assertCurrent: (record) => automationService.assertReportCurrent(record),
        selectSettings: (record, request) =>
          automationService.selectReportSettings(record, request),
      });
    } catch {
      logger.warn('automation-report: recovery-unavailable');
    }
  });
  const dispatchRoot = join(
    privateStateRoot ?? api.runtime.state.resolveStateDir(),
    'agent-system-dispatch-v2',
  );
  const automationLifecycle = new AutomationLifecycleAuthority(logger);
  const dispatchV2 = createDispatchTool({
    api,
    automationLifecycle,
    claimStore: instanceStore,
    claims: new OpenClawAssignmentClaims(instanceStore, (connection) => {
      if (!(connection instanceof GitHubWorkEventClient))
        throw new Error('claim-provider-binding-required');
      return new GitHubAssignmentClaimClient(connection);
    }),
    config: readRuntimeConfig,
    root: dispatchRoot,
    intake: intakeV2,
    taskContext,
    credential: sessionDispatch,
    automations: automationService,
    manifestService: lifecycleManifestService,
    worktrees: gitCapability.trustedWorktreeService,
    async assessmentGit({ manifest, workspace, caller, cwd, argv, signal }) {
      const result = await toolRuntime.executeCli(
        gitCapability.definition,
        { argv, cwd },
        {
          source: 'tool',
          toolContext: {
            agentId: manifest.agent.id,
            workspaceDir: workspace,
            sessionKey: caller.sessionKey,
            sessionId: caller.sessionId,
          },
        },
        signal,
      );
      if (result.output.exitCode !== 0 || result.output.truncated)
        throw new Error('assessment-git-operation-failed');
      return result.output.stdout;
    },
    async feedbackConnect(input, signal, connection) {
      if (connection instanceof GitHubWorkEventClient) return connection;
      const connected = await githubCapability.accountClient.connect(input, 'service', signal);
      return new GitHubWorkEventClient(connected);
    },
    async retirementDelivery(input, signal, connection) {
      const account =
        connection instanceof GitHubWorkEventClient
          ? connection.account
          : await githubCapability.accountClient.connect(input, 'service', signal);
      return new IssueDeliveryProvider(account);
    },
    async delivery({ manifest, workspaceDir, worktree, caller, signal, connection }) {
      const account =
        connection instanceof GitHubWorkEventClient
          ? connection.account
          : await githubCapability.accountClient.connect(
              { manifest, workspaceDir },
              'service',
              signal,
            );
      const selection = await intakeV2.select(manifest, workspaceDir);
      await selection.store.identities.resolve(
        manifest.github?.notifications,
        new GitHubWorkEventClient(account),
        'delivery',
      );
      return {
        account,
        async git(argv) {
          return executeOpenClawDeliveryGit({
            runtime: toolRuntime,
            definition: gitCapability.definition,
            agentId: manifest.agent.id,
            worktree,
            caller,
            signal,
            argv,
          });
        },
      };
    },
    async connect(input, signal) {
      const connected = await githubCapability.accountClient.connect(input, 'service', signal);
      return new GitHubWorkEventClient(connected);
    },
  });
  const toolRegistry = new AgentSystemToolRegistry([
    declaredTool,
    dispatchV2.tool,
    createIntakeTool(
      intakeV2,
      {
        ...lifecycleManifestService,
        loadForCommandDirectory(...args) {
          if (!manifestServiceRef.current)
            throw new Error('Agent System manifest service is unavailable.');
          return manifestServiceRef.current.loadForCommandDirectory(...args);
        },
      },
      async (context) => {
        const admitted = automationLifecycle.resolve(context);
        if (!admitted) throw new AutomationError('automation-run-context-missing');
        const assertCurrent = async () => {
          admitted.assertCurrent();
          const loaded = await lifecycleManifestService.loadForAgentId(
            admitted.run.agentId,
            'service',
          );
          if (
            loaded.status !== 'loaded' ||
            (await realpath(loaded.scope.workspaceDir)) !==
              (await realpath(admitted.run.workspaceDir))
          )
            throw new AutomationError('automation-workspace-mismatch');
          const { store, dispatch } = await intakeV2.select(
            loaded.manifest,
            admitted.run.workspaceDir,
            {
              resolvePolicy: false,
            },
          );
          const pickup = (await dispatch(store.location.root).inspectIntake()).issuePickup;
          const acceptedOccurrence = Boolean(
            pickup?.operations.some((entry) => entry.runId === admitted.run.runId),
          );
          await sessionDispatch.use({ signal: context.abortSignal }, async (request) =>
            verifyAutomationLifecycleRun(
              automationService,
              undefined,
              loaded.manifest,
              admitted.run,
              issuePickupAutomationId,
              async (method, params) => {
                const result = await request(method, params);
                if (!nativeObject(result))
                  throw new AutomationError('automation-native-response-invalid');
                return result;
              },
              acceptedOccurrence,
            ),
          );
          admitted.assertCurrent();
        };
        await assertCurrent();
        return { nativeId: admitted.run.jobId, assertCurrent };
      },
      api,
    ),
    ...gitCapability.tools,
    ...githubCapability.tools,
    ...googleCapability.tools,
    createInstallTool((): AgentLifecycleApproval => lifecycleApproval),
    createDoctorTool((): AgentLifecycleApproval => lifecycleApproval),
    createModelRoutingTool({
      ...lifecycleManifestService,
      loadForCommandDirectory(...args) {
        if (!manifestServiceRef.current)
          throw new Error('Agent System manifest service is unavailable.');
        return manifestServiceRef.current.loadForCommandDirectory(...args);
      },
    }),
  ]);
  const setupLifecycle = new SetupLifecycleService({
    run: (command, target, signal) => setupCommands.run(command, target, signal),
    runPreAgent: (command, target, signal) => setupCommands.runPreAgent(command, target, signal),
    prepare: (context) => setupCommands.prepare(context),
  });
  const collaboration = createCollaborationLifecycleContribution({
    readConfig,
    resolveAgentWorkspaceDir: (config, agentId) =>
      api.runtime.agent.resolveAgentWorkspaceDir(config, agentId),
    mutateConfigFile: (params) => api.runtime.config.mutateConfigFile(params),
  });
  const lifecycleContributions = [
    createCodexPluginLifecycleContribution({
      readConfig,
      async readRequirement(hostVersion) {
        return codexPluginRequirement(
          JSON.parse(await readFile(join(packageDir, 'package.json'), 'utf8')),
          hostVersion,
        );
      },
      async readPluginPackage(rootDir) {
        return JSON.parse(await readFile(join(rootDir, 'package.json'), 'utf8'));
      },
      async runOpenClawCommand(args, cwd, signal) {
        return api.runtime.system.runCommandWithTimeout([...openClawCommand, ...args], {
          cwd,
          timeoutMs: 120_000,
          killGraceMs: commandTerminationGraceMs,
          killProcessTree: true,
          ...(signal ? { signal } : {}),
        });
      },
      async withLock(run) {
        const root = join(api.runtime.state.resolveStateDir(), 'agent-system-prerequisites');
        await ensurePrivateStateDirectories({
          directories: [root],
          currentUid,
          label: 'Shared Codex prerequisite',
        });
        const lock = await acquirePrivateStateFileLock(join(root, 'codex'), {
          retries: { factor: 1, minTimeout: 100, maxTimeout: 100, retries: 300 },
          staleMs: 30_000,
        });
        try {
          return await withPrivateStateLock(lock, run);
        } finally {
          await lock.release();
        }
      },
    }),
    createAgentLifecycleContribution({
      logger: lifecycleLogger,
      waitForGatewayAgent: (agentId) => waitForGatewayAgent(agentId, lifecycleLogger),
      environmentService: lifecycleEnvironmentService,
      readConfig,
      resolveAgentWorkspaceDir(config, agentId) {
        return api.runtime.agent.resolveAgentWorkspaceDir(config, agentId);
      },
      runOpenClawCommand(args, cwd) {
        const argv = [...openClawCommand, ...args];
        return runPluginCommandWithTimeout({ argv, cwd, timeoutMs: 120_000 });
      },
    }),
    createGitHubChannelLifecycle({
      readConfig,
      mutateConfigFile: (params) => api.runtime.config.mutateConfigFile(params),
    }),
    collaboration,
    createModelLifecycleContribution({
      async inspectConfiguredModels({ agentId, workspaceDir, gateway }) {
        const result = await runPluginCommandWithTimeout({
          argv: [...openClawCommand, 'models', 'list', '--agent', agentId, '--json'],
          cwd: workspaceDir,
          timeoutMs: 120_000,
        });
        if (result.code !== 0) {
          throw new Error(result.stderr.trim() || `OpenClaw models list exited ${result.code}.`);
        }
        const rows = parseModelCatalogRows(result.stdout);
        if (gateway?.unreachable || !rows.some(({ available }) => available === false)) return rows;
        // the CLI omits route-specific absence reasons; retain warnings if native evidence is unavailable.
        try {
          const catalog = await requestAutomationGateway('models.list', {
            agentId,
            view: 'configured',
            preparedOnly: true,
            includeDefaultModels: false,
          });
          if (!Array.isArray(catalog.models)) return rows;
          return rows.map((row) => {
            const matches = (catalog.models as unknown[]).filter(
              (model: unknown) =>
                nativeObject(model) && `${model.provider}/${model.id}` === row.key,
            );
            const model = matches.length === 1 ? matches[0] : undefined;
            return nativeObject(model) &&
              model.available === false &&
              model.unavailableReason === 'missing-auth'
              ? { ...row, unavailableReason: 'missing-auth' }
              : row;
          });
        } catch (error) {
          if (
            gateway &&
            error instanceof AutomationError &&
            error.code === 'automation-gateway-unavailable'
          )
            gateway.unreachable = true;
          return rows;
        }
      },
      mutateConfigFile(params) {
        return api.runtime.config.mutateConfigFile(params);
      },
      readConfig,
      resolveCliBackendDispatchEligibility(params) {
        return api.runtime.agent.resolveCliBackendDispatchEligibility({
          agentId: params.agentId,
          config: params.config,
          model: params.model,
          provider: params.provider,
          workspaceDir: params.workspaceDir,
        });
      },
      resolveDefaultModelForAgent({ agentId, config }) {
        return api.runtime.modelConfig.resolveDefaultModelForAgent({
          agentId,
          cfg: config,
        });
      },
      resolveAllowedModelRef({ agentId, config, defaultProvider, raw }) {
        return api.runtime.modelConfig.resolveAllowedModelRef({
          agentId,
          catalog: [],
          cfg: config,
          defaultProvider,
          raw,
        });
      },
      resolveThinkingPolicy(params) {
        return api.runtime.agent.resolveThinkingPolicy(params);
      },
    }),
    createMemoryLifecycleContribution({
      inspectMemoryIndex({ agentId, workspaceDir }) {
        return inspectMemoryIndex(agentId, memoryStatusDependencies(agentId, workspaceDir, false));
      },
      inspectMemoryEmbedding({ agentId, workspaceDir }) {
        return inspectMemoryEmbedding(
          agentId,
          memoryStatusDependencies(agentId, workspaceDir, true),
        );
      },
      async inspectBinding({ agentId, binding }) {
        const service = environmentServiceRef.current;
        if (!service) return 'unavailable';
        const loaded = await service.loadForAgentId(agentId, 'cli');
        if (loaded.status !== 'loaded') return 'unavailable';
        const value = loaded.environment.values[binding];
        return value === undefined || value === '' ? 'missing' : 'available';
      },
      async inspectConfiguredSecret({ config, id }) {
        try {
          const { resolveSecretRefValues } = await import('openclaw/plugin-sdk/secret-ref-runtime');
          const resolved = await resolveSecretRefValues(
            [{ source: 'exec', provider: memorySecretProviderAlias, id }],
            { config, env: process.env },
          );
          const value = resolved.values().next().value;
          return typeof value === 'string' && value !== '' ? 'available' : 'unavailable';
        } catch {
          return 'unavailable';
        }
      },
      mutateConfigFile(params) {
        return api.runtime.config.mutateConfigFile(params);
      },
      readConfig,
      resolveSecretProviderConfiguration(config) {
        return createMemorySecretProviderConfiguration({
          config,
          nodeExecutable: process.execPath,
          packageDir,
        });
      },
    }),
    createToolAccessLifecycleContribution({
      readConfig,
      mutateConfigFile(params) {
        return api.runtime.config.mutateConfigFile(params);
      },
      toolGrants(manifest) {
        return createAgentToolAccessGrants(toolRegistry, manifest);
      },
    }),
    ...storageLifecycles(sqliteInstallation, (backend) =>
      initializeOpenClawStorage(storageSettings, backend),
    ),
    openClawStorageLifecycle(storageSettings),
    createPathLifecycleContribution({ pathService }),
    ...gitCapability.lifecycleContributions,
    ...githubCapability.lifecycleContributions,
    ...googleCapability.lifecycleContributions,
    createEnvironmentExportLifecycle({
      target: ({ manifest }) => ({
        root: privateStateRoot ?? api.runtime.state.resolveStateDir(),
        owner: ['openclaw', api.runtime.state.resolveStateDir(), manifest.agent.id.toLowerCase()],
      }),
      resolve: ({ manifest, workspaceDir, signal }) =>
        resolveWorkspaceEnvironment(
          manifest,
          workspaceDir,
          { hostEnvironment: process.env, opEnvironmentService },
          { fresh: true, signal },
        ),
    }),
    createSessionDispatchLifecycle(sessionDispatch),
    instanceIdentity(instanceStore),
    intakeV2.contribution(),
    automationService.contribution(),
  ];
  const lifecycleRegistry = new AgentSystemLifecycleRegistry(
    lifecycleContributions,
    setupLifecycle,
  );
  const manifestService = new AgentManifestService({
    getConfig: readConfig,
    logger: lifecycleLogger,
    parseSessionAgentId(sessionKey) {
      return parseAgentSessionKey(sessionKey)?.agentId;
    },
    resolveAgentWorkspaceDir(config, agentId) {
      return api.runtime.agent.resolveAgentWorkspaceDir(config as OpenClawConfig, agentId);
    },
    validateManifest(manifest, workspaceDir) {
      return lifecycleRegistry.validate({ manifest, workspaceDir });
    },
  });
  manifestServiceRef.current = manifestService;
  api.registerService({
    id: 'agent-system-hosted-git',
    start() {
      return preserveHostedGitPrecedence(api.runtime.version, () =>
        api.runtime.state.resolveStateDir(),
      );
    },
  });
  api.registerService({
    id: 'agent-system-github-readiness',
    start(context) {
      readScheduler = context.getCron;
    },
    stop() {
      readScheduler = undefined;
    },
  });
  api.registerChannel({
    plugin: createGitHubStatusChannel({
      manifestService,
      intake: intakeV2,
      automationReadiness: (manifest, workspace) =>
        notificationAutomationReadiness(automationService, manifest, workspace, readScheduler?.()),
    }),
  });
  const environmentService = new AgentEnvironmentService({
    hostEnvironment: process.env,
    logger: lifecycleLogger,
    manifestService,
    opEnvironmentService,
  });
  environmentServiceRef.current = environmentService;
  const doctorService = new AgentDoctorService({
    lifecycleRegistry,
    toolRegistry,
    baseEnvironment: process.env,
    excludedExecutableDirectories: excludedToolExecutableDirectories,
  });
  const toolRuntime = new AgentSystemToolRuntime({
    declaredShimRoot: join(api.runtime.state.resolveStateDir(), 'declared-launchers'),
    runCli,
    baseEnvironment: process.env,
    environmentService,
    excludedExecutableDirectories: excludedToolExecutableDirectories,
    logger: lifecycleLogger,
    manifestService,
  });
  const commandAuthority = new AgentCommandAuthority({
    ...(currentUid === undefined ? {} : { currentUid }),
    manifestService,
    cache: { id: cacheId, respond: (message) => opEnvironmentService.respond(message) },
    async resolveCodexAgentId({ codexHome, openClawStateDir }) {
      const config = api.runtime.config.current() as OpenClawConfig;
      return resolveCodexCommandAgentId({
        agentIds: listAgentIds(config),
        codexHome,
        ...(openClawStateDir === undefined ? {} : { openClawStateDir }),
        resolveAgentDir: (agentId) => api.runtime.agent.resolveAgentDir(config, agentId),
        resolveStateDir: () => api.runtime.state.resolveStateDir(),
      });
    },
  });
  const setupCommands: SetupCommandService = new SetupCommandService({
    baseEnvironment: process.env,
    ...(currentUid === undefined ? {} : { currentUid }),
    manifestService,
    packageDir,
    runCommandWithTimeout: (argv, options) =>
      api.runtime.system.runCommandWithTimeout(argv, options),
    toolRegistry,
    toolRuntime,
  });
  const installService = new AgentInstallService({
    sessionDispatch,
    credentialManager,
    lifecycleRegistry,
  });
  // run-scoped registrations need not share the gateway service's startup closure.
  const observeAutomation: AutomationGateway = (method, params) =>
    sessionDispatch.use({}, async (request) => {
      const result = await request(method, params);
      if (!nativeObject(result)) throw new AutomationError('automation-native-response-invalid');
      return result;
    });
  registerAutomationPromptHooks(
    api,
    async () => {
      const scheduler = readScheduler?.();
      return scheduler
        ? scheduler.list({ includeDisabled: true })
        : listNativeAutomations(observeAutomation);
    },
    async (run) => {
      const loaded = await manifestService.loadForRuntimeContext(run, 'before_agent_reply');
      if (
        loaded.status !== 'loaded' ||
        (await realpath(loaded.scope.workspaceDir)) !== (await realpath(run.workspaceDir))
      )
        throw new AutomationError('automation-prompt-binding-unverified');
      return resolveAutomationPrompt(
        automationService,
        readScheduler?.(),
        loaded.manifest,
        run,
        observeAutomation,
      );
    },
    readRuntimeConfig,
  );
  registerAutomationLifecycleHooks(api, automationLifecycle);
  const lifecycleApproval = new AgentLifecycleApproval({
    manifestService,
    doctorService,
    installService,
    async automation(loaded, context) {
      const admitted = automationLifecycle.resolve(context);
      if (!admitted) return;
      const assertCurrent = async () => {
        admitted.assertCurrent();
        if (
          (await realpath(loaded.scope.workspaceDir)) !==
          (await realpath(admitted.run.workspaceDir))
        )
          throw new AutomationError('automation-lifecycle-unverified');
        await verifyAutomationLifecycleRun(
          automationService,
          readScheduler?.(),
          loaded.manifest,
          admitted.run,
          undefined,
          observeAutomation,
        );
        admitted.assertCurrent();
      };
      await assertCurrent();
      return { assertActive: admitted.assertCurrent, assertCurrent };
    },
  });
  registerLifecycleApprovalHook(api, lifecycleApproval);
  toolRegistry.registerTools(api, toolRuntime);
  toolRegistry.registerTrustedPolicies(api, manifestService);
  registerAgentCommandAuthority(api, {
    authority: commandAuthority,
    launcherDirectory: join(packageDir, 'bin'),
    logger,
    manifestService,
    toolRegistry,
  });
  registerAgentCommandSecurity(api, {
    logger,
    managedExecutableDirectories: excludedToolExecutableDirectories,
    manifestService,
    resolveAssignedWorktree: (agent, session) =>
      resolveOpenClawCommandWorktree(
        {
          taskContext,
          readSession: (sessionKey) =>
            api.runtime.agent.session.getSessionEntryAsync({
              sessionKey,
              readConsistency: 'latest',
            }),
        },
        agent,
        session,
      ),
    async isPeerWorkspace(agentId, directory) {
      const config = await readConfig();
      const peers = listAgentIds(config).filter((id) => id !== agentId);
      for (const peer of peers) {
        const workspace = api.runtime.agent.resolveAgentWorkspaceDir(config, peer);
        const canonical = await realpath(workspace).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
          return workspace;
        });
        if (isPathContained(canonical, directory)) return true;
      }
      return false;
    },
  });
  registerAgentSystemHooks(
    api,
    manifestService,
    toolRegistry,
    async (manifest, workspace, binding) => {
      if (!binding.sessionKey || !binding.sessionId) return;
      const entry = await api.runtime.agent.session.getSessionEntryAsync({
        sessionKey: binding.sessionKey,
        readConsistency: 'latest',
      });
      if (!entry || entry.archivedAt || entry.sessionId !== binding.sessionId) return;
      retainOpenClawTurnInput(api.runContext, binding);
      const context = await dispatchV2.service.promptContext(manifest, workspace, binding);
      // Refresh metadata; the prompt hook checks live host authority before publication.
      const fresh = await api.runtime.agent.session.getSessionEntryAsync({
        sessionKey: binding.sessionKey,
        readConsistency: 'latest',
      });
      if (!fresh || fresh.archivedAt || fresh.sessionId !== binding.sessionId)
        throw new Error('turn-context-native-caller-changed');
      return context;
    },
  );
  api.registerCli(({ program }) => {
    opEnvironmentService.readSnapshot = (message) => commandAuthority.lookupCache(cacheId, message);
    const automations = new AutomationService({
      ...automationDependencies,
      request: requestAutomationGateway,
    });
    const operatorIntake = new OpenClawIntake({
      ...intakeV2.dependencies,
      readiness: (manifest, workspace) =>
        notificationAutomationReadiness(
          automations,
          manifest,
          workspace,
          undefined,
          requestAutomationGateway,
        ),
    });
    const operatorRegistry = new AgentSystemLifecycleRegistry(
      [
        ...lifecycleContributions.filter(({ id }) => id !== 'automations'),
        automations.contribution(),
      ],
      setupLifecycle,
      'openclaw-cli',
    );
    const operatorInstall = new AgentInstallService({
      sessionDispatch,
      credentialManager,
      lifecycleRegistry: operatorRegistry,
    });
    const operatorDoctor = new AgentDoctorService({
      lifecycleRegistry: operatorRegistry,
      toolRegistry,
      baseEnvironment: process.env,
      excludedExecutableDirectories: excludedToolExecutableDirectories,
    });
    const boundCommands = new BoundCommandService({
      executeLifecycle: (command, scope, signal) =>
        automationLifecycleCommand(command, scope, signal, {
          manifestService,
          installService: operatorInstall,
          doctorService: operatorDoctor,
        }),
      baseEnvironment: process.env,
      currentUid,
      manifestService,
      packageDir,
      toolRegistry,
      toolRuntime,
      runCommandWithTimeout: (argv, options) =>
        api.runtime.system.runCommandWithTimeout(argv, options),
    });
    registerAgentSystemCli(program, {
      notificationReset: {
        listAgents: async () => {
          const ids = listAgentIds(await readConfig());
          const managed = await Promise.all(
            ids.map(async (id) =>
              (await manifestService.loadForAgentId(id, 'cli')).status === 'loaded'
                ? id
                : undefined,
            ),
          );
          return managed.filter((id): id is string => id !== undefined);
        },
        service: new OpenClawNotificationReset({
          root: join(
            privateStateRoot ?? api.runtime.state.resolveStateDir(),
            'agent-system-dispatch-v2',
          ),
          intake: operatorIntake,
          automations,
          credential: sessionDispatch,
          worktrees: gitCapability.trustedWorktreeService,
          connect: async (manifest, workspaceDir) => {
            const account = await githubCapability.accountClient.connect(
              { manifest, workspaceDir },
              'cli',
              AbortSignal.timeout(30000),
            );
            return {
              account,
              client: new GitHubWorkItemClient(new GitHubWorkEventApiClient(account)),
            };
          },
        }),
      },
      backupService: new WorkspaceBackupService(
        async (agentId) => {
          const config = await readConfig();
          const agentDir = api.runtime.agent.resolveAgentDir(config, agentId);
          const agentIds = new Set(['main', agentId, ...listAgentIds(config)]);
          return {
            paths: [agentDir],
            livePaths: [
              api.runtime.state.resolveStateDir(),
              ...[...agentIds].flatMap((id) => [
                api.runtime.agent.resolveAgentDir(config, id),
                api.runtime.agent.resolveAgentWorkspaceDir(config, id),
              ]),
            ],
            agentDir,
            openclawVersion: api.version ?? 'unavailable',
            stateDir: api.runtime.state.resolveStateDir(),
            workspaceDir: api.runtime.agent.resolveAgentWorkspaceDir(config, agentId),
          };
        },
        (args, cwd) =>
          runPluginCommandWithTimeout({
            argv: [...openClawCommand, ...args],
            cwd,
            timeoutMs: 600_000,
          }),
        undefined,
        storage,
      ),
      commandAuthority,
      credentialInput: opCredentialInput,
      credentialManager,
      doctorService: operatorDoctor,
      environmentService,
      input: process.stdin,
      installService: operatorInstall,
      instanceStore,
      automations,
      reportCredential: sessionDispatch,
      boundCommands,
      manifestService,
      nativeNotifications: new OpenClawNotifications({
        root: join(
          privateStateRoot ?? api.runtime.state.resolveStateDir(),
          'agent-system-dispatch-v2',
        ),
        intake: operatorIntake,
        scanSelected: async (manifest, workspace, selector, signal) => {
          const { selected } = await operatorIntake.select(manifest, workspace);
          const observation = await operatorIntake.run(
            manifest,
            workspace,
            'scan',
            selected?.digest,
            signal,
            selector,
          );
          if (observation.status === 'ready')
            await dispatchV2.service.check(manifest, workspace, signal, observation, selector);
          return observation;
        },
        inspectRun: async (manifest, workspace, runId, signal) => {
          signal.throwIfAborted();
          const history = await automations.runs(manifest, workspace, openclawIntakeAutomationId, {
            limit: 1,
            offset: 0,
            runId,
          });
          const entry = history.entries[0];
          return !entry || entry.execution === 'unavailable'
            ? 'pending'
            : entry.execution === 'ok'
              ? 'completed'
              : 'failed';
        },
        requestRun: (manifest, workspace, signal) =>
          new AutomationService({
            ...automationDependencies,
            request: (method, params) => {
              signal.throwIfAborted();
              return requestAutomationGateway(method, params);
            },
          }).run(manifest, workspace, openclawIntakeAutomationId),
      }),
      toolRegistry,
      toolRuntime,
    });
  }, agentSystemCliMetadata);
}
