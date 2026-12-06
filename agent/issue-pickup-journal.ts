import { isDeepStrictEqual } from 'node:util';
import { stateSnapshotConflictCode } from '../core/merge-state-snapshot.ts';
import issuePickupCapacity, { pickupIssueKey } from './issue-pickup-capacity.ts';
import type { IssuePickupState } from './issue-pickup-state.ts';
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
      .map((record) => [record.issueKey, record.projectWork?.pickup?.assignmentNodeId] as const),
  });
  let expected: ReturnType<typeof observation>;
  const verify = (current: DispatchState<R>, proposed?: IssuePickupState) => {
    if (expected.generation !== current.resetGeneration)
      throw new Error('notification-reset-stale-operation');
    const live = observation(current);
    const relevant = new Set<string>();
    for (const pickup of [expected.pickup, proposed]) {
      if (!pickup) continue;
      for (const operation of pickup.operations) {
        if (operation.selected)
          relevant.add(
            pickupIssueKey(
              pickup,
              operation.selected.nodeId,
              operation.enrollment?.repositoryNodeId,
            ),
          );
        for (const candidate of operation.candidates)
          relevant.add(pickupIssueKey(pickup, candidate.nodeId, candidate.repositoryNodeId));
      }
    }
    const custody = (snapshot: typeof expected) => ({
      isolated: snapshot.isolated.filter((key) => relevant.has(key)).sort(),
      managed: snapshot.managed.filter(([key]) => relevant.has(key)),
    });
    // Unrelated records matter to capacity only when they actually reserve a slot.
    if (
      expected.occupied !== live.occupied ||
      expected.isolated.length !== live.isolated.length ||
      !isDeepStrictEqual(expected.pickup, live.pickup) ||
      !isDeepStrictEqual(custody(expected), custody(live))
    )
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
      verify(await journal.read(), state.issuePickup);
      return result;
    },
    { reconcile: (_before, proposed, current) => verify(current, proposed.issuePickup) },
  );
}
