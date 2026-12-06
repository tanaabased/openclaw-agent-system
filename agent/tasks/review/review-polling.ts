import { automationHash } from '../../automation-hash.ts';
import type { DispatchRecord } from '../dispatch/codex-dispatch-state.ts';
import type DispatchStore from '../dispatch/dispatch-state.ts';
import type { DispatchState, SharedDispatchRecord } from '../dispatch/dispatch-state.ts';
import type { OpenClawDispatchRecord } from '../dispatch/openclaw-dispatch-state.ts';

export type Locked<R extends SharedDispatchRecord> = {
  state: DispatchState<R>;
  record: R;
  save(): Promise<void>;
  signal: AbortSignal;
};
type Step<T> = T | (() => Promise<Step<T>>);
export type Poll<R extends SharedDispatchRecord> = <T, Observation>(
  read: () => Promise<Observation>,
  apply: (locked: Locked<R>, observed: Observation, poll: Poll<R>) => Promise<Step<T>>,
) => Promise<Step<T>>;

type ReviewRecord = DispatchRecord | OpenClawDispatchRecord;

function reviewVersion(record: ReviewRecord) {
  return automationHash([
    record.reviewAdmission,
    record.reset,
    record.retirement,
    record.supersededBy,
    record.cleanupPending,
    record.sourceThreadId,
    record.threadId,
    record.createdAt,
    record.request,
    record.worktree,
    'project' in record && record.project,
    'sessionCreation' in record && record.sessionCreation,
    'nativeTurns' in record && record.nativeTurns,
    'reviewInput' in record && record.reviewInput,
    'denial' in record && record.denial,
    'creationFailure' in record && record.creationFailure,
    record.reviewObservation,
    record.reviewPublication,
    record.context,
    record.routingInstructions,
    record.manifestDigest,
    // OpenClaw reads and replaces the review's feedback as part of the poll.
    'sessionCreation' in record && record.feedback,
  ]);
}

/** Observe without the dispatch lease, then apply to the same current owner under the lease. */
export default function reviewCandidates<R extends ReviewRecord, T, F>(
  journal: DispatchStore<R>,
  scope: Omit<Locked<R>, 'record'>,
  candidates: Iterable<R>,
  options: {
    retainLease?: boolean;
    fresh(signal: AbortSignal, state: DispatchState<R>): Promise<void>;
    visit(locked: Locked<R>, poll: Poll<R>): Promise<Step<T> | undefined>;
    onError(record: R, error: unknown): void;
    finish(): F;
  },
) {
  const { fresh, visit, onError, finish } = options;
  const withCurrent = <V>(
    id: string,
    expected: string,
    action: (locked: Locked<R>) => Promise<V>,
  ) =>
    journal.exclusive(async (state, save, signal) => {
      if (state.resetGeneration !== scope.state.resetGeneration)
        throw new Error('notification-reset-stale-operation');
      const record = state.records.find((r) => r.id === id);
      if (!record || reviewVersion(record) !== expected) throw new Error('review-owner-changed');
      await fresh(signal, state);
      return action({ state, record, save, signal });
    });
  const pollFrom =
    (locked: Locked<R>): Poll<R> =>
    async (read, apply) => {
      const expected = reviewVersion(locked.record);
      return async () => {
        const observed = await read();
        return withCurrent(locked.record.id, expected, (current) =>
          apply(current, observed, pollFrom(current)),
        );
      };
    };
  const pollUnderLease =
    (locked: Locked<R>): Poll<R> =>
    async (read, apply) =>
      apply(locked, await read(), pollUnderLease(locked));
  return async () => {
    for (const record of candidates) {
      try {
        const visitCurrent = (locked: Locked<R>) => visit(locked, pollFrom(locked));
        let result: Step<T> | undefined;
        if (options.retainLease) {
          const locked = { ...scope, record };
          await fresh(scope.signal, scope.state);
          result = await visit(locked, pollUnderLease(locked));
        } else {
          result = await withCurrent(record.id, reviewVersion(record), visitCurrent);
        }
        while (typeof result === 'function') result = await (result as () => Promise<Step<T>>)();
        if (result !== undefined) return result;
      } catch (error) {
        scope.signal.throwIfAborted();
        onError(record, error);
      }
    }
    return finish();
  };
}
