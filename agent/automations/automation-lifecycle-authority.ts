import { createHash } from 'node:crypto';

import type AutomationService from './automation-service.ts';
import type { NotificationScheduler } from './automation-readiness.ts';
import { listNativeAutomations, type AutomationGateway } from './automation-gateway.ts';
import { AutomationError, AutomationVerificationError } from './automation-errors.ts';
import { automationReconciliationState } from './automation-drift.ts';
import { automationHashMatches, nativeAutomationHash } from './automation-projection.ts';
import openclawIntakeJobs from './openclaw-intake-policy.ts';
import type { AgentManifest } from '../../manifest/types.ts';
import type { AgentManifestLoadResult } from '../../manifest/service.ts';

export interface AutomationLifecycleCommandScope {
  loaded: Extract<AgentManifestLoadResult, { status: 'loaded' }>;
  assertActive(): void;
  assertCurrent(): Promise<void>;
}

export interface AutomationLifecycleRun {
  agentId: string;
  workspaceDir: string;
  sessionKey: string;
  sessionId: string;
  runId: string;
  jobId: string;
}

interface RunHookContext extends Partial<AutomationLifecycleRun> {
  trigger?: string;
}

/** Verify the activated declaration without operator credentials or scheduler mutation. */
export async function verifyAutomationLifecycleRun(
  service: Pick<AutomationService, 'scope'>,
  scheduler: NotificationScheduler | undefined,
  manifest: AgentManifest,
  run: AutomationLifecycleRun,
  expectedId?: string,
  request?: AutomationGateway,
  acceptedOccurrence = false,
  useInstalledPrompt = false,
) {
  const { context, store } = await service.scope(manifest, run.workspaceDir);
  const records = await store.recordsForNativeId(run.jobId);
  const record = records[0];
  const declared = openclawIntakeJobs(manifest).find(({ id }) => id === record?.id);
  const installedPrompt =
    useInstalledPrompt &&
    declared?.origin !== 'builtin' &&
    record?.installedPrompt?.hash === record?.hash
      ? record?.installedPrompt?.text
      : undefined;
  if (installedPrompt !== undefined && !declared)
    throw new AutomationError('automation-declaration-removed');
  if (manifest.agent.id !== run.agentId)
    throw new AutomationVerificationError('manifest-agent-mismatch');
  if (context.agentId !== run.agentId)
    throw new AutomationVerificationError('scope-agent-mismatch');
  if (!record) throw new AutomationVerificationError('registration-missing');
  if (records.length !== 1) throw new AutomationVerificationError('registration-ambiguous');
  if (expectedId !== undefined && record.id !== expectedId)
    throw new AutomationVerificationError('automation-id-mismatch');
  if (record.pending) throw new AutomationVerificationError('registration-pending');
  if (record.retired) throw new AutomationVerificationError('registration-retired');
  if (record.removed) throw new AutomationVerificationError('registration-removed');
  if (installedPrompt === undefined) {
    if (!declared) throw new AutomationVerificationError('declaration-missing');
    if (declared.payload.kind !== 'prompt')
      throw new AutomationVerificationError('declaration-not-prompt');
    if (!declared.runtimes.includes('openclaw'))
      throw new AutomationVerificationError('runtime-mismatch');
    if (!acceptedOccurrence && !declared.enabled)
      throw new AutomationVerificationError('declaration-disabled');
    if (
      !(acceptedOccurrence ? [true, false] : [declared.enabled]).some((enabled) =>
        automationHashMatches({ ...declared, enabled }, context, record.hash),
      )
    )
      throw Object.assign(new AutomationVerificationError('declaration-hash-mismatch'), {
        automationId: declared.id,
      });
  }
  if (!record.nativeHash) throw new AutomationVerificationError('native-hash-missing');
  if (!scheduler && !request) throw new AutomationError('automation-observation-unavailable');
  const jobs = scheduler
    ? await scheduler.list({ includeDisabled: true })
    : await listNativeAutomations(request!);
  if (!Array.isArray(jobs)) throw new AutomationError('automation-observation-unavailable');
  const matches = jobs.filter(
    (job) => job?.id === run.jobId || job?.declarationKey === record.marker,
  );
  const native = matches[0];
  if (
    matches.length !== 1 ||
    !native ||
    native.id !== run.jobId ||
    native.declarationKey !== record.marker ||
    native.agentId !== run.agentId ||
    (!acceptedOccurrence && native.enabled !== true) ||
    !(acceptedOccurrence ? [true, false] : [native.enabled]).some(
      (enabled) => nativeAutomationHash({ ...native, enabled }) === record.nativeHash,
    )
  )
    throw new AutomationError('automation-lifecycle-drift');
  return {
    job: declared,
    native,
    installedPrompt,
    configurationDrift:
      useInstalledPrompt &&
      !!declared &&
      automationReconciliationState(declared, context, record, native) === 'drift',
  };
}

