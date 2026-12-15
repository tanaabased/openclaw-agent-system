import { publishedReview } from '../presentation/review.ts';
import { automationHash } from '../../../agent/automation-hash.ts';
import { defaultMaximumCommentCharacters } from '../provider/comment-limit.ts';
import type GitHubWorkEventClient from '../provider/work-event-client.ts';
import {
  assertReviewDraft,
  assertReviewReadback,
  ReviewDraftValidationError,
  reviewEventState,
  type ReviewDraft,
} from '../provider/review-draft.ts';
import type { GitHubPullRequestReview } from '../provider/review-types.ts';
import GitHubNotificationCommentPublisher, {
  type GitHubNotificationCommentPublisherDependencies,
} from './comment-publisher.ts';
import {
  addressPublication,
  GitHubNotificationPublicationError,
  githubNotificationPublicationText,
  type GitHubNotificationPublicationItem,
} from './publication-contract.ts';

export type ReviewPublicationProvider = {
  readonly maximumCommentCharacters?: number;
  reviews: Pick<GitHubWorkEventClient['reviews'], 'getReviewComments' | 'listReviews' | 'submit'>;
};

// use the complete pre-submit review scan, not latest-per-author or thread counts.
// the reviewer judges the evidence; the publisher checks coverage before reserving a write.
async function checkResolutions(
  draft: ReviewDraft,
  requests: GitHubPullRequestReview[],
  commentsFor: (
    id: number,
  ) => ReturnType<ReviewPublicationProvider['reviews']['getReviewComments']>,
) {
  const remaining = new Map(draft.resolutions?.map((entry) => [entry.source, entry]));
  if (remaining.size !== (draft.resolutions?.length ?? 0))
    throw new ReviewDraftValidationError('Supply only one resolution per source.');
  for (const review of requests) {
    const comments = (await commentsFor(review.databaseId)).filter((comment) => !comment.replyToId);
    const sources =
      review.body.trim() || !comments.length || review.bodyTruncated
        ? [review, ...comments]
        : comments;
    for (const source of sources) {
      const entry = remaining.get(source.url);
      if (!entry || (entry.disposition === 'not-required' && review.state !== 'DISMISSED'))
        throw new ReviewDraftValidationError(
          'Before approval, verify the published fix or authorized withdrawal and include draft.resolutions evidence for ' +
            source.url,
        );
      remaining.delete(source.url);
    }
  }
  if (remaining.size)
    throw new ReviewDraftValidationError(
      'Recheck the PR: draft.resolutions contains an unexpected source.',
    );
}

