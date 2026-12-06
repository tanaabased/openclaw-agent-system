import { isDeepStrictEqual } from 'node:util';
import type DispatchStore from '../dispatch/dispatch-state.ts';
import type { DispatchState, SharedDispatchRecord } from '../dispatch/dispatch-state.ts';

/** Keep the target and reset generation stable while the provider supplies admission evidence. */
export default async function manualReviewLaunch<R extends SharedDispatchRecord, Evidence, T>(
  journal: DispatchStore<R>,
  select: (state: DispatchState<R>) => R | undefined,
  observe: () => Promise<Evidence>,
  commit: (
    evidence: Evidence,
    existing: R | undefined,
    state: DispatchState<R>,
    save: () => Promise<void>,
    signal: AbortSignal,
  ) => Promise<T>,
) {
  const before = await journal.readManaged();
  const previous = select(before);
  const evidence = await observe();
  return journal.exclusive(async (state, save, signal) => {
    if (before.resetGeneration !== state.resetGeneration)
      throw new Error('notification-reset-stale-operation');
    const existing = select(state);
    if (
      existing?.id !== previous?.id ||
      !isDeepStrictEqual(existing?.reviewAdmission, previous?.reviewAdmission) ||
      !isDeepStrictEqual(existing?.retirement, previous?.retirement)
    )
      throw new Error('review-owner-changed');
    return commit(evidence, existing, state, save, signal);
  });
}
