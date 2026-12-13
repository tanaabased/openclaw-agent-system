import { cardCopyInstructions } from '../../../channels/github/presentation/card.ts';
import { ReviewDraftValidationError } from '../../../channels/github/provider/review-draft.ts';
import reviewPublisher, {
  type ReviewPublicationProvider,
} from '../../../channels/github/publication/review-publisher.ts';
import type { GitHubNotificationPolicy } from '../../../channels/github/workflow-policy.ts';
import type { Static } from 'typebox';
import type { reviewRequestSchema } from '../../../tools/dispatch/review-schema.ts';
import { automationHash } from '../../automation-hash.ts';
import redactFeedback from '../feedback/feedback-redaction.ts';
import type { SharedDispatchRecord } from '../dispatch/dispatch-state.ts';
import WorkflowRequestError from '../workflow-request-error.ts';
import observeReview, { coveredReviewRequest } from './review-observation.ts';
import { reviewTarget } from './review-context.ts';

/** Both adapters verify native custody and reserve the exact review before submission. */
export default async function publishOwnedReview(
  owned: SharedDispatchRecord,
  input: Static<typeof reviewRequestSchema>,
  turnId: string,
  client: Parameters<typeof observeReview>[1] & ReviewPublicationProvider,
  policy: GitHubNotificationPolicy,
  fresh: () => Promise<void>,
  save: () => Promise<void>,
  withSubmission?: <T>(reserve: () => Promise<void>, submit: () => Promise<T>) => Promise<T>,
) {
  const observed = await observeReview(owned.reviewAdmission!, client, policy, true);
  if (input.operation === 'publish' && !turnId) throw new Error('review-native-turn-unavailable');
  const superseded = {
    status: 'review-superseded',
    instruction: 'Do not submit this draft. The coordinator will observe the current revision.',
  };
  if (
    input.operation === 'publish' &&
    !owned.reviewPublication?.attempted &&
    (observed.status === 'ready' || observed.status === 'waiting-ci') &&
    (observed.item.pullRequest.headSha !== owned.reviewAdmission!.head ||
      observed.item.pullRequest.baseRef !== owned.reviewAdmission!.baseRef)
  ) {
    if (owned.reviewPublication) {
      delete owned.reviewPublication;
      await save();
    }
    return superseded;
  }
  if (input.operation === 'publish' && observed.status !== 'ready')
    throw new Error('review-publication-not-ready');
  if (
    input.operation === 'publish' &&
    (!owned.reviewPublication?.attempted ||
      (owned.reviewPublication.receipt && owned.reviewPublication.turnId !== turnId))
  ) {
    if (!input.draft) throw new Error('review-draft-required');
    owned.reviewPublication = {
      head: owned.reviewAdmission!.head,
      turnId,
      draft: structuredClone(input.draft),
      authorLogin: owned.reviewAdmission!.author.login,
      attempted: false,
    };
    await save();
  }
  const publication = owned.reviewPublication;
  if (!publication) return { status: 'no-publication' };
  if (input.draft && automationHash(input.draft) !== automationHash(publication.draft))
    throw new Error('review-publication-candidate-changed');
  if (publication.rejected) throw new Error('review-publication-denied');
  const notAttempted = {
    status: 'publication-not-attempted',
    instruction:
      'No review submission was attempted. Correct any draft validation errors before publishing.',
  };
  const admission = owned.reviewAdmission!;
  let coveredRequest: string | undefined;
  let result;
  try {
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
        baseRef: admission.baseRef,
        draft: publication.draft,
        authorLogin: publication.authorLogin,
        publicationId: publication.turnId
          ? automationHash([owned.id, publication.turnId])
          : owned.id,
      },
      {
        connect: async () => client,
        withSubmission,
        redactText: redactFeedback,
        exclusive: async (_key, run) => run(),
        authorize: async () => {
          await fresh();
          const live = await observeReview(admission, client, policy, true);
          if (live.status !== 'ready' && !(publication.attempted && live.status === 'waiting-ci'))
            throw new Error('review-publication-not-ready');
          if (
            !publication.attempted &&
            (live.item.pullRequest?.headSha !== publication.head ||
              live.item.pullRequest?.baseRef !== admission.baseRef)
          )
            throw new Error('review-publication-revision-changed');
          coveredRequest = coveredReviewRequest(owned.reviewObservation, live.fingerprint);
          return { authorized: true };
        },
        beforeCreate: async () => {
          // Bind only the request authorized before this submission, never one
          // seen while reconciling an earlier attempt.
          if (coveredRequest) publication.coveredRequest = coveredRequest;
          publication.attempted = true;
          await save();
        },
        onCreateRejected: async () => {
          publication.rejected = true;
          await save();
        },
      },
    );
    result =
      publication.attempted || input.operation === 'reconcile'
        ? await publisher.reconcile()
        : await publisher.publish();
  } catch (error) {
    if (
      !publication.attempted &&
      error instanceof Error &&
      error.message === 'review-publication-revision-changed'
    ) {
      delete owned.reviewPublication;
      await save();
      return superseded;
    }
    if (publication.attempted || !(error instanceof ReviewDraftValidationError)) throw error;
    if (input.operation === 'reconcile') return notAttempted;
    throw new WorkflowRequestError(error.code, error.instruction);
  }
  if (!result && !publication.attempted) return notAttempted;
  if (!result)
    return {
      status: 'publication-uncertain',
      instruction: 'Reconcile the original submission; do not post another review.',
    };
  publication.receipt = {
    databaseId: result.receipt.databaseId,
    nodeId: result.receipt.nodeId,
  };
  await save();
  return {
    status: result.status,
    presentation:
      'presentation' in result.receipt && typeof result.receipt.presentation === 'string'
        ? result.receipt.presentation
        : undefined,
    instruction: cardCopyInstructions,
    url: `${reviewTarget(owned)}#pullrequestreview-${result.receipt.databaseId}`,
  };
}
