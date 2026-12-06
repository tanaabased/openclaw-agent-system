import { isDeepStrictEqual } from 'node:util';
import { stateSnapshotConflictCode } from '../core/merge-state-snapshot.ts';
import issuePickupCapacity from './issue-pickup-capacity.ts';
import type { PickupInput } from './issue-pickup.ts';
import type DispatchStore from './tasks/dispatch/dispatch-state.ts';
import type { DispatchState, SharedDispatchRecord } from './tasks/dispatch/dispatch-state.ts';

/** Candidate discovery checkpoints locally. Selection and unresolved assignments retain custody. */
export default function withPickupJournal<R extends SharedDispatchRecord, T>(
  journal: DispatchStore<R>,
  input: PickupInput,
  occupied: (record: R) => boolean,
  run: (state: DispatchState<R>, save: () => Promise<void>, signal: AbortSignal) => Promise<T>,
) {
  if (input.selection || input.cancel) return journal.exclusive(run);
  const observation = (state: DispatchState<R>) => ({
    generation: state.resetGeneration,
    pickup: state.issuePickup,
    occupied: state.records.filter(occupied).length,
    isolated: state.isolatedRecords?.map((entry) => entry.issueKey) ?? [],
    managed: state.records
      .filter((record) => !record.reset && !record.supersededBy)
      .map((record) => [record.issueKey, record.projectWork?.pickup?.assignmentNodeId]),
  });
  let expected: ReturnType<typeof observation>;
  const verify = (current: DispatchState<R>) => {
    if (expected.generation !== current.resetGeneration)
      throw new Error('notification-reset-stale-operation');
    if (!isDeepStrictEqual(expected, observation(current)))
      throw new Error(stateSnapshotConflictCode);
  };
  return journal.transaction(
    async (state, save, signal) => {
      if (issuePickupCapacity(state.issuePickup)) return journal.exclusive(run);
      expected = structuredClone(observation(state));
      const result = await run(
        state,
        async () => {
          await save();
          expected = structuredClone(observation(state));
        },
        signal,
      );
      // Returning previously captured material can complete without a checkpoint.
      verify(await journal.read());
      return result;
    },
    { reconcile: (_before, _proposed, current) => verify(current) },
  );
}
