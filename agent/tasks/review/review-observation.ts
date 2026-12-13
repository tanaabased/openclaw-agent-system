import { automationHash } from '../../automation-hash.ts';
import {
  githubIdentityMatches,
  type GitHubRepositoryIdentity,
  type GitHubCanonicalWorkItem,
} from '../../../channels/github/provider/work-item.ts';
import type GitHubWorkEventClient from '../../../channels/github/provider/work-event-client.ts';
import type { GitHubNotificationPolicy } from '../../../channels/github/workflow-policy.ts';
import repositoryScope from '../../../channels/github/repository-scope.ts';
import type DiscoveryBudget from '../../discovery-budget.ts';
import type { SharedDispatchRecord } from '../dispatch/dispatch-state.ts';
import type { ReviewAdmission } from './review-admission.ts';

export interface ReviewDiscoveryReads {
  repository: GitHubRepositoryIdentity;
  item: GitHubCanonicalWorkItem;
  request: NonNullable<Awaited<ReturnType<GitHubWorkEventClient['reviewRequests']['current']>>>;
}

type ReviewProvider = Pick<
  GitHubWorkEventClient,
  'identity' | 'getItem' | 'getRepository' | 'getReviewCI'
> & {
  reviewRequests: Pick<GitHubWorkEventClient['reviewRequests'], 'current' | 'latest'>;
};

export async function observeReviewTarget(
  admission: ReviewAdmission,
  client: ReviewProvider,
  policy: GitHubNotificationPolicy,
  retained = false,
  budget?: DiscoveryBudget,
  discovered?: ReviewDiscoveryReads,
) {
  const read = <T>(step: string, operation: () => Promise<T>) =>
    budget ? budget.read(step, operation) : operation();
  if (!githubIdentityMatches(client.identity, admission.receiving))
    throw new Error('review-receiver-changed');
  if (!policy.reviewRequest && admission.origin.kind !== 'operator')
    throw new Error('review-request-disabled');
  const { owner, name } = admission.repository;
  const repository =
    discovered?.repository ??
    (await read('repository', () => client.getRepository(owner.login, name)));
  const item =
    discovered?.item ??
    (await read('pull-request', () => client.getItem(owner.login, name, admission.issue.number)));
  if (
    repository.nodeId !== admission.repository.nodeId ||
    repository.databaseId !== admission.repository.databaseId ||
    repository.archived ||
    repository.disabled ||
    item.nodeId !== admission.issue.nodeId ||
    item.databaseId !== admission.issue.databaseId ||
    item.itemType !== 'pull-request'
  )
    throw new Error('review-resource-identity-changed');
  if (item.state !== 'open' || item.pullRequest.merged)
    return { status: 'closed' as const, item, repository };
  if (
    !item.pullRequest.author ||
    !githubIdentityMatches(item.pullRequest.author, admission.author) ||
    githubIdentityMatches(item.pullRequest.author, client.identity)
  )
    throw new Error('review-author-identity-changed');
  if (
    admission.origin.kind !== 'operator' &&
    repositoryScope(policy, repository, 'review-request').decision === 'deny'
  )
    throw new Error('review-request-repository-excluded');
  let requestId: string | undefined;
  let requester =
    admission.origin.kind === 'request' ? admission.origin.requester.login : undefined;
  if (admission.origin.kind === 'request') {
    const origin = admission.origin;
    if (retained) {
      const latest = await read('request-timeline', () =>
        client.reviewRequests.latest(owner.login, name, item.number),
      );
      if (!latest || latest.event === 'review_request_removed')
        return { status: 'removed' as const, item, repository };
      if (
        !policy.reviewRequest!.allowed.some((actor) =>
          githubIdentityMatches(actor, latest.requester),
        ) ||
        latest.requester.type !== 'User'
      )
        throw new Error('review-request-requester-unapproved');
      requestId = latest.nodeId;
      requester = latest.requester.login;
    } else {
      if (
        !policy.reviewRequest!.allowed.some((actor) =>
          githubIdentityMatches(actor, origin.requester),
        )
      )
        throw new Error('review-request-requester-unapproved');
      requestId = origin.eventId;
      const request =
        discovered?.request ??
        (await read('request-timeline', () =>
          client.reviewRequests.current(owner.login, name, item.number),
        ));
      if (
        !request ||
        request.nodeId !== origin.eventId ||
        !githubIdentityMatches(request.requester, origin.requester)
      )
        return { status: 'removed' as const, item, repository };
    }
  }
  if (item.pullRequest.draft) return { status: 'draft' as const, item, repository };
  return { status: 'open' as const, item, repository, requestId, requester };
}

