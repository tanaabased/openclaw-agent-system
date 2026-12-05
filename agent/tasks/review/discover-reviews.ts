import type GitHubWorkEventClient from '../../../channels/github/provider/work-event-client.ts';
import { githubRepositoryPath } from '../../../channels/github/provider/work-item.ts';
import repositoryScope from '../../../channels/github/repository-scope.ts';
import type { GitHubNotificationPolicy } from '../../../channels/github/workflow-policy.ts';
import workflowFailure from '../workflow-failure.ts';
import { admitReview, type ReviewAdmission } from './review-admission.ts';
import { type default as DiscoveryBudget, DiscoveryPaused } from '../../discovery-budget.ts';
import { type reviewReadOrder, rotateReviewReads } from './review-read-order.ts';

export function reviewDiscoveryFailure(
  error: unknown,
  fallback: string,
  budget?: DiscoveryBudget,
  target?: string,
) {
  return {
    target,
    code:
      budget &&
      (error instanceof DiscoveryPaused ||
        (error instanceof Error && error.name === 'TimeoutError'))
        ? `review-timeout-${budget.operation}`
        : workflowFailure(error, fallback).code,
  };
}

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
  budget?: DiscoveryBudget,
  order?: ReturnType<typeof reviewReadOrder>,
) {
  const obstacles: Array<{ code: string; target?: string }> = [];
  const firstPage = order?.page ?? 1;
  const visitedPages = new Set<number>();
  for (let page = firstPage; !visitedPages.has(page);) {
    visitedPages.add(page);
    let result;
    try {
      const search = () => client.discoverReviewRequests(page);
      result = await (budget ? budget.read('request-search', search) : search());
    } catch (error) {
      signal.throwIfAborted();
      obstacles.push(reviewDiscoveryFailure(error, 'review-discovery-failed', budget));
      if (order) order.page = 1;
      return { status: page === firstPage ? ('failed' as const) : ('partial' as const), obstacles };
    }
    if (result.incomplete) {
      if (order) order.page = page < 10 ? page + 1 : 1;
      obstacles.push({ code: 'review-discovery-incomplete' });
      break;
    }
    const nextPage = page < 10 ? (result.nextPage ?? 1) : 1;
    if (order) order.page = nextPage;
    let attempted = 0;
    for (const candidate of rotateReviewReads(result.candidates, budget, order, String(page))) {
      attempted++;
      let target: string | undefined;
      // reserve time for later candidates rather than letting one stalled read consume it all.
      const slice = budget?.fork(budget.remaining / 2);
      const read = <T>(step: string, operation: () => Promise<T>) =>
        slice ? slice.read(step, operation) : operation();
      try {
        const { owner, name } = githubRepositoryPath(candidate.repositoryPath);
        target = `https://github.com/${owner}/${name}/pull/${candidate.number}`;
        const repository = await read('repository', () => client.getRepository(owner!, name!));
        if (repositoryScope(policy, repository, 'review-request').decision === 'deny') continue;
        const item = await read('pull-request', () =>
          client.getItem(owner!, name!, candidate.number),
        );
        const request = await read('request-timeline', () =>
          client.reviewRequests.current(owner!, name!, candidate.number),
        );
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
        obstacles.push(
          reviewDiscoveryFailure(error, 'review-request-observation-failed', slice, target),
        );
        if (budget?.exhausted) return { status: 'partial' as const, obstacles };
      }
    }
    if (attempted < result.candidates.length) {
      obstacles.push({ code: 'review-discovery-budget-exhausted' });
      break;
    }
    if (page >= 10 && result.nextPage && result.nextPage !== 1)
      obstacles.push({ code: 'review-discovery-incomplete' });
    if (nextPage === firstPage || (!order && nextPage === 1)) break;
    page = nextPage;
  }
  return { status: obstacles.length ? ('partial' as const) : ('observed' as const), obstacles };
}
