import type { PrivateStateContention } from '../../core/private-state-file-lock.ts';
import type { PrivateStateLockGuard } from '../../core/private-state-lock-context.ts';
import { ownsNotificationReset } from '../notification-reset-state.ts';
import withWorkflowLock from './workflow-lock.ts';
import type { BoundStorage } from './storage-lifecycle.ts';
import type { DispatchRecord, DispatchState } from '../tasks/dispatch/codex-dispatch-state.ts';
import type { OpenClawDispatchRecord } from '../tasks/dispatch/openclaw-dispatch-state.ts';

export type DispatchEnvelope = Omit<DispatchState, 'records' | 'isolatedRecords'> & {
  records: (DispatchRecord | OpenClawDispatchRecord)[];
};

export type DiscoveryCheckpoint = {
  scope: string;
  resetGeneration?: string;
  revision?: number;
  pending: boolean;
  cycleAt: number;
  sources: number;
  timings: NonNullable<DispatchEnvelope['discoveryTimings']>;
};

// OpenClaw keeps its pickup journal under the intake root, independently of issue dispatch.
export const pickupDispatchScope = (scope: string) => 'pickup:' + scope;

export function sqliteDispatchPersistence(agent: BoundStorage['agent'], scope: string) {
  return {
    storageScope: scope,
    lockPath: agent.workflowLockPath('dispatch', scope),
    agentStorage: agent,
    changeRecord: (
      journalScope: string,
      id: string,
      caller: string | undefined,
      change: (current: DispatchEnvelope) => DispatchEnvelope['records'][number],
    ) => agent.changeDispatchRecord(scope, journalScope, id, caller, change),
    registerOccurrence: (
      expected: Pick<DispatchEnvelope, 'scope' | 'resetGeneration' | 'openclawOccurrence'>,
      occurrence: NonNullable<DispatchEnvelope['openclawOccurrence']>,
    ) => agent.registerDispatchOccurrence(scope, expected, occurrence),
    read: (lifecycleId?: string) => agent.readDispatch(scope, lifecycleId),
    saveDiscovery: (checkpoint: DiscoveryCheckpoint) => agent.saveDiscovery(scope, checkpoint),
    readThread: (threadId: string) => agent.readDispatchThread(scope, threadId),
    checkpoint<T>(
      journalScope: string,
      change: (current: DispatchEnvelope) => { state?: DispatchEnvelope; result: T },
      lifecycleId?: string,
    ) {
      return agent.changeDispatch(
        scope,
        journalScope,
        ownsNotificationReset(journalScope, agent),
        change,
        lifecycleId,
      );
    },
    save(state: DispatchEnvelope, expected: DispatchEnvelope) {
      return agent.saveDispatch(
        scope,
        state,
        expected,
        ownsNotificationReset(expected.scope, agent),
      );
    },
  };
}

// Reset and native dispatch share this lease while choosing and checkpointing effects.
export function withDispatchLock<T>(
  path: string,
  runtime: 'codex' | 'openclaw',
  operation: PrivateStateContention['operation'],
  wait: boolean,
  signal: AbortSignal | undefined,
  run: (guard: PrivateStateLockGuard) => Promise<T>,
) {
  return withWorkflowLock(path, runtime + ' issue dispatch', run, {
    contention: {
      category: 'dispatch',
      operation,
      // Absorb brief poll collisions without spending the full action wait budget.
      timeoutMs: wait ? 10_000 : 2_000,
      retryMs: 250,
      signal,
    },
  });
}
