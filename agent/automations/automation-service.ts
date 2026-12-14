import { reviewBaseline } from './review-baseline.ts';
import { reviewAutomationId } from './review-jobs.ts';
import { bindAgentStore, listAgentStores } from '../storage/backend.ts';
import type { SqliteInstallation } from '../storage/storage-lifecycle.ts';
import { realpath } from 'node:fs/promises';

import automationCompatibilityDiagnostic from './automation-compatibility-diagnostic.ts';
import automationModelAuth, {
  automationModelSkipped,
  automationModelUnavailableCode,
} from './automation-model-auth.ts';
import AutomationReportStore, { type AutomationReportRecord } from './automation-report-store.ts';

import {
  automationReportDelivery,
  type AutomationReportTarget,
} from './automation-report-delivery.ts';
import openclawIntakeJobs from './openclaw-intake-policy.ts';
import automationReportName from './automation-report-name.ts';
import { retirementConfirmationWindowMs } from './automation-retirement-confirmation.ts';
import { issuePickupAutomationId, issuePickupErrorCode } from './issue-pickup-jobs.ts';

import { GitHubWorkEventClientError } from '../../channels/github/provider/work-event-api-client.ts';
import { nativeObject } from '../../utils/native-object.ts';
import {
  isOperatorAutomationGateway,
  listNativeAutomations,
  nativeAutomation,
  nativeAutomationHistory,
  nativeAutomationRun,
  type AutomationHistoryOptions,
  type AutomationGateway,
  type NativeAutomation,
  type ObservedAutomation,
} from './automation-gateway.ts';
import { AutomationError } from './automation-errors.ts';
import { automationReconciliationState, commandConfigurationMatches } from './automation-drift.ts';
import {
  automationPatch,
  automationHashMatches,
  effectiveAutomation,
  nativeAutomationHash,
  projectAutomation,
  retainedOneShot,
  type AutomationProjectionContext,
} from './automation-projection.ts';
import automationThreadGateway from './automation-thread-gateway.ts';
import AutomationThreads, {
  automationSettingsMessage,
  AutomationThreadSettingsError,
} from './automation-threads.ts';
import { automationThreadNames, automationThreadSelection } from './automation-thread-selection.ts';
import AutomationStore, {
  automationHash,
  type AutomationLedger,
  type AutomationRecord,
} from './automation-store.ts';
import {
  AgentSystemLifecycleError,
  type AgentSystemLifecycleAutomationFacts,
  type AgentSystemLifecycleContribution,
  type AgentSystemLifecycleFinding,
  type AgentSystemLifecycleOutcome,
  type AgentSystemLifecycleWarning,
  type AgentSystemLifecycleReconcileResult,
} from '../../core/lifecycle-registry.ts';
import type AgentManifestService from '../../manifest/service.ts';
import type { AgentManifest } from '../../manifest/types.ts';
import type { ResolvedAutomation } from '../../manifest/automation-schema.ts';
import type { DispatchRequest } from '../../credentials/session-dispatch.ts';
import { assertPrivateStateLocksHeld } from '../../core/private-state-lock-context.ts';

export interface AutomationServiceDependencies {
  sqliteInstallation?: SqliteInstallation;
  pickup?: {
    prepare(
      manifest: AgentManifest,
      workspace: string,
    ): Promise<{ enrollment: { id: string }; nativeId?: string }>;
    activate(
      manifest: AgentManifest,
      id: string,
      nativeId: string,
      previousNativeId?: string,
    ): Promise<void>;
  };
  profile: string;
  command: string[];
  environment: Record<string, string>;
  timezone?: string;
  now?: () => number;
  request?: AutomationGateway;
  readSchedules?: () => Promise<{ enabled: boolean; jobs: ObservedAutomation[] } | undefined>;
  manifestService: Pick<AgentManifestService, 'loadForAgentId'>;
}

const executionFailureReasons = new Set([
  'auth',
  'auth_permanent',
  'format',
  'rate_limit',
  'overloaded',
  'billing',
  'server_error',
  'timeout',
  'tls_certificate',
  'context_overflow',
  'model_not_found',
  'route_unavailable',
  'session_expired',
  'empty_response',
  'no_error_details',
  'unclassified',
  'unknown',
]);

/** a completed one-shot may disable itself while a capture-only update awaits acknowledgement. */
function pendingNativeHash(record: AutomationRecord, native: NativeAutomation): string {
  if (
    record.pending?.kind === 'update' &&
    record.pending.outputLimitOnly &&
    !native.enabled &&
    retainedOneShot(native)
  ) {
    const beforeCompletion = nativeAutomationHash({ ...native, enabled: true });
    if (beforeCompletion === record.pending.nativeHash || beforeCompletion === record.nativeHash)
      return beforeCompletion;
  }
  return nativeAutomationHash(native);
}

/** native failure reasons are bounded protocol values; never copy raw lastError or diagnostics. */
function executionEvidence(state: NativeAutomation['state']): string {
  const at = state.lastRunAtMs;
  const timestamp =
    typeof at === 'number' && Number.isSafeInteger(at) && Math.abs(at) <= 8.64e15
      ? new Date(at).toISOString()
      : 'unavailable';
  const reason =
    typeof state.lastErrorReason === 'string' && executionFailureReasons.has(state.lastErrorReason)
      ? state.lastErrorReason
      : 'unavailable';
  return ` (last run: ${timestamp}; failure reason: ${reason})`;
}

async function initialSchedulerRead(
  request: AutomationGateway,
  gateway?: { unreachable: boolean },
) {
  if (gateway?.unreachable) return undefined;
  try {
    return await listNativeAutomations(request);
  } catch (error) {
    if (
      !gateway ||
      !(error instanceof AutomationError) ||
      error.code !== 'automation-gateway-unavailable'
    )
      throw error;
    gateway.unreachable = true;
    return undefined;
  }
}

/** own explicit reconciliation; no timers, model calls, credentials or private scheduler access. */
export default class AutomationService {
  constructor(readonly dependencies: AutomationServiceDependencies) {}

  async reportStore(agentId: string) {
    const { now, sqliteInstallation } = this.dependencies;
    const agent = await bindAgentStore(agentId, sqliteInstallation);
    return new AutomationReportStore({ agentId, agent }, now);
  }

  async *reportStores() {
    const { now, sqliteInstallation } = this.dependencies;
    for await (const storage of listAgentStores(sqliteInstallation))
      yield new AutomationReportStore(storage, now);
  }

  async scope(manifest: AgentManifest, workspaceDir: string) {
    const workspace = await realpath(workspaceDir);
    const context: AutomationProjectionContext = {
      agentId: manifest.agent.id,
      workspaceDir: workspace,
      command: this.dependencies.command,
      environment: this.dependencies.environment,
      timezone: this.dependencies.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    };
    const agent = await bindAgentStore(
      manifest.agent.id,
      this.dependencies.sqliteInstallation,
      manifest.storage?.backend,
    );
    const store = new AutomationStore(
      {
        profile: await realpath(this.dependencies.profile),
        agentId: manifest.agent.id,
        workspaceDir: workspace,
      },
      agent,
    );
    return { context, store };
  }

  private threads(
    context: AutomationProjectionContext,
    store: AutomationStore,
    request = this.dependencies.request!,
  ) {
    return new AutomationThreads(
      { scope: store.scope, runtime: 'openclaw' },
      automationThreadGateway(request, { ...context, scope: store.scope }),
      store.agentStorage,
    );
  }

  private reporting(
    id: string,
    context: AutomationProjectionContext,
    schedulerName?: unknown,
    job?: ResolvedAutomation,
  ): AgentSystemLifecycleAutomationFacts {
    const thread = context.threads?.get(id);
    return {
      automationName: automationReportName(schedulerName, id),
      ...(thread
        ? {
            automationRouting: {
              mode: 'persistent' as const,
              threadId: thread.id,
              outcome: thread.outcome,
            },
            ...(thread.settings ? { settings: thread.settings } : {}),
          }
        : job && !automationThreadSelection(job, 'openclaw')
          ? { automationRouting: { mode: 'independent' as const } }
          : {}),
    };
  }

