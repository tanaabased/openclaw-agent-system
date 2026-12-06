import { automationHash } from '../../automation-hash.ts';
import type DispatchStore from '../dispatch/dispatch-state.ts';
import type { DispatchState, SharedDispatchRecord } from '../dispatch/dispatch-state.ts';
import type observeReview from './review-observation.ts';

type Observation = Awaited<ReturnType<typeof observeReview>>;
type Locked<R extends SharedDispatchRecord> = {
  state: DispatchState<R>;
  record: R;
  save(): Promise<void>;
  signal: AbortSignal;
};
type Poll<R extends SharedDispatchRecord> = <T>(
  read: () => Promise<Observation>,
  apply: (locked: Locked<R>, observed: Observation) => Promise<T>,
) => Promise<T | (() => Promise<T>)>;

/** Visit in order. Only next releases the journal for an observation, at the point it is needed. */
export default function reviewCandidates<R extends SharedDispatchRecord, T, F>(
  journal: DispatchStore<R>,
  scope: Omit<Locked<R>, 'record'>,
  candidates: R[],
  options: {
    operation: string;
    fresh(signal: AbortSignal, state: DispatchState<R>): Promise<void>;
    visit(locked: Locked<R>, poll: Poll<R>): Promise<T | (() => Promise<T>) | undefined>;
    onError(record: R, error: unknown): void;
    finish(): F;
  },
) {
  const { operation, fresh, visit, onError, finish } = options;
  const withCurrent = <V>(
    id: string,
    expected: string,
    action: (locked: Locked<R>) => Promise<V>,
  ) =>
    journal.exclusive(async (state, save, signal) => {
      if (state.resetGeneration !== scope.state.resetGeneration)
        throw new Error('notification-reset-stale-operation');
      const record = state.records.find((r) => r.id === id);
      if (!record || automationHash(record) !== expected) throw new Error('review-owner-changed');
      await fresh(signal, state);
      return action({ state, record, save, signal });
    });
  const run = async () => {
    for (const record of candidates) {
      try {
        const step =
          operation === 'next'
            ? await withCurrent(record.id, automationHash(record), (locked) =>
                visit(locked, async (read, apply) => {
                  // Include any native receipts saved before the CI lookup.
                  const expected = automationHash(locked.record);
                  return async () => {
                    const observed = await read();
                    return withCurrent(record.id, expected, (current) => apply(current, observed));
                  };
                }),
              )
            : await visit({ ...scope, record }, async (read, apply) =>
                apply({ ...scope, record }, await read()),
              );
        const result = typeof step === 'function' ? await (step as () => Promise<T>)() : step;
        if (result !== undefined) return result;
      } catch (error) {
        scope.signal.throwIfAborted();
        onError(record, error);
      }
    }
    return finish();
  };
  return operation === 'next' ? run : run();
}
