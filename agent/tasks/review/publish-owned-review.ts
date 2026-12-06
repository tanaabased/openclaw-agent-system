import { isDeepStrictEqual } from 'node:util';
import type DispatchStore from '../dispatch/dispatch-state.ts';
import { cardCopyInstructions } from '../../../channels/github/presentation/card.ts';
import reviewPublisher from '../../../channels/github/publication/review-publisher.ts';
import type { GitHubNotificationPolicy } from '../../../channels/github/workflow-policy.ts';
import type { Static } from 'typebox';
import type { reviewRequestSchema } from '../../../tools/dispatch/review-schema.ts';
import { automationHash } from '../../automation-hash.ts';
import redactFeedback from '../feedback/feedback-redaction.ts';
import type { DispatchState, SharedDispatchRecord } from '../dispatch/dispatch-state.ts';
import type GitHubWorkEventClient from '../../../channels/github/provider/work-event-client.ts';
import observeReview from './review-observation.ts';
import { reviewTarget } from './review-context.ts';

/** Observe readiness and receipts unlocked. Serialize draft changes and the provider submission. */
export default async function publishOwnedReview<R extends SharedDispatchRecord>(
  owned: R,
  input: Static<typeof reviewRequestSchema>,
  turnId: string,
  client: Parameters<typeof observeReview>[1] & {
    reviews: Pick<GitHubWorkEventClient['reviews'], 'getReviewComments' | 'listReviews' | 'submit'>;
  },
  policy: GitHubNotificationPolicy,
  fresh: () => Promise<void>,
  save: () => Promise<void>,
  journal: DispatchStore<R>,
  generation: string | undefined,
  verifySubmitter: (state: DispatchState<R>) => Promise<void>,
) {
  const newSubmission =
    input.operation === 'publish' &&
    (!owned.reviewPublication?.attempted ||
      (owned.reviewPublication.receipt && owned.reviewPublication.turnId !== turnId));
  const checkReady = async () => {
    const observed = await observeReview(owned.reviewAdmission!, client, policy, true);
    if (observed.status !== 'ready') throw new Error('review-publication-not-ready');
  };
  if (input.operation === 'publish' && !turnId) throw new Error('review-native-turn-unavailable');
  // Feedback bookkeeping may progress independently; bind reconciliation to this exact
  // reviewer, native session, revision and publication attempt.
  const identity = (record: R) =>
    automationHash([
      record.reviewAdmission,
      record.reviewObservation,
      record.sourceThreadId,
      record.threadId,
      record.createdAt,
      record.request,
      record.worktree,
      record.reset,
      record.retirement,
      record.supersededBy,
      'sessionCreation' in record && record.sessionCreation,
      record.reviewPublication && { ...record.reviewPublication, receipt: undefined },
    ]);
  const expected = identity(owned);
  if (newSubmission) {
    const draft = input.draft;
    if (!draft) throw new Error('review-draft-required');
    return async () => {
      await checkReady();
      return journal.exclusive(async (state, persist) => {
        if (state.resetGeneration !== generation)
          throw new Error('notification-reset-stale-operation');
        const current = state.records.find((record) => record.id === owned.id);
        if (
          !current ||
          identity(current) !== expected ||
          !isDeepStrictEqual(current.reviewPublication?.receipt, owned.reviewPublication?.receipt)
        )
          throw new Error('review-owner-changed');
        await verifySubmitter(state);
        await fresh();
        current.reviewPublication = {
          head: current.reviewAdmission!.head,
          turnId,
          draft: structuredClone(draft),
          attempted: false,
        };
        await persist();
        const { publisher, finish } = publicationEffects(current, persist);
        return finish(current, persist, await publisher.publish());
      });
    };
  }
  if (!owned.reviewPublication) return { status: 'no-publication' as const };
  const publication = owned.reviewPublication;
  const { publisher, finish } = publicationEffects(owned, save);
  return async () => {
    if (input.operation === 'publish') await checkReady();
    const result = await publisher.reconcile();
    return journal.exclusive(async (state, persist) => {
      if (state.resetGeneration !== generation)
        throw new Error('notification-reset-stale-operation');
      const record = state.records.find((r) => r.id === owned.id);
      if (!record || identity(record) !== expected) throw new Error('review-owner-changed');
      const receipt = record.reviewPublication?.receipt;
      if (
        receipt &&
        (result
          ? receipt.nodeId !== result.receipt.nodeId ||
            receipt.databaseId !== result.receipt.databaseId
          : !isDeepStrictEqual(receipt, publication.receipt))
      )
        throw new Error('review-reconciliation-conflict');
      await fresh();
      return finish(record, persist, result);
    });
  };
  function publicationEffects(owned: R, save: () => Promise<void>) {
    const publication = owned.reviewPublication!;
    if (input.draft && automationHash(input.draft) !== automationHash(publication.draft))
      throw new Error('review-publication-candidate-changed');
    if (publication.rejected) throw new Error('review-publication-denied');
    const admission = owned.reviewAdmission!;
    const publisher = reviewPublisher(
      {
        item: {
          lifecycleId: 'pull-request-review',
          repositoryOwner: admission.repository.owner.login,
          repositoryName: admission.repository.name,
          repositoryNodeId: admission.repository.nodeId,
          number: admission.issue.number,
        },
        head: publication.head,
        draft: publication.draft,
        publicationId: publication.turnId
          ? automationHash([owned.id, publication.turnId])
          : owned.id,
      },
      {
        connect: async () => client,
        redactText: redactFeedback,
        exclusive: async (_key, run) => run(),
        authorize: async () => {
          await fresh();
          const live = await observeReview(admission, client, policy, true);
          if (live.status !== 'ready' && !(publication.attempted && live.status === 'waiting-ci'))
            throw new Error('review-publication-not-ready');
          if (
            !publication.attempted &&
            owned.reviewObservation !== live.fingerprint &&
            !live.legacyFingerprints?.includes(owned.reviewObservation ?? '')
          )
            throw new Error('review-publication-evidence-changed');
          return { authorized: true };
        },
        beforeCreate: async () => {
          publication.attempted = true;
          await save();
        },
        onCreateRejected: async () => {
          publication.rejected = true;
          await save();
        },
      },
    );
    type Result = Awaited<ReturnType<typeof publisher.reconcile>>;
    const finish = async (record: R, persist: () => Promise<void>, result: Result) => {
      if (!result)
        return {
          status: 'publication-uncertain' as const,
          instruction: 'Reconcile the original submission; do not post another review.',
        };
      const receipt = {
        databaseId: result.receipt.databaseId,
        nodeId: result.receipt.nodeId,
      };
      if (!isDeepStrictEqual(record.reviewPublication!.receipt, receipt)) {
        record.reviewPublication!.receipt = receipt;
        await persist();
      }
      return {
        status: result.status,
        presentation:
          'presentation' in result.receipt && typeof result.receipt.presentation === 'string'
            ? result.receipt.presentation
            : undefined,
        instruction: cardCopyInstructions,
        url: `${reviewTarget(owned)}#pullrequestreview-${result.receipt.databaseId}`,
      };
    };
    return { publisher, finish };
  }
}