  contribution(): AgentSystemLifecycleContribution {
    return {
      id: 'automations',
      isConfigured: () => true,
      inspect: ({ manifest, workspaceDir, gateway }) =>
        this.inspect(manifest, workspaceDir, undefined, gateway),
      reconcile: ({ manifest, workspaceDir, gateway }) =>
        this.reconcile(manifest, workspaceDir, { deferUnavailableGateway: true, gateway }),
    };
  }

  async list(manifest: AgentManifest, workspaceDir: string) {
    const { context, store } = await this.scope(manifest, workspaceDir);
    const ledger = await store.read();
    const observed = this.dependencies.request
      ? await listNativeAutomations(this.dependencies.request)
      : [];
    const findings = await this.inspect(manifest, workspaceDir, {
      context,
      store,
      ledger,
      observed,
    });
    const ids = new Set([
      ...openclawIntakeJobs(manifest).map(({ id }) => id),
      ...ledger.records.map(({ id }) => id),
    ]);
    return {
      runtime: 'openclaw',
      workspaceDir: context.workspaceDir,
      status: findings.some(({ status }) => status !== 'healthy' && status !== 'skipped')
        ? 'attention'
        : 'aligned',
      jobs: [...ids].map((id) => {
        const declared = openclawIntakeJobs(manifest).find((job) => job.id === id);
        const record = ledger.records.find((entry) => entry.id === id);
        const native = record ? this.owned(record, observed, context.agentId) : undefined;
        return {
          id,
          declared: Boolean(declared),
          enabled: declared?.enabled ?? false,
          applicable: declared?.runtimes.includes('openclaw') ?? true,
          nativeId: record?.nativeId ?? null,
          nativeEnabled: native?.enabled ?? null,
          ...(record?.reviewBaseline && { reviewBaseline: record.reviewBaseline }),
          routing:
            native?.sessionTarget ??
            (declared && automationThreadSelection(declared, 'openclaw')
              ? 'persistent-pending'
              : 'independent'),
          execution: ['ok', 'error', 'skipped'].includes(String(native?.state.lastRunStatus))
            ? native!.state.lastRunStatus
            : 'unavailable',
          delivery: ['delivered', 'not-delivered', 'unknown', 'not-requested'].includes(
            String(native?.state.lastDeliveryStatus),
          )
            ? native!.state.lastDeliveryStatus
            : 'unavailable',
          removed: record?.removed ?? false,
          retired: Boolean(record?.retired),
          findings: findings.filter(({ stepId }) => stepId === id),
        };
      }),
      findings,
    };
  }

