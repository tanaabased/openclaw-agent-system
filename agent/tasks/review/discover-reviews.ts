import type GitHubWorkEventClient from '../../../channels/github/provider/work-event-client.ts';
import { githubRepositoryPath } from '../../../channels/github/provider/work-item.ts';
import repositoryScope from '../../../channels/github/repository-scope.ts';
import type { GitHubNotificationPolicy } from '../../../channels/github/workflow-policy.ts';
import workflowFailure from '../workflow-failure.ts';
import { admitReview, type ReviewAdmission } from './review-admission.ts';

export default async function discoverReviews(
  client: Pick<
    GitHubWorkEventClient,
    'discoverReviewRequests' | 'getRepository' | 'getItem' | 'identity'
  > & {
    reviewRequests: Pick<GitHubWorkEventClient['reviewRequests'], 'current'>;
  },
  policy: GitHubNotificationPolicy,
  binding: Pick<ReviewAdmission, 'scope' | 'workspaceDir' | 'agentId'>,
  now: number,
  baselineAt: number,
  signal: AbortSignal,
  retain: (admission: ReviewAdmission) => Promise<void>,
) {
  const obstacles: Array<{ code: string; target?: string }> = [];
  for (let page = 1; ;) {
    let result;
    try {
      result = await client.discoverReviewRequests(page);
    } catch (error) {
      signal.throwIfAborted();
      obstacles.push({ code: workflowFailure(error, 'review-discovery-failed').code });
      return { status: page === 1 ? ('failed' as const) : ('partial' as const), obstacles };
    }
    if (result.incomplete) {
      obstacles.push({ code: 'review-discovery-incomplete' });
      break;
    }
    for (const candidate of result.candidates) {
      let target: string | undefined;
      try {
        const { owner, name } = githubRepositoryPath(candidate.repositoryPath);
        target = `https://github.com/${owner}/${name}/pull/${candidate.number}`;
        const repository = await client.getRepository(owner!, name!);
        if (repositoryScope(policy, repository, 'review-request').decision === 'deny') continue;
        const item = await client.getItem(owner!, name!, candidate.number);
        const request = await client.reviewRequests.current(owner!, name!, candidate.number);
        if (
          !request ||
          !(Date.parse(request.createdAt) > baselineAt) ||
          !policy.reviewRequest?.allowed.some(
            (actor) =>
              actor.nodeId === request.requester.nodeId &&
              actor.login.toLowerCase() === request.requester.login.toLowerCase(),
          )
        )
          continue;
        const admission = admitReview({
          ...binding,
          identity: client.identity,
          repository,
          item,
          request,
          policy,
          now,
        });
        await retain(admission);
      } catch (error) {
        signal.throwIfAborted();
        obstacles.push({
          target,
          code: workflowFailure(error, 'review-request-observation-failed').code,
        });
      }
    }
    if (!result.nextPage || result.nextPage === 1) break;
    // GitHub search exposes at most 1,000 results.
    if (page >= 10) {
      obstacles.push({ code: 'review-discovery-incomplete' });
      break;
    }
    page = result.nextPage;
  }
  return { status: obstacles.length ? ('partial' as const) : ('observed' as const), obstacles };
}