/** formal reviews share authorization, sanitization, serialization and uncertain-write reconciliation. */
export default function reviewPublisher(
  input: {
    item: GitHubNotificationPublicationItem;
    head: string;
    baseRef: string;
    draft: ReviewDraft;
    publicationId: string;
    authorLogin: string | undefined;
  },
  dependencies: Omit<GitHubNotificationCommentPublisherDependencies, 'connect'> & {
    withSubmission?<T>(reserve: () => Promise<void>, submit: () => Promise<T>): Promise<T>;
    connect(): Promise<
      Pick<GitHubWorkEventClient, 'identity' | 'getItem' | 'getReviewCI'> &
        ReviewPublicationProvider
    >;
  },
) {
  assertReviewDraft(input.draft);
  const reviewText = (text: string, field: string) => {
    try {
      return githubNotificationPublicationText(
        'formal-review',
        [{ text }],
        dependencies.redactText,
      );
    } catch (error) {
      if (!(error instanceof GitHubNotificationPublicationError)) throw error;
      const reason = error.safetyCategory
        ? 'remove text that resembles credentials or would be redacted'
        : error.code === 'github-notification-publication-commenter-token-invalid'
          ? 'omit the {{commenter}} placeholder from formal reviews'
          : 'use nonblank text without NUL characters';
      throw new ReviewDraftValidationError(`Correct ${field}: ${reason}.`);
    }
  };
  const draft = structuredClone(input.draft);
  if (draft.resolutions?.length && draft.event !== 'APPROVE')
    throw new ReviewDraftValidationError('Use draft.resolutions only for APPROVE.');
  for (const [index, entry] of (draft.resolutions ?? []).entries())
    reviewText(entry.evidence, 'draft.resolutions.' + index + '.evidence');
  draft.body = reviewText(draft.body, 'draft.body');
  if (input.authorLogin !== undefined) {
    if (
      !/^[a-z\d][a-z\d-]*(?:\[bot\])?$/iu.test(input.authorLogin) ||
      input.authorLogin.length > 255
    )
      throw new Error('review-author-identity-changed');
    draft.body = addressPublication(draft.body, input.authorLogin);
  }
  for (const [index, comment] of draft.comments.entries()) {
    const field = `draft.comments.${index}`;
    if ((comment.startLine === undefined) !== (comment.startSide === undefined))
      throw new ReviewDraftValidationError(
        `Correct ${field}.startLine and ${field}.startSide: provide both or omit both.`,
      );
    if (
      comment.startLine !== undefined &&
      comment.startSide === comment.side &&
      comment.startLine > comment.line
    )
      throw new ReviewDraftValidationError(
        `Correct ${field}.startLine: it must not exceed ${field}.line on the same side.`,
      );
    comment.body = reviewText(comment.body, `${field}.body`);
  }
  const { repositoryOwner: owner, repositoryName: name, number } = input.item;
  let connected: Awaited<ReturnType<typeof dependencies.connect>> | undefined;
  const requests: GitHubPullRequestReview[] = [];
  const publisher = new GitHubNotificationCommentPublisher({
    ...dependencies,
    beforeCreate: async (body) => {
      const client = connected!;
      assertReviewReadback(
        { ...draft, body },
        client.maximumCommentCharacters ?? defaultMaximumCommentCharacters,
      );
      if (draft.event === 'APPROVE')
        await checkResolutions(draft, requests, (id) =>
          client.reviews.getReviewComments(owner, name, number, id),
        );
      const item = await client.getItem(owner, name, number);
      if (
        item.itemType !== 'pull-request' ||
        item.state !== 'open' ||
        item.pullRequest.merged ||
        item.pullRequest.draft ||
        item.pullRequest.headSha !== input.head ||
        item.pullRequest.baseRef !== input.baseRef
      )
        throw new Error('review-publication-revision-changed');
      if (
        !input.authorLogin ||
        item.pullRequest.author?.login.toLowerCase() !== input.authorLogin.toLowerCase()
      )
        throw new Error('review-author-identity-changed');
      if (item.pullRequest.author?.nodeId === client.identity.nodeId)
        throw new Error('review-self-review-disallowed');
      const ci = await client.getReviewCI(owner, name, number, input.head);
      if (
        ci.state === 'running' ||
        (draft.event === 'APPROVE' && ci.state !== 'absent' && !ci.passing)
      )
        throw new Error('review-publication-ci-not-ready');
      if (!dependencies.withSubmission) await dependencies.beforeCreate?.(body);
    },
    connect: async () => {
      const client = (connected = await dependencies.connect());
      const verify = async (review: GitHubPullRequestReview) => {
        if (
          review.author?.nodeId !== client.identity.nodeId ||
          review.commitId !== input.head ||
          review.state !== reviewEventState[draft.event] ||
          review.bodyTruncated
        )
          throw new Error('review-reconciliation-conflict');
        const comments = await client.reviews.getReviewComments(
          owner,
          name,
          number,
          review.databaseId,
        );
        const expected = draft.comments
          .map((comment) =>
            automationHash({
              ...comment,
              startLine: comment.startLine ?? null,
              startSide: comment.startSide ?? null,
            }),
          )
          .sort();
        const actual = comments
          .map((comment) => {
            if (
              comment.bodyTruncated ||
              comment.author?.nodeId !== client.identity.nodeId ||
              comment.originalCommitId !== input.head
            )
              throw new Error('review-reconciliation-conflict');
            return automationHash({
              path: comment.path,
              body: comment.body,
              line: comment.originalLine,
              side: comment.side,
              startLine: comment.originalStartLine,
              startSide: comment.startSide,
            });
          })
          .sort();
        if (JSON.stringify(expected) !== JSON.stringify(actual))
          throw new Error('review-reconciliation-conflict');
        return { ...review, presentation: publishedReview(review, comments) };
      };
      return {
        client: {
          findOwnIssueComment: async (_owner, _name, _number, marker) => {
            requests.length = 0;
            let found: Awaited<ReturnType<typeof verify>> | undefined;
            for (let page = 1; ;) {
              const result = await client.reviews.listReviews(owner, name, number, page);
              for (const review of result.values) {
                if (review.state === 'CHANGES_REQUESTED' || review.state === 'DISMISSED')
                  requests.push(review);
                if (
                  review.author?.nodeId !== client.identity.nodeId ||
                  !review.body.includes(marker)
                )
                  continue;
                if (found) throw new Error('review-reconciliation-ambiguous');
                found = await verify(review);
              }
              if (result.nextPage === 1) break;
              page = result.nextPage;
            }
            return found;
          },
          createIssueComment: async (_owner, _name, _number, body) => {
            const submit = () =>
              client.reviews.submit(owner, name, number, input.head, { ...draft, body });
            const review = dependencies.withSubmission
              ? await dependencies.withSubmission(async () => {
                  await dependencies.beforeCreate?.(body);
                }, submit)
              : await submit();
            return verify(review);
          },
        },
      };
    },
  });
  const publication = {
    item: input.item,
    intent: 'formal-review' as const,
    text: draft.body,
    publicationId: input.publicationId,
  };
  return {
    publish: () => publisher.publish(publication),
    reconcile: () => publisher.reconcile(publication),
  };
}