  private async resolveOwned(
    manifest: AgentManifest,
    workspaceDir: string,
    id: string,
    read?: (nativeId: string) => Promise<unknown>,
  ) {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(id)) throw new AutomationError('automation-id-invalid');
    if (!read && !this.dependencies.request)
      throw new AutomationError('automation-requires-operator-sync');
    const { context, store } = await this.scope(manifest, workspaceDir);
    const record = await store.record(id);
    if (!record?.nativeId || record.pending || record.retired)
      throw new AutomationError('automation-owned-job-missing');
    const native = nativeAutomation(
      read
        ? await read(record.nativeId)
        : await this.dependencies.request!('cron.get', { id: record.nativeId }),
    );
    if (!this.owned(record, [native], context.agentId))
      throw new AutomationError('automation-owned-job-missing');
    return { context, record, native };
  }

  async reviewRequestBaseline(manifest: AgentManifest, workspace: string, login: string) {
    const { store } = await this.scope(manifest, workspace);
    const record = await store.record(reviewAutomationId);
    if (!record?.nativeId || record.removed || record.retired)
      throw new AutomationError('review-request-activation-required');
    const baseline = reviewBaseline(
      login,
      record.reviewBaseline,
      (this.dependencies.now ?? Date.now)(),
      'upgrade',
    );
    if (baseline !== record.reviewBaseline) await store.updateReviewBaseline(record, baseline);
    return baseline.at;
  }

  async occurrenceStartedAt(
    manifest: AgentManifest,
    workspace: string,
    id: string,
    caller: { jobId?: string; sessionKey: string },
    read: (nativeId: string) => Promise<unknown>,
  ) {
    if (!caller.jobId) return;
    const { native } = await this.resolveOwned(manifest, workspace, id, read);
    if (native.id !== caller.jobId || native.sessionTarget !== `session:${caller.sessionKey}`)
      return;
    const startedAt = native.state.runningAtMs;
    return typeof startedAt === 'number' && Number.isSafeInteger(startedAt) && startedAt > 0
      ? startedAt
      : undefined;
  }

  async notificationResetSnapshot(manifest: AgentManifest, workspace: string, id: string) {
    const { native } = await this.resolveOwned(manifest, workspace, id);
    return {
      id,
      nativeId: native.id,
      enabled: native.enabled,
      hash: nativeAutomationHash({ ...native, enabled: false }),
      ...(typeof native.sessionTarget === 'string' && native.sessionTarget.startsWith('session:')
        ? { sessionKey: native.sessionTarget.slice(8) }
        : {}),
    };
  }

  async notificationResetPickupSnapshot(manifest: AgentManifest, workspace: string) {
    const { store } = await this.scope(manifest, workspace);
    const record = await store.record(issuePickupAutomationId);
    if (!record || record.removed || record.retired) return;
    return this.notificationResetSnapshot(manifest, workspace, issuePickupAutomationId);
  }

  /** temporarily pause an owned job without changing its installed desired-state receipt. */
  async notificationResetToggle(
    manifest: AgentManifest,
    workspace: string,
    expected: Awaited<ReturnType<AutomationService['notificationResetSnapshot']>>,
    restore: boolean,
  ) {
    // Toggling a verified revision does not select or change its conversation.
    const { native } = await this.resolveOwned(manifest, workspace, expected.id);
    if (
      native.id !== expected.nativeId ||
      nativeAutomationHash({ ...native, enabled: false }) !== expected.hash
    )
      throw new Error('notification-reset-automation-changed');
    const enabled = restore ? expected.enabled : false;
    if (native.enabled !== enabled)
      await this.dependencies.request!('cron.update', {
        id: native.id,
        expectedConfigRevision: native.configRevision,
        patch: { enabled },
      });
    const after = await this.notificationResetSnapshot(manifest, workspace, expected.id);
    if (
      after.nativeId !== expected.nativeId ||
      after.hash !== expected.hash ||
      after.enabled !== enabled
    )
      throw new Error('notification-reset-automation-unverified');
  }

  /** replace only the reset coordinator while its native schedule remains paused. */
  async notificationResetReplace(
    manifest: AgentManifest,
    workspace: string,
    expected: Awaited<ReturnType<AutomationService['notificationResetSnapshot']>>,
    attempted: boolean,
    beforeUpdate: () => Promise<void>,
  ) {
    const { context, store } = await this.scope(manifest, workspace);
    const job = openclawIntakeJobs(manifest).find(({ id }) => id === expected.id);
    if (!job) throw new Error('notification-reset-coordinator-missing');
    const selection = automationThreadSelection(job, 'openclaw');
    return store.withLock(selection ? [selection.key] : [], async () => {
      const { native } = await this.resolveOwned(manifest, workspace, expected.id);
      if (
        native.id !== expected.nativeId ||
        native.enabled ||
        !expected.sessionKey ||
        nativeAutomationHash({
          ...native,
          enabled: false,
          sessionTarget: `session:${expected.sessionKey}`,
        }) !== expected.hash
      )
        throw new Error('notification-reset-automation-changed');
      context.threads = await this.threads(context, store).syncSchedules([job]);
      const target = context.threads.get(job.id)?.id;
      if (!target || target === expected.sessionKey)
        throw new Error('notification-reset-coordinator-not-replaced');
      const sessionTarget = `session:${target}`;
      if (native.sessionTarget !== sessionTarget) {
        if (native.sessionTarget !== `session:${expected.sessionKey}` || attempted)
          throw new Error('notification-reset-native-action-unverified');
        await beforeUpdate();
        await this.dependencies.request!('cron.update', {
          id: native.id,
          expectedConfigRevision: native.configRevision,
          patch: { sessionTarget },
        });
      }
      const after = nativeAutomation(
        await this.dependencies.request!('cron.get', { id: native.id }),
      );
      if (
        after.enabled ||
        after.sessionTarget !== sessionTarget ||
        nativeAutomationHash({ ...after, sessionTarget: `session:${expected.sessionKey}` }) !==
          expected.hash
      )
        throw new Error('notification-reset-automation-unverified');
      const ledger = await store.read();
      const record = ledger.records.find(({ id }) => id === job.id)!;
      const effective = effectiveAutomation(job, context);
      record.hash = effective.hash;
      record.triggerHash = effective.triggerHash;
      // retain the restored setting; the temporary pause is not installed drift.
      record.nativeHash = nativeAutomationHash({ ...after, enabled: expected.enabled });
      record.projectionTimezone = context.timezone;
      await store.write(ledger);
      return { ...expected, sessionKey: target, hash: nativeAutomationHash(after) };
    });
  }

  async run(manifest: AgentManifest, workspaceDir: string, id: string) {
    const job = openclawIntakeJobs(manifest).find((entry) => entry.id === id);
    const { store } = await this.scope(manifest, workspaceDir);
    const installed = await store.record(id);
    if (!job && (installed?.installedCommand || installed?.installedPrompt))
      throw new AutomationError('automation-declaration-removed');
    if (installed?.installedCommand?.hash === installed?.hash && installed?.installedCommand) {
      const { native } = await this.admit(manifest, workspaceDir, id, installed.hash);
      const result = nativeAutomationRun(
        await this.dependencies.request!('cron.run', { id: native.id, mode: 'if-enabled' }),
      );
      return {
        runtime: 'openclaw',
        id,
        nativeId: native.id,
        ...result,
        execution: 'unavailable',
        delivery: 'unavailable',
      } as const;
    }
    if (
      job?.origin !== 'builtin' &&
      installed?.installedPrompt?.hash === installed?.hash &&
      installed?.installedPrompt
    ) {
      const { record, native } = await this.resolveOwned(manifest, workspaceDir, id);
      if (
        record.removed ||
        record.retired ||
        !native.enabled ||
        native.state.autoDisabled ||
        retainedOneShot(native)
      )
        throw new AutomationError('automation-run-disabled');
      if (
        record.pending ||
        native.payload.kind !== 'agentTurn' ||
        nativeAutomationHash(native) !== record.nativeHash
      )
        throw new AutomationError('automation-execution-drift');
      const result = nativeAutomationRun(
        await this.dependencies.request!('cron.run', { id: native.id, mode: 'if-enabled' }),
      );
      return {
        runtime: 'openclaw',
        id,
        nativeId: native.id,
        ...result,
        execution: 'unavailable',
        delivery: 'unavailable',
      } as const;
    }
    if (!job) throw new AutomationError('automation-id-missing');
    if (!job.runtimes.includes('openclaw'))
      throw new AutomationError('automation-runtime-unsupported');
    const { context, record, native } = await this.resolveOwned(manifest, workspaceDir, id);
    if (automationThreadSelection(job, 'openclaw')) {
      const { store } = await this.scope(manifest, workspaceDir);
      context.threads = await this.threads(context, store).resolve([job]);
    }
    if (
      !job.enabled ||
      record.removed ||
      !native.enabled ||
      native.state.autoDisabled ||
      retainedOneShot(native)
    )
      throw new AutomationError('automation-run-disabled');
    const effective = effectiveAutomation(job, context);
    const desired = projectAutomation(job, record, context, native);
    // an unchanged installed legacy job stays runnable until explicit reconciliation.
    // the retained native hash below still rejects externally modified settings.
    if (desired.payload.outputMaxBytes !== undefined)
      desired.payload.outputMaxBytes = native.payload.outputMaxBytes;
    if (
      !automationHashMatches(job, context, record.hash, effective.hash) ||
      nativeAutomationHash(native) !== record.nativeHash ||
      nativeAutomationHash(native) !== nativeAutomationHash(desired)
    )
      throw new AutomationError('automation-execution-drift');
    const loaded = await this.dependencies.manifestService.loadForAgentId(
      context.agentId,
      'service',
    );
    if (
      loaded.status !== 'loaded' ||
      loaded.manifest.agent.id !== context.agentId ||
      (await realpath(loaded.scope.workspaceDir)) !== context.workspaceDir ||
      automationHash(
        openclawIntakeJobs(loaded.manifest).find((entry) => entry.id === id) ?? null,
      ) !== automationHash(job)
    )
      throw new AutomationError('automation-manifest-changed');
    const result = nativeAutomationRun(
      await this.dependencies.request!('cron.run', { id: native.id, mode: 'if-enabled' }),
    );
    return {
      runtime: 'openclaw',
      id,
      nativeId: native.id,
      ...result,
      execution: 'unavailable',
      delivery: 'unavailable',
    };
  }

  async runs(
    manifest: AgentManifest,
    workspaceDir: string,
    id: string,
    options: AutomationHistoryOptions,
  ) {
    if (
      !Number.isSafeInteger(options.limit) ||
      options.limit < 1 ||
      options.limit > 200 ||
      !Number.isSafeInteger(options.offset) ||
      options.offset < 0 ||
      (options.runId !== undefined && !options.runId.trim())
    )
      throw new AutomationError('automation-history-options-invalid');
    const { native } = await this.resolveOwned(manifest, workspaceDir, id);
    const result = nativeAutomationHistory(
      await this.dependencies.request!('cron.runs', {
        id: native.id,
        limit: options.limit,
        offset: options.offset,
        ...(options.runId !== undefined ? { runId: options.runId } : {}),
      }),
      native.id,
      options,
    );
    const { store } = await this.scope(manifest, workspaceDir);
    const reports = [];
    const reportStore = await this.reportStore(manifest.agent.id);
    for (const executionId of await reportStore.ids()) {
      const report = await reportStore.read(executionId);
      if (report?.target.scope !== store.scope || report.input.id !== id) continue;
      reports.push({
        ...automationReportDelivery(report),
        startedAt: report.input.startedAt,
        execution: report.input.outcome,
        reason: report.input.reason,
        requested: { model: report.target.model, effort: report.target.effort },
        effective: report.effective,
      });
    }
    reports.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    return {
      runtime: 'openclaw',
      id,
      nativeId: native.id,
      status: 'ok',
      ...result,
      reports: reports.slice(options.offset, options.offset + options.limit),
      reportsTotal: reports.length,
    };
  }

  async inspect(
    manifest: AgentManifest,
    workspaceDir: string,
    snapshot?: {
      context: AutomationProjectionContext;
      store: AutomationStore;
      ledger: AutomationLedger;
      observed: NativeAutomation[];
    },
    gateway?: { unreachable: boolean },
  ): Promise<AgentSystemLifecycleFinding[]> {
    const { store, context } = snapshot ?? (await this.scope(manifest, workspaceDir));
    const ledger = snapshot?.ledger ?? (await store.read());
    const declarations = openclawIntakeJobs(manifest).filter((job) =>
      job.runtimes.includes('openclaw'),
    );
    if (!declarations.length && !ledger.records.length) return [];
    const finding = (
      id: string,
      status: AgentSystemLifecycleFinding['status'],
      code: string,
      execution?: NativeAutomation['state'],
    ): AgentSystemLifecycleFinding => ({
      component: 'automations',
      stepId: id,
      status,
      code,
      ...(context.threads?.get(id)?.settings
        ? { settings: context.threads.get(id)!.settings }
        : {}),
      message: `${context.threads?.get(id)?.settings ? automationSettingsMessage(context.threads.get(id)!.settings!) + '; ' : ''}Automation ${id}: ${code.replace(/^automation-/u, '')}${execution ? executionEvidence(execution) : ''}${context.threads?.has(id) ? ` (persistent, ${context.threads.get(id)!.outcome}: ${context.threads.get(id)!.id})` : ''}.`,
      ...(status === 'healthy'
        ? {}
        : {
            remediation:
              code === 'automation-retired-id'
                ? 'Choose a new manifest ID for a new automation; install will not recreate a retired identity. Preserve its historical receipt for explicit operator recovery.'
                : code === 'automation-execution-failed' ||
                    code === 'automation-delivery-failed' ||
                    code === 'automation-delivery-unavailable'
                  ? `inspect owned run history: openclaw agent-system automations runs ${id} --agent ${context.agentId} --json. no job was executed.`
                  : 'Run operator install after resolving the reported condition; no job was executed.',
          }),
    });
    const { request, readSchedules } = this.dependencies;
    const schedules = request ? undefined : await readSchedules?.().catch(() => null);
    if (!request && !schedules)
      return [
        {
          component: 'automations',
          stepId: 'scheduler',
          status: 'warning',
          code: 'automation-schedules-not-checked',
          message:
            schedules === null
              ? 'Schedules not checked: scheduler read failed.'
              : 'Schedules not checked: scheduler read access is unavailable.',
        },
      ];
    const observed =
      schedules?.jobs ?? snapshot?.observed ?? (await initialSchedulerRead(request!, gateway));
    if (!observed)
      return [
        {
          component: 'automations',
          status: 'unavailable',
          code: 'automation-gateway-unavailable',
          message: 'scheduler inspection',
        },
      ];
    const namedFindings = (items: AgentSystemLifecycleFinding[]) =>
      items.map((item) => {
        const id = item.stepId;
        if (!id) return item;
        const record = ledger.records.find((entry) => entry.id === id);
        let name: unknown;
        try {
          name = record ? this.owned(record, observed, context.agentId)?.name : undefined;
        } catch {
          // conflicting ownership cannot supply a scheduler identity for presentation.
        }
        return {
          ...item,
          ...this.reporting(
            id,
            context,
            name,
            declarations.find((job) => job.id === id),
          ),
        };
      });
    const findings: AgentSystemLifecycleFinding[] = [];
    const unavailableModels = request
      ? await automationModelAuth(request, context.agentId, declarations)
      : new Map<string, never>();
    const incompleteThreads = request
      ? (await this.threads(context, store).read()).records.filter(
          (record) => record.phase !== 'ready' || record.settingsUpdate,
        )
      : [];
    const skipped = new Set(
      declarations
        .filter(
          (job) =>
            unavailableModels.has(job.id) &&
            !incompleteThreads.some(
              ({ key }) => key === automationThreadSelection(job, 'openclaw')?.key,
            ) &&
            !ledger.records.some(({ id }) => id === job.id) &&
            !observed.some((native) => native.declarationKey === store.marker(job.id)),
        )
        .map(({ id }) => id),
    );
    const status = schedules
      ? { enabled: schedules.enabled, jobs: schedules.jobs.length }
      : await request!('cron.status', {});
    if (status.enabled === false)
      findings.push(finding('scheduler', 'blocked', 'automation-scheduler-disabled'));
    else if (status.enabled !== true)
      findings.push(finding('scheduler', 'blocked', 'automation-scheduler-status-unavailable'));
    try {
      if (request)
        context.threads = await this.threads(context, store).inspectSchedules(
          declarations.filter(({ id }) => !skipped.has(id)),
        );
    } catch (error) {
      return namedFindings([
        ...findings,
        {
          ...finding(
            error instanceof AutomationError ? (error.automationId ?? 'threads') : 'threads',
            'blocked',
            error instanceof AutomationError ? error.code : 'automation-thread-inspection-failed',
          ),
          ...(error instanceof AutomationThreadSettingsError
            ? {
                message: `${error.code}; ${automationSettingsMessage(error.settings)}`,
                settings: error.settings,
              }
            : {}),
        },
      ]);
    }
    for (const job of declarations) {
      if (skipped.has(job.id)) {
        findings.push(automationModelSkipped(job.id, unavailableModels.get(job.id)!));
        continue;
      }
      try {
        effectiveAutomation(job, context);
        const record = ledger.records.find(({ id }) => id === job.id);
        if (!record) {
          const orphan = observed.some((native) => native.declarationKey === store.marker(job.id));
          findings.push(
            finding(
              job.id,
              orphan ? 'blocked' : 'drift',
              orphan ? 'automation-ownership-missing' : 'automation-missing',
            ),
          );
          continue;
        }
        const native = this.owned(record, observed, context.agentId);
        if (record.retired) {
          findings.push(finding(job.id, 'blocked', 'automation-retired-id'));
          continue;
        }
        if (!native || record.pending) {
          findings.push(finding(job.id, 'blocked', 'automation-recovery-required'));
          continue;
        }
        if (native.state.autoDisabled) {
          findings.push(finding(job.id, 'blocked', 'automation-native-safety-disabled'));
          continue;
        }
        if (unavailableModels.has(job.id) && unavailableModels.get(job.id) !== 'unresolved') {
          findings.push(
            finding(
              job.id,
              'blocked',
              automationModelUnavailableCode(unavailableModels.get(job.id)!),
            ),
          );
          continue;
        }
        const reconciliation = automationReconciliationState(job, context, record, native);
        if (reconciliation === 'recovery') {
          findings.push(finding(job.id, 'blocked', 'automation-recovery-required'));
          continue;
        }
        const drift = reconciliation === 'drift';
        const settingsCode = context.threads?.get(job.id)?.settingsCode;
        if (settingsCode) findings.push(finding(job.id, 'drift', settingsCode));
        if (!settingsCode || drift)
          findings.push(
            finding(
              job.id,
              drift ? 'drift' : 'healthy',
              drift
                ? 'automation-drift'
                : retainedOneShot(native)
                  ? 'automation-completed'
                  : !job.enabled
                    ? 'automation-disabled'
                    : 'automation-healthy',
            ),
          );
        if (
          drift &&
          job.origin !== 'builtin' &&
          record.installedCommand?.hash === record.hash &&
          native.enabled &&
          native.payload.kind === 'command' &&
          nativeAutomationHash(native) === record.nativeHash
        ) {
          findings[findings.length - 1]!.message =
            'Unapplied configuration changes. This job still uses its installed command and schedule. Run Install to apply changes.';
        }
        if (
          job.origin !== 'builtin' &&
          native.enabled &&
          native.payload.kind === 'command' &&
          record.installedCommand?.hash !== record.hash
        ) {
          const verified = nativeAutomationHash(native) === record.nativeHash;
          const blocked =
            verified &&
            (!job.enabled ||
              job.payload.kind !== 'command' ||
              !commandConfigurationMatches(job, context, native, record.hash));
          findings.push({
            ...finding(
              job.id,
              blocked ? 'blocked' : 'warning',
              'automation-installed-command-missing',
            ),
            message: blocked
              ? 'installed command data is missing and current configuration cannot be used'
              : verified
                ? 'installed command data is missing'
                : 'installed command data is missing; launch readiness could not be verified',
            remediation: 'run Agent System Install to refresh this job.',
          });
        }
        if (native.state.lastRunAtMs && native.state.lastDeliveryStatus === undefined) {
          findings.push(finding(job.id, 'skipped', 'automation-delivery-unavailable'));
        }
        if (native.state.lastRunStatus === 'error')
          findings.push(finding(job.id, 'warning', 'automation-execution-failed', native.state));
        if (native.state.lastDeliveryStatus === 'not-delivered' || native.state.lastDeliveryError)
          findings.push(finding(job.id, 'warning', 'automation-delivery-failed'));
      } catch (error) {
        findings.push(
          finding(
            job.id,
            'blocked',
            error instanceof AutomationError ? error.code : 'automation-inspection-failed',
          ),
        );
      }
    }
    for (const record of ledger.records.filter(
      (record) => !declarations.some(({ id }) => id === record.id),
    )) {
      try {
        const native = this.owned(record, observed, context.agentId);
        if (!native && !record.pending && record.nativeId) {
          const authoritative =
            (schedules !== undefined || isOperatorAutomationGateway(request!)) &&
            Number.isSafeInteger(status.jobs) &&
            status.jobs === observed.length;
          const code = authoritative
            ? record.retired
              ? 'automation-retired'
              : 'automation-retirement-pending'
            : 'automation-inspection-incomplete';
          if (
            code !== 'automation-retired' ||
            !record.retired ||
            !this.retirementConfirmationExpired(record.retired.atMs)
          )
            findings.push(
              finding(
                record.id,
                authoritative ? (record.retired ? 'healthy' : 'drift') : 'blocked',
                code,
              ),
            );
          continue;
        }
        findings.push(
          finding(
            record.id,
            !native || record.pending
              ? 'blocked'
              : native.enabled || !record.removed
                ? 'drift'
                : 'healthy',
            !native || record.pending
              ? 'automation-recovery-required'
              : native.enabled || !record.removed
                ? 'automation-removal-pending'
                : 'automation-disabled',
          ),
        );
      } catch (error) {
        findings.push(
          finding(
            record.id,
            'blocked',
            error instanceof AutomationError ? error.code : 'automation-inspection-failed',
          ),
        );
      }
    }
    return namedFindings(findings);
  }

  owned<Job extends ObservedAutomation>(
    record: AutomationRecord,
    jobs: Job[],
    agentId: string,
  ): Job | undefined {
    const matches = jobs.filter(
      (job) => job.declarationKey === record.marker || job.id === record.nativeId,
    );
    if (
      (record.retired && matches.length > 0) ||
      matches.length > 1 ||
      matches.some(
        (job) =>
          job.declarationKey !== record.marker ||
          job.agentId !== agentId ||
          (record.nativeId !== undefined && job.id !== record.nativeId),
      )
    )
      throw new AutomationError('automation-ownership-conflict');
    return matches[0];
  }

  /** explicit sync is strict; install may defer unavailable initial scheduler discovery only. */
  async reconcile(
    manifest: AgentManifest,
    workspaceDir: string,
    options: { deferUnavailableGateway?: boolean; gateway?: { unreachable: boolean } } = {},
  ): Promise<AgentSystemLifecycleReconcileResult> {
    const { context, store } = await this.scope(manifest, workspaceDir);
    const initial = await store.read();
    const applicable = (source: AgentManifest) =>
      openclawIntakeJobs(source).filter((job) => job.runtimes.includes('openclaw'));
    const declarations = applicable(manifest);
    if (!declarations.length && !initial.records.length) return { outcomes: [], warnings: [] };
    if (!this.dependencies.request)
      return {
        outcomes: [],
        warnings: [
          {
            component: 'automations',
            code: 'automation-requires-operator-sync',
            message: 'Automation reconciliation requires operator openclaw agent-system install.',
          },
        ],
      };
    const request = this.dependencies.request;
    const outcomes: AgentSystemLifecycleOutcome[] = [];
    const warnings: AgentSystemLifecycleWarning[] = [];
    try {
      const bindsThread = declarations.flatMap((job) => {
        const selected = automationThreadSelection(job, 'openclaw');
        return selected ? [selected.key] : [];
      });
      const currentManifestHash = automationHash(declarations);
      // validate the complete plan before changing any native job.
      for (const job of declarations) effectiveAutomation(job, context);
      automationThreadNames(declarations, 'openclaw');
      const observed = await initialSchedulerRead(
        request,
        options.deferUnavailableGateway ? (options.gateway ?? { unreachable: false }) : undefined,
      );
      if (!observed) {
        if (options.gateway)
          return {
            outcomes: [
              {
                component: 'automations',
                code: 'automation-sync-deferred',
                status: 'deferred',
                message: 'scheduler synchronization',
              },
            ],
            warnings: [],
          };
        const deferred = {
          component: 'automations',
          code: 'automation-sync-deferred',
          message:
            'Automation synchronization is deferred because the Gateway is unavailable; scheduler state was not verified or changed. Retry authorized install or automations sync when the Gateway is available.',
        };
        return {
          outcomes: [{ ...deferred, status: 'skipped' as const }],
          warnings: [deferred],
        };
      }
      const blockedJobs = new Map<string, string>();
      for (const record of initial.records) {
        const native = this.owned(record, observed, context.agentId);
        const declaration = declarations.find(({ id }) => id === record.id);
        // Another SQLite connection may still be inside cron.add. Only its marker
        // appearing in the native inventory proves that the create completed.
        if (declaration && !native && record.pending?.kind === 'create') {
          blockedJobs.set(record.id, 'automation-recovery-required');
          continue;
        }
        if (declaration?.origin !== 'builtin' && declaration?.payload.kind === 'command') {
          const blocker = this.commandReconcileBlocker(declaration, context, record, native);
          if (blocker) {
            blockedJobs.set(record.id, blocker);
            continue;
          }
        }
        if (declaration && record.retired) throw new AutomationError('automation-retired-id');
        if (!native && record.nativeId && (declaration || record.pending))
          throw new AutomationError('automation-native-job-missing');
        if (!native && !declaration) {
          if (record.pending || !record.nativeId)
            throw new AutomationError('automation-recovery-required');
          if (!isOperatorAutomationGateway(request))
            throw new AutomationError('automation-inspection-incomplete');
        }
        if (declaration && native) {
          const effective = effectiveAutomation(declaration, context);
          if (record.pending && record.hash !== effective.hash)
            throw new AutomationError('automation-pending-content-changed');
          if (
            record.triggerHash === effective.triggerHash &&
            native.schedule.kind === 'at' &&
            native.state.lastRunAtMs &&
            !retainedOneShot(native) &&
            native.state.nextRunAtMs === undefined
          ) {
            throw new AutomationError('automation-one-shot-state-ambiguous');
          }
        }
        if (native?.state.autoDisabled && record.pending)
          throw new AutomationError('automation-native-safety-disabled');
        if (
          record.pending &&
          native &&
          ![record.pending.nativeHash, record.nativeHash].includes(
            pendingNativeHash(record, native),
          )
        ) {
          throw new AutomationError('automation-recovery-diverged');
        }
      }
      for (const native of observed.filter((job) =>
        job.declarationKey?.startsWith(`agent-system:${store.scope}:`),
      )) {
        if (!initial.records.some((record) => record.marker === native.declarationKey))
          throw new AutomationError('automation-ownership-missing');
      }
      const absent = initial.records.filter(
        (record) =>
          !declarations.some(({ id }) => id === record.id) &&
          !this.owned(record, observed, context.agentId),
      );
      if (absent.length) {
        const complete = await listNativeAutomations(request, { requireComplete: true });
        for (const record of absent)
          if (this.owned(record, complete, context.agentId))
            throw new AutomationError('automation-native-snapshot-diverged');
      }
      const assertCurrent = async () => {
        const loaded = await this.dependencies.manifestService.loadForAgentId(
          context.agentId,
          'service',
        );
        if (
          loaded.status !== 'loaded' ||
          loaded.manifest.agent.id !== context.agentId ||
          (await realpath(loaded.scope.workspaceDir)) !== context.workspaceDir ||
          automationHash(applicable(loaded.manifest)) !== currentManifestHash
        )
          throw new AutomationError('automation-manifest-changed');
      };
      await assertCurrent();
      const unavailableModels = await automationModelAuth(
        request,
        context.agentId,
        declarations,
        'reconcile',
      );
      // Recheck scheduler ownership after inventory and model discovery, before any effects.
      const ledger = bindsThread.length ? await store.read() : initial;
      const initialHash = automationHash(ledger);
      const scheduleInputs = (snapshot: typeof ledger) =>
        automationHash(
          snapshot.records.map((record) => ({ ...record, reviewBaseline: undefined })),
        );
      if (bindsThread.length && scheduleInputs(ledger) !== scheduleInputs(initial))
        throw new AutomationError('automation-journal-busy');
      const incompleteThreads = (await this.threads(context, store).read()).records.filter(
        (record) => record.phase !== 'ready' || record.settingsUpdate,
      );
      const skipped = new Set(
        declarations
          .filter(
            (job) =>
              unavailableModels.has(job.id) &&
              !ledger.records.some(({ id }) => id === job.id) &&
              !incompleteThreads.some(
                ({ key }) => key === automationThreadSelection(job, 'openclaw')?.key,
              ),
          )
          .map(({ id }) => id),
      );
      await assertCurrent();
      context.threads = await this.threads(context, store).syncSchedules(
        declarations.filter(({ id }) => !skipped.has(id) && !blockedJobs.has(id)),
      );
      await assertCurrent();
      // absence is re-observed at the retirement boundary, never inferred from not-found.
      for (const record of ledger.records.filter(
        (entry) =>
          !entry.retired &&
          !declarations.some(({ id }) => id === entry.id) &&
          !this.owned(entry, observed, context.agentId),
      )) {
        const fresh = await listNativeAutomations(request, { requireComplete: true });
        if (this.owned(record, fresh, context.agentId))
          throw new AutomationError('automation-native-snapshot-diverged');
        await assertCurrent();
        record.removed = true;
        record.retired = {
          atMs: (this.dependencies.now ?? Date.now)(),
          reason: 'native-job-absent',
        };
        await store.write(ledger);
        outcomes.push({
          component: 'automations',
          stepId: record.id,
          ...this.reporting(record.id, context),
          code: 'automation-retired',
          status: 'updated',
          message: `Automation ${record.id} is retired; historical ownership evidence is retained.`,
        });
      }
      for (const job of declarations) {
        const blocker = blockedJobs.get(job.id);
        if (blocker) {
          const finding = {
            component: 'automations',
            stepId: job.id,
            ...this.reporting(
              job.id,
              context,
              observed.find(({ declarationKey }) => declarationKey === store.marker(job.id))?.name,
              job,
            ),
            code: blocker,
            message: `This job was left unchanged (${blocker}); other jobs can still synchronize.`,
          };
          outcomes.push({ ...finding, status: 'skipped' });
          warnings.push(finding);
          continue;
        }
        if (skipped.has(job.id)) {
          outcomes.push({
            ...automationModelSkipped(job.id, unavailableModels.get(job.id)!),
            ...this.reporting(job.id, context, undefined, job),
          });
          continue;
        }
        if (unavailableModels.has(job.id) && unavailableModels.get(job.id) !== 'unresolved')
          throw new AutomationError(automationModelUnavailableCode(unavailableModels.get(job.id)!));
        let pickup:
          | Awaited<ReturnType<NonNullable<AutomationServiceDependencies['pickup']>['prepare']>>
          | undefined;
        try {
          pickup =
            job.id === issuePickupAutomationId && job.enabled
              ? await this.dependencies.pickup?.prepare(manifest, context.workspaceDir)
              : undefined;
        } catch (error) {
          const code =
            error instanceof GitHubWorkEventClientError ? error.code : issuePickupErrorCode(error);
          const diagnostic = {
            component: 'automations',
            stepId: job.id,
            code,
            message: `Issue pickup configuration could not be prepared (${code}); other automations continue.`,
          };
          outcomes.push({ ...diagnostic, status: 'skipped' });
          warnings.push(diagnostic);
          continue;
        }
        if (job.id === issuePickupAutomationId && job.enabled && !pickup)
          throw new AutomationError('issue-pickup-activation-required');
        const selection = automationThreadSelection(job, 'openclaw');
        await store.withLock(selection ? [selection.key] : [], async () => {
          if (selection) {
            const expected = ledger.records.find(({ id }) => id === job.id);
            if (
              automationHash((await store.record(job.id)) ?? null) !==
              automationHash(expected ?? null)
            )
              throw new AutomationError('automation-journal-busy');
            if (selection.managed) {
              const [binding] = (
                await store.agentStorage.read({
                  automationThreads: { scope: store.scope, id: selection.key },
                })
              ).automationThreads;
              if (
                !binding ||
                binding.phase !== 'ready' ||
                binding.nativeId !== context.threads?.get(job.id)?.id
              )
                throw new AutomationError('automation-thread-ownership-invalid');
            }
          }
          const effective = effectiveAutomation(job, context);
          let record = ledger.records.find(({ id }) => id === job.id);
          const newRecord = !record;
          if (!record) {
            record = {
              id: job.id,
              marker: store.marker(job.id),
              hash: effective.hash,
              triggerHash: effective.triggerHash,
              generation: 1,
              anchorMs: (this.dependencies.now ?? Date.now)(),
              removed: false,
            };
            ledger.records.push(record);
          }
          let native = this.owned(record, observed, context.agentId);
          let created = false;
          if (native?.state.autoDisabled && !record.pending) {
            const finding = {
              component: 'automations',
              stepId: job.id,
              ...this.reporting(job.id, context, native.name, job),
              code: 'automation-native-safety-disabled',
              message: 'OpenClaw safety-disabled this job. Other jobs can still synchronize.',
            };
            outcomes.push({ ...finding, status: 'skipped' });
            warnings.push(finding);
            return;
          }
          if (record.pending) {
            if (!native && record.pending.kind !== 'create')
              throw new AutomationError('automation-recovery-required');
            if (native && pendingNativeHash(record, native) === record.pending.nativeHash) {
              record.nativeId = native.id;
              record.nativeHash = nativeAutomationHash(native);
              delete record.pending;
              await store.write(ledger);
            }
            if (record.hash !== effective.hash)
              throw new AutomationError('automation-pending-content-changed');
          }
          const triggerChanged = record.triggerHash !== effective.triggerHash;
          if (triggerChanged) {
            record.anchorMs = (this.dependencies.now ?? Date.now)();
            record.generation += 1;
            record.triggerHash = effective.triggerHash;
          }
          const previousCommand = record.installedCommand;
          record.hash = effective.hash;
          const desired = projectAutomation(job, record, context, native);
          if (
            native &&
            automationHash(native.schedule) === automationHash(desired.schedule) &&
            retainedOneShot(native)
          )
            desired.enabled = false;
          if (
            native &&
            automationHash(native.schedule) === automationHash(desired.schedule) &&
            native.schedule.kind === 'at' &&
            native.state.lastRunAtMs &&
            !retainedOneShot(native) &&
            native.state.nextRunAtMs === undefined
          )
            throw new AutomationError('automation-one-shot-state-ambiguous');
          if (!native) {
            await assertCurrent();
            const disabled = { ...desired, enabled: false };
            record.pending = { kind: 'create', nativeHash: nativeAutomationHash(disabled) };
            await store.write(ledger);
            let result: Record<string, unknown>;
            try {
              result = await request('cron.add', disabled);
            } catch (error) {
              // A transport receipt proving the request never left this process makes
              // the job eligible for another create. An uncertain send keeps its marker.
              if (
                error instanceof AutomationError &&
                error.diagnostic?.method === 'cron.add' &&
                error.diagnostic.requestDispatched === false
              ) {
                if (newRecord) ledger.records = ledger.records.filter((entry) => entry !== record);
                else delete record.pending;
                await store.write(ledger);
                throw error;
              }
              if (
                newRecord &&
                job.payload.kind === 'prompt' &&
                error instanceof AutomationError &&
                error.diagnostic?.method === 'cron.add' &&
                error.diagnostic.category === 'rejected' &&
                error.diagnostic.gatewayCode === 'INVALID_REQUEST' &&
                error.diagnostic.reason === 'model-auth-missing'
              ) {
                // Only this confirmed pre-create rejection can discard our new
                // pending scheduler receipt. Preserve any created conversation.
                ledger.records = ledger.records.filter((entry) => entry !== record);
                await store.write(ledger);
                automationCompatibilityDiagnostic('automation-scheduled-auth', {
                  source: 'cron.add',
                  reason: 'missing-auth',
                });
                outcomes.push({
                  ...automationModelSkipped(job.id, 'missing-auth'),
                  ...this.reporting(job.id, context, undefined, job),
                });
                return;
              }
              throw error;
            }
            const added = nativeAutomation(result.job ?? result);
            const readback = nativeAutomation(await request('cron.get', { id: added.id }));
            created = true;
            if (
              readback.declarationKey !== record.marker ||
              readback.agentId !== context.agentId ||
              nativeAutomationHash(readback) !== record.pending.nativeHash
            )
              throw new AutomationError('automation-readback-diverged');
            record.nativeId = readback.id;
            record.nativeHash = record.pending.nativeHash;
            delete record.pending;
            await store.write(ledger);
            native = readback;
          }
          await assertCurrent();
          const before = nativeAutomation(await request('cron.get', { id: native.id }));
          if (before.configRevision !== native.configRevision)
            throw new AutomationError('automation-native-snapshot-diverged');
          if (before.state.autoDisabled)
            throw new AutomationError('automation-native-safety-disabled');
          if (
            automationHash(before.schedule) === automationHash(desired.schedule) &&
            retainedOneShot(before)
          )
            desired.enabled = false;
          const activationAt = (this.dependencies.now ?? Date.now)();
          const patch = automationPatch(before, desired);
          const changed = Object.keys(patch).length > 0;
          if (changed)
            native = await this.update(
              request,
              store,
              ledger,
              record,
              before,
              patch,
              nativeAutomationHash(desired),
            );
          if (
            job.id === reviewAutomationId &&
            native.enabled &&
            typeof manifest.github?.username === 'string'
          ) {
            record.reviewBaseline = reviewBaseline(
              manifest.github.username,
              before.enabled ? record.reviewBaseline : undefined,
              activationAt,
              before.enabled ? 'upgrade' : 'activation',
            );
          }
          record.nativeHash = nativeAutomationHash(native);
          record.projectionTimezone = context.timezone;
          record.removed = false;
          if (job.origin !== 'builtin' && job.payload.kind === 'command') {
            const reportTarget = this.commandReportTarget(job, native, context, store.scope);
            record.installedCommand = {
              hash: record.hash,
              ...(reportTarget && { reportSessionKey: reportTarget.sessionKey }),
              run: job.payload.run,
              timeoutSeconds: job.timeoutSeconds ?? 1800,
            };
          } else {
            delete record.installedCommand;
          }
          if (job.origin !== 'builtin' && job.payload.kind === 'prompt')
            record.installedPrompt = { hash: record.hash, text: job.payload.prompt };
          else delete record.installedPrompt;
          const commandRestored =
            record.installedCommand !== undefined && previousCommand?.hash !== record.hash;
          if (retainedOneShot(native))
            record.completion = String(native.state.lastRunStatus ?? native.state.lastStatus);
          delete record.pending;
          if (changed || initialHash !== automationHash(ledger)) await store.write(ledger);
          if (pickup)
            await this.dependencies.pickup!.activate(
              manifest,
              pickup.enrollment.id,
              native.id,
              pickup.nativeId,
            );
          const thread = context.threads?.get(job.id);
          outcomes.push({
            component: 'automations',
            stepId: job.id,
            ...this.reporting(job.id, context, native.name, job),
            code: thread?.settingsCode
              ? 'automation-chat-settings-deferred'
              : 'automation-synchronized',
            status: created
              ? 'created'
              : changed || commandRestored || thread?.settingsChanged
                ? 'updated'
                : 'unchanged',
            message: thread?.settingsCode
              ? `Schedule synchronized; chat settings deferred (${thread.settingsCode}). Run Install again when the chat is idle and the runtime is available.`
              : commandRestored && !created && !changed
                ? 'installed command data restored; native job unchanged'
                : `Automation ${job.id} is synchronized (${context.threads?.get(job.id)?.outcome ?? 'independent'}${context.threads?.has(job.id) ? ': ' + context.threads.get(job.id)!.id : ''}).`,
          });
        });
      }
      for (const record of ledger.records.filter(
        (entry) => !declarations.some(({ id }) => id === entry.id),
      )) {
        await assertCurrent();
        if (record.retired) {
          if (
            !this.retirementConfirmationExpired(record.retired.atMs) &&
            !outcomes.some(({ stepId }) => stepId === record.id)
          )
            outcomes.push({
              component: 'automations',
              stepId: record.id,
              ...this.reporting(record.id, context),
              code: 'automation-retired',
              status: 'unchanged',
              message: `Automation ${record.id} remains retired.`,
            });
          continue;
        }
        const native = this.owned(record, observed, context.agentId);
        if (!native) throw new AutomationError('automation-recovery-required');
        const before = nativeAutomation(await request('cron.get', { id: native.id }));
        if (before.configRevision !== native.configRevision)
          throw new AutomationError('automation-native-snapshot-diverged');
        if (before.enabled)
          await this.update(
            request,
            store,
            ledger,
            record,
            before,
            { enabled: false },
            nativeAutomationHash({ ...before, enabled: false }),
          );
        if (!record.removed || record.pending) {
          record.removed = true;
          record.nativeId = before.id;
          record.nativeHash = nativeAutomationHash({ ...before, enabled: false });
          delete record.pending;
          await store.write(ledger);
        }
        outcomes.push({
          component: 'automations',
          stepId: record.id,
          ...this.reporting(record.id, context, before.name),
          code: 'automation-disabled-retained',
          status: before.enabled ? 'updated' : 'unchanged',
          message: `Automation ${record.id} is disabled; ownership and native history are retained.`,
        });
      }
      return { outcomes, warnings };
    } catch (error) {
      const pickupCode = issuePickupErrorCode(error);
      const code =
        error instanceof AutomationError
          ? error.code
          : pickupCode.startsWith('issue-pickup-') &&
              pickupCode !== 'issue-pickup-observation-unavailable'
            ? pickupCode
            : 'automation-reconcile-failed';
      throw new AgentSystemLifecycleError(
        'automations',
        code,
        `Automation reconciliation stopped (${code}).`,
        error instanceof AutomationError ? { cause: error } : undefined,
        undefined,
        undefined,
        { outcomes, warnings, unattempted: [{ component: 'automations' }] },
      );
    }
  }

  private commandReconcileBlocker(
    job: ResolvedAutomation,
    context: AutomationProjectionContext,
    record: AutomationRecord,
    native: NativeAutomation | undefined,
  ): string | undefined {
    if (record.retired) return 'automation-retired-id';
    if (!native && record.nativeId) return 'automation-native-job-missing';
    if (native?.state.autoDisabled) return 'automation-native-safety-disabled';
    if (!record.pending) return undefined;
    if (record.hash !== effectiveAutomation(job, context).hash)
      return 'automation-pending-content-changed';
    if (
      native &&
      ![record.pending.nativeHash, record.nativeHash].includes(pendingNativeHash(record, native))
    )
      return 'automation-recovery-diverged';
    return undefined;
  }

  private retirementConfirmationExpired(atMs: number): boolean {
    return (this.dependencies.now ?? Date.now)() - atMs >= retirementConfirmationWindowMs;
  }

  private async update(
    request: AutomationGateway,
    store: AutomationStore,
    ledger: AutomationLedger,
    record: AutomationRecord,
    before: NativeAutomation,
    patch: Record<string, unknown>,
    expectedHash: string,
  ): Promise<NativeAutomation> {
    const outputMaxBytes = (patch.payload as Record<string, unknown> | undefined)?.outputMaxBytes;
    // preserve admission only when both receipts prove that capture is the sole change.
    const outputLimitOnly =
      before.payload.kind === 'command' &&
      typeof outputMaxBytes === 'number' &&
      outputMaxBytes !== before.payload.outputMaxBytes &&
      nativeAutomationHash(before) === record.nativeHash &&
      nativeAutomationHash({ ...before, payload: { ...before.payload, outputMaxBytes } }) ===
        expectedHash;
    record.pending = {
      kind: 'update',
      nativeHash: expectedHash,
      ...(outputLimitOnly ? { outputLimitOnly: true } : {}),
    };
    await store.write(ledger);
    await request('cron.update', {
      id: before.id,
      expectedConfigRevision: before.configRevision,
      patch,
    });
    const after = nativeAutomation(await request('cron.get', { id: before.id }));
    if (nativeAutomationHash(after) !== expectedHash)
      throw new AutomationError('automation-readback-diverged');
    record.nativeHash = expectedHash;
    delete record.pending;
    await store.write(ledger);
    return after;
  }

  async assertReportCurrent(report: AutomationReportRecord) {
    const loaded = await this.dependencies.manifestService.loadForAgentId(
      report.target.agentId,
      'service',
    );
    if (
      loaded.status !== 'loaded' ||
      loaded.manifest.agent.id !== report.target.agentId ||
      (await realpath(loaded.scope.workspaceDir)) !== report.target.workspaceDir
    )
      throw new AutomationError('automation-report-declaration-changed');
    const { context, store } = await this.scope(loaded.manifest, loaded.scope.workspaceDir);
    const job = openclawIntakeJobs(loaded.manifest).find((entry) => entry.id === report.input.id);
    const record = await store.record(report.input.id);
    if (
      store.scope !== report.target.scope ||
      !record ||
      record.hash !== report.hash ||
      record.retired ||
      record.removed ||
      record.pending
    )
      throw new AutomationError('automation-report-declaration-changed');
    const installed = record.installedCommand;
    if (installed?.hash === report.hash && installed.reportSessionKey === report.target.sessionKey)
      return;
    if (
      !installed &&
      report.input.presentation?.kind === 'diagnostic' &&
      report.input.presentation.code === 'automation-installed-command-missing'
    ) {
      const target = await this.startupFailureTarget(
        loaded.manifest,
        loaded.scope.workspaceDir,
        report.input.id,
        report.hash,
      );
      if (target?.sessionKey === report.target.sessionKey) return;
    }
    if (
      !job?.enabled ||
      !job.runtimes.includes('openclaw') ||
      job.payload.kind !== 'command' ||
      effectiveAutomation(job, context).hash !== report.hash
    )
      throw new AutomationError('automation-report-declaration-changed');
  }

  /** use the retained reporting credential and existing settings journal, never operator auth. */
  async selectReportSettings(report: AutomationReportRecord, request: DispatchRequest) {
    await this.assertReportCurrent(report);
    if (!report.target.model && !report.target.effort) return;
    if (!report.target.sessionId) throw new AutomationError('automation-report-target-unavailable');
    const loaded = await this.dependencies.manifestService.loadForAgentId(
      report.target.agentId,
      'service',
    );
    if (loaded.status !== 'loaded')
      throw new AutomationError('automation-report-declaration-changed');
    const { context, store } = await this.scope(loaded.manifest, loaded.scope.workspaceDir);
    const job = openclawIntakeJobs(loaded.manifest).find(({ id }) => id === report.input.id);
    if (!job || effectiveAutomation(job, context).hash !== report.hash)
      throw new AutomationError('automation-report-declaration-changed');
    const threads = this.threads(context, store, async (method, params) => {
      assertPrivateStateLocksHeld();
      const result = await request(method, params);
      assertPrivateStateLocksHeld();
      if (!nativeObject(result)) throw new AutomationError('automation-thread-response-invalid');
      return result;
    });
    const lookup = threads.adapter.lookup;
    threads.adapter.lookup = async (id) => {
      const native = await lookup(id);
      if (
        native &&
        (native.id !== report.target.sessionKey || native.incarnation !== report.target.sessionId)
      )
        throw new AutomationError('automation-report-target-unavailable');
      return native;
    };
    const targets = await threads.resolve([job]);
    if (targets.get(job.id)?.id !== report.target.sessionKey)
      throw new AutomationError('automation-report-target-unavailable');
    await this.assertReportCurrent(report);
    await threads.selectSettings([job]);
  }

  async startupFailureTarget(
    manifest: AgentManifest,
    workspaceDir: string,
    id: string,
    hash: string,
  ): Promise<AutomationReportTarget | undefined> {
    const { context, record, native } = await this.resolveOwned(manifest, workspaceDir, id);
    const installed = record.installedCommand;
    if (
      record.hash !== hash ||
      (installed !== undefined && installed.hash !== hash) ||
      record.pending ||
      record.removed ||
      record.retired ||
      native.payload.kind !== 'command' ||
      nativeAutomationHash(native) !== record.nativeHash ||
      typeof native.sessionTarget !== 'string' ||
      !native.sessionTarget.startsWith('session:') ||
      (installed && native.sessionTarget !== `session:${installed.reportSessionKey}`)
    )
      return undefined;
    const { store } = await this.scope(manifest, workspaceDir);
    return {
      agentId: context.agentId,
      workspaceDir: context.workspaceDir,
      scope: store.scope,
      sessionKey: native.sessionTarget.slice(8),
    };
  }

  async admit(manifest: AgentManifest, workspaceDir: string, id: string, hash: string) {
    const { context, store } = await this.scope(manifest, workspaceDir);
    const job = openclawIntakeJobs(manifest).find((entry) => entry.id === id);
    // a migration can advance old -> pending -> committed while native state is read.
    // re-read custody before using the observation; retries never mutate or replay an update.
    for (let attempt = 0; attempt < 3; attempt++) {
      const record = await store.record(id);
      const outputLimitOnly =
        record?.pending?.kind === 'update' && record.pending.outputLimitOnly === true;
      if (!record?.nativeId)
        throw new AutomationError('automation-execution-stale-registration-missing');
      if (record.retired || record.removed) throw new AutomationError('automation-run-disabled');
      if (record.pending && !outputLimitOnly)
        throw new AutomationError('automation-recovery-required');
      if (record.hash !== hash) throw new AutomationError('automation-execution-stale-launch-hash');
      if (!this.dependencies.request)
        throw new AutomationError('automation-observation-unavailable');
      const native = nativeAutomation(
        await this.dependencies.request('cron.get', { id: record.nativeId }),
      );
      const fresh = await store.record(id);
      if (automationHash(fresh ?? null) !== automationHash(record)) continue;
      const nativeHash = nativeAutomationHash(native);
      if (
        native.id !== record.nativeId ||
        native.declarationKey !== record.marker ||
        native.agentId !== context.agentId ||
        !native.enabled ||
        native.state.autoDisabled ||
        (nativeHash !== record.nativeHash &&
          (!outputLimitOnly || nativeHash !== record.pending!.nativeHash))
      )
        throw new AutomationError('automation-execution-drift');
      if (!job) throw new AutomationError('automation-declaration-removed');
      const installed =
        record.installedCommand?.hash === hash ? record.installedCommand : undefined;
      if (retainedOneShot(native)) throw new AutomationError('automation-run-disabled');
      if (installed && native.payload.kind === 'command') {
        const matching = effectiveAutomation(job, context).hash === hash ? job : undefined;
        return {
          native,
          command: { ...installed.run, timeoutSeconds: installed.timeoutSeconds },
          displayName: matching?.displayName,
          configurationDrift:
            automationReconciliationState(job, context, record, native) === 'drift',
          context,
          reportTarget: matching
            ? this.commandReportTarget(matching, native, context, store.scope)
            : installed.reportSessionKey &&
                native.sessionTarget === `session:${installed.reportSessionKey}`
              ? {
                  sessionKey: installed.reportSessionKey,
                  agentId: context.agentId,
                  workspaceDir: context.workspaceDir,
                  scope: store.scope,
                }
              : undefined,
        };
      }
      if (!job?.enabled || !job.runtimes.includes('openclaw') || job.payload.kind !== 'command')
        throw new AutomationError('automation-execution-stale');
      if (!commandConfigurationMatches(job, context, native, hash))
        throw new AutomationError('automation-installed-command-missing');
      return {
        native,
        command: { ...job.payload.run, timeoutSeconds: job.timeoutSeconds ?? 1800 },
        displayName: job.displayName,
        configurationDrift: false,
        context,
        reportTarget: this.commandReportTarget(job, native, context, store.scope),
      };
    }
    throw new AutomationError('automation-execution-stale-registration-changed');
  }

  private commandReportTarget(
    job: ResolvedAutomation,
    native: NativeAutomation,
    context: AutomationProjectionContext,
    scope: string,
  ): AutomationReportTarget | undefined {
    const selection = automationThreadSelection(job, 'openclaw');
    return selection &&
      typeof native.sessionTarget === 'string' &&
      native.sessionTarget.startsWith('session:')
      ? {
          sessionKey: native.sessionTarget.slice(8),
          agentId: context.agentId,
          workspaceDir: context.workspaceDir,
          scope,
          ...(job.overrides.openclaw?.model ? { model: job.overrides.openclaw.model } : {}),
          ...(job.overrides.openclaw?.effort ? { effort: job.overrides.openclaw.effort } : {}),
        }
      : undefined;
  }
}
