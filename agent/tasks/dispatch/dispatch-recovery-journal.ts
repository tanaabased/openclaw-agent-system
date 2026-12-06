import { isDeepStrictEqual } from 'node:util';
import type DispatchStore from './dispatch-state.ts';
import type { DispatchState, SharedDispatchRecord } from './dispatch-state.ts';
import withoutDispatchObservationTimes from './dispatch-observation-times.ts';

/** A preview can inspect native and provider evidence. Applying it checks live custody under the lease. */
export default async function withRecoveryJournal<R extends SharedDispatchRecord, T>(
  store: DispatchStore<R>,
  previewId: string | undefined,
  run: (state: DispatchState<R>, save: () => Promise<void>, signal: AbortSignal) => Promise<T>,
  waitForLock = true,
) {
  if (!previewId) return store.exclusive(run, waitForLock);
  const state = await store.readManaged();
  const key = state.records.find((record) => record.id === previewId)?.issueKey;
  const owners = (snapshot: DispatchState<R>) =>
    snapshot.records
      .filter((record) => record.issueKey === key)
      .map(withoutDispatchObservationTimes);
  const before = structuredClone(owners(state));
  const result = await run(
    state,
    async () => {
      throw new Error('dispatch-recovery-preview-read-only');
    },
    new AbortController().signal,
  );
  const latest = await store.readManaged();
  if (
    state.resetGeneration !== latest.resetGeneration ||
    !isDeepStrictEqual(before, owners(latest))
  )
    throw new Error('dispatch-recovery-stale');
  return result;
}
