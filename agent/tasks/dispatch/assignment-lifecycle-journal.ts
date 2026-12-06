import { isDeepStrictEqual } from 'node:util';
import { stateSnapshotConflictCode } from '../../../core/merge-state-snapshot.ts';
import type DispatchStore from './dispatch-state.ts';
import type { DispatchState, SharedDispatchRecord } from './dispatch-state.ts';

export interface LifecycleJournal {
  watch(id: string): void;
  protect<T>(effect: () => Promise<T>): Promise<T>;
}

/** Poll one owner at a time. A concurrent change to that owner invalidates its evidence. */
export default function withLifecycleJournal<R extends SharedDispatchRecord, T>(
  store: DispatchStore<R>,
  run: (
    state: DispatchState<R>,
    save: () => Promise<void>,
    signal: AbortSignal,
    journal: LifecycleJournal,
  ) => Promise<T>,
  signal?: AbortSignal,
  assertCurrent?: (state: DispatchState<R>) => void | Promise<void>,
) {
  let owner: string | undefined;
  const watched = (state: DispatchState<R>) => {
    const record = state.records.find((entry) => entry.id === owner);
    if (!record) return;
    return [
      record.intakeId,
      record.manualIssue,
      record.reviewAdmission,
      record.sourceThreadId,
      record.threadId,
      record.createdAt,
      record.request,
      record.worktree,
      'project' in record && record.project,
      'sessionCreation' in record && record.sessionCreation,
      'receiptThreadId' in record && record.receiptThreadId,
      record.reset,
      record.supersededBy,
      record.cleanupPending,
      record.retirement && { ...record.retirement, cleanupReportedAt: undefined },
      record.assignmentObservation,
      record.feedbackReactivation,
      record.retirement ? record.nativeInactive : undefined,
      Boolean(record.effective),
    ];
  };
  return store.transaction(
    (state, save, signal, protect) =>
      run(state, save, signal, {
        watch: (id) => {
          owner = id;
        },
        protect,
      }),
    {
      signal,
      async reconcile(before, _proposed, current) {
        await assertCurrent?.(current);
        if (owner && !isDeepStrictEqual(watched(before), watched(current)))
          throw new Error(stateSnapshotConflictCode);
      },
    },
  );
}
