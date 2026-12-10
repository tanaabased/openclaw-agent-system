import feedbackDiscoveryOwner from './tasks/feedback/feedback-discovery-owner.ts';

/** Apply a scan only to its original owner in the same reset generation. */
export default async function discoveryCheckpoint<R extends { id: string; feedback?: unknown }>(
  store: {
    checkpoint<T>(
      generation: string | undefined,
      change: (state: { records: R[] }) => T,
      signal?: AbortSignal,
    ): Promise<T>;
  },
  scan: {
    id: string;
    before: string;
    feedback: NonNullable<R['feedback']>;
    resetGeneration: string | undefined;
  },
  assertCurrent?: () => Promise<void>,
  signal?: AbortSignal,
) {
  await assertCurrent?.();
  await store.checkpoint(
    scan.resetGeneration,
    (state) => {
      const record = state.records.find((entry) => entry.id === scan.id);
      if (!record || feedbackDiscoveryOwner(record) !== scan.before)
        throw new Error('discovery-checkpoint-changed');
      record.feedback = structuredClone(scan.feedback);
    },
    signal,
  );
}
