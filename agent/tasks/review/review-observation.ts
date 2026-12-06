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
import type { ReviewAdmission } from './review-admission.ts';

export interface ReviewDiscoveryReads {
  repository: GitHubRepositoryIdentity;
  item: GitHubCanonicalWorkItem;
  request: NonNullable<Awaited<ReturnType<GitHubWorkEventClient['reviewRequests']['current']>>>;
}

/** live provider facts decide readiness; a saved CI result never authorizes publication. */
export default async function observeReview(
  admission: ReviewAdmission,
  client: Pick<GitHubWorkEventClient, 'identity' | 'getItem' | 'getRepository' | 'getReviewCI'> & {
    reviewRequests: Pick<GitHubWorkEventClient['reviewRequests'], 'current' | 'latest'>;
  },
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
  const head = item.pullRequest.headSha;
  const ci = await read('ci', () => client.getReviewCI(owner.login, name, item.number, head));
  const { changeFingerprint, ...legacyCI } = ci;
  const evidence = [changeFingerprint ?? ci, requestId, item.pullRequest.baseRef];
  const sameRevision =
    item.pullRequest.headSha === admission.head && item.pullRequest.baseRef === admission.baseRef;
  return {
    status: ci.state === 'running' ? ('waiting-ci' as const) : ('ready' as const),
    item,
    repository,
    ci,
    requester,
    fingerprint: 'review:' + automationHash([ci.head, ...evidence]),
    // Upgrade retained observations only if the original revision and evidence still match.
    legacyFingerprints: sameRevision
      ? [
          'review:' + automationHash(evidence),
          ...(admission.origin.kind === 'operator' || requestId === admission.origin.eventId
            ? [automationHash(legacyCI)]
            : []),
        ]
      : [],
  };
}