type ReviewCIReader = (
  key: string,
  read: () => ReturnType<ReviewProvider['getReviewCI']>,
) => ReturnType<ReviewProvider['getReviewCI']>;

// A request can arrive while a review of the same head, base and checks is in flight.
export function coveredReviewRequest(delivered: string | undefined, authorized: string) {
  const revision = /^review:([a-f0-9]{64}):[a-f0-9]{64}$/u.exec(authorized)?.[1];
  if (revision && delivered !== authorized && delivered?.startsWith(`review:${revision}:`))
    return automationHash([delivered, authorized]);
}

export function reviewObserved(record: SharedDispatchRecord, observation: ReviewObservation) {
  const { reviewObservation, reviewPublication } = record;
  if (!observation.fingerprint) return reviewObservation === observation.status;
  const { fingerprint, previousFormat } = observation;
  return (
    reviewObservation === fingerprint ||
    reviewObservation === previousFormat ||
    (!!reviewPublication?.receipt &&
      !!reviewPublication.coveredRequest &&
      reviewPublication.coveredRequest === coveredReviewRequest(reviewObservation, fingerprint))
  );
}

export async function observeReviewCI(
  admission: ReviewAdmission,
  client: ReviewProvider,
  target: Extract<Awaited<ReturnType<typeof observeReviewTarget>>, { status: 'open' }>,
  budget?: DiscoveryBudget,
  readCI?: ReviewCIReader,
) {
  const { item, repository, requestId, requester } = target;
  const { owner, name } = repository;
  const { headSha: head, baseRef } = item.pullRequest;
  const read = () => client.getReviewCI(owner.login, name, item.number, head);
  const bounded = () => (budget ? budget.read('ci', read) : read());
  const key = automationHash([
    admission.id,
    requestId,
    repository.nodeId,
    head,
    baseRef,
    item.updatedAt,
  ]);
  const ci = await (readCI ? readCI(key, bounded) : bounded());
  const { changeFingerprint, ...legacyCI } = ci;
  const evidence = [changeFingerprint ?? ci, requestId, baseRef];
  const revision = automationHash([ci.head, changeFingerprint ?? ci, baseRef]);
  const fingerprint = `review:${revision}:${automationHash([requestId])}`;
  const previousFormat = 'review:' + automationHash([ci.head, ...evidence]);
  const sameRevision =
    item.pullRequest.headSha === admission.head && item.pullRequest.baseRef === admission.baseRef;
  return {
    status: ci.state === 'running' ? ('waiting-ci' as const) : ('ready' as const),
    item,
    repository,
    ci,
    requester,
    fingerprint,
    previousFormat,
    // Upgrade retained observations only if the original revision and evidence still match.
    legacyFingerprints: sameRevision
      ? [
          previousFormat,
          'review:' + automationHash(evidence),
          ...(admission.origin.kind === 'operator' || requestId === admission.origin.eventId
            ? [automationHash(legacyCI)]
            : []),
        ]
      : [],
  };
}

type ReviewObservation =
  | Awaited<ReturnType<typeof observeReviewCI>>
  | (Exclude<Awaited<ReturnType<typeof observeReviewTarget>>, { status: 'open' }> & {
      fingerprint?: never;
      legacyFingerprints?: never;
    });

/** live provider facts decide readiness; effect owners use this without a CI reuse window. */
export default async function observeReview(
  admission: ReviewAdmission,
  client: ReviewProvider,
  policy: GitHubNotificationPolicy,
  retained = false,
  budget?: DiscoveryBudget,
  discovered?: ReviewDiscoveryReads,
  readCI?: ReviewCIReader,
): Promise<ReviewObservation> {
  const target = await observeReviewTarget(admission, client, policy, retained, budget, discovered);
  if (target.status !== 'open') return target;
  return observeReviewCI(admission, client, target, budget, readCI);
}
