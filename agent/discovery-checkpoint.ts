import feedbackDiscoveryOwner from './tasks/feedback/feedback-discovery-owner.ts';

/** Apply a scan only to its original owner in the same reset generation. */
export default async function discoveryCheckpoint<R extends { id: string; feedback?: unknown }>(
  store: {
    checkpointFeedback(
      id: string,
      generation: string | undefined,
      change: (record: R | undefined) => void,
      signal?: AbortSignal,
    ): Promise<void>;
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
  await store.checkpointFeedback(
    scan.id,
    scan.resetGeneration,
    (record) => {
      if (!record || feedbackDiscoveryOwner(record) !== scan.before)
        throw new Error('discovery-checkpoint-changed');
      record.feedback = structuredClone(scan.feedback);
    },
    signal,
  );
}