/** retain native scheduler facts alongside this instance's native tool-call bindings. */
export default class AutomationLifecycleAuthority {
  readonly #runs = new Map<string, AutomationLifecycleRun>();

  constructor(private readonly logger?: { debug?(message: string): void }) {}

  private trace(stage: string, context: RunHookContext, outcome: string): void {
    if (!this.logger?.debug) return;
    const identity = Object.fromEntries(
      (['runId', 'jobId', 'agentId', 'workspaceDir', 'sessionKey', 'sessionId'] as const).map(
        (key) => [
          key,
          typeof context[key] === 'string' && context[key]
            ? createHash('sha256').update(context[key]).digest('hex').slice(0, 16)
            : null,
        ],
      ),
    );
    this.logger.debug(
      `automation: code=automation-lifecycle-${stage} outcome=${outcome} cron=${context.trigger === 'cron'} identity=${JSON.stringify(identity)}`,
    );
  }

  begin(context: RunHookContext): void {
    if (
      context.trigger !== 'cron' ||
      !context.runId ||
      !context.jobId ||
      !context.agentId ||
      !context.workspaceDir ||
      !context.sessionKey ||
      !context.sessionId
    ) {
      this.trace('begin', context, 'incomplete-or-not-cron');
      return;
    }
    this.#runs.set(context.runId, {
      runId: context.runId,
      jobId: context.jobId,
      agentId: context.agentId,
      workspaceDir: context.workspaceDir,
      sessionKey: context.sessionKey,
      sessionId: context.sessionId,
    });
    this.trace('begin', context, 'stored');
  }

  resolve(
    context: Pick<RunHookContext, 'runId' | 'agentId' | 'sessionKey' | 'sessionId'> & {
      abortSignal?: AbortSignal;
    },
  ) {
    if (!context.runId) {
      this.trace('resolve', context, 'run-id-missing');
      return;
    }
    const stored = this.#runs.get(context.runId);
    this.trace('resolve', context, stored && typeof stored === 'object' ? 'found' : 'missing');
    if (!stored || typeof stored !== 'object') return;
    const run = structuredClone(stored) as AutomationLifecycleRun;
    const assertCurrent = () => {
      if (!context.abortSignal) throw new AutomationError('automation-lifecycle-unverified');
      context.abortSignal.throwIfAborted();
      const current = this.#runs.get(context.runId!);
      if (
        !current ||
        typeof current !== 'object' ||
        (['runId', 'jobId', 'agentId', 'workspaceDir', 'sessionKey', 'sessionId'] as const).some(
          (key) => typeof run[key] !== 'string' || !run[key] || current[key] !== run[key],
        ) ||
        run.runId !== context.runId ||
        context.agentId !== run.agentId ||
        context.sessionKey !== run.sessionKey ||
        context.sessionId !== run.sessionId
      )
        throw new AutomationError('automation-lifecycle-unverified');
    };
    assertCurrent();
    return { run, assertCurrent };
  }

  end(runId: string | undefined): void {
    this.trace('end', { runId }, 'clear');
    if (runId) this.#runs.delete(runId);
  }
}
