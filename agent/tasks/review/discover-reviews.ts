import type { ProviderDiagnostic } from '../../../utils/provider-diagnostic.ts';
import type GitHubWorkEventClient from '../../../channels/github/provider/work-event-client.ts';
import { githubRepositoryPath } from '../../../channels/github/provider/work-item.ts';
import repositoryScope from '../../../channels/github/repository-scope.ts';
import type { GitHubNotificationPolicy } from '../../../channels/github/workflow-policy.ts';
import workflowFailure from '../workflow-failure.ts';
import { admitReview, type ReviewAdmission } from './review-admission.ts';
import { type default as DiscoveryBudget, DiscoveryPaused } from '../../discovery-budget.ts';
import { type reviewReadOrder, rotateReviewReads } from './review-read-order.ts';

const maximumSearchPages = 10;

function advanceSearchPage(page: number) {
  return page < maximumSearchPages ? page + 1 : 1;
}

export function reviewDiscoveryFailure(
  error: unknown,
  fallback: string,
  budget?: DiscoveryBudget,
  target?: string,
) {
  const failure = workflowFailure(error, fallback);
  return {
    target,
    ...(failure.providerDiagnostic && { providerDiagnostic: failure.providerDiagnostic }),
    code:
      budget && error instanceof DiscoveryPaused
        ? `review-budget-${budget.operation}`
        : budget && error instanceof Error && error.name === 'TimeoutError'
          ? `review-timeout-${budget.operation}`
          : failure.code,
  };
}

export type ReviewObstacle = {
  code: string;
  target?: string;
  providerDiagnostic?: ProviderDiagnostic;
};

export type ReviewDeferral = {
  operation: string;
  started: boolean;
  remainingMs: number;
  target?: string;
};

export function recordReviewRead(
  obstacles: ReviewObstacle[],
  deferred: ReviewDeferral[],
  error: unknown,
  fallback: string,
  budget?: DiscoveryBudget,
  target?: string,
) {
  if (budget && error instanceof DiscoveryPaused && error.read)
    deferred.push({ target, ...error.read });
  else obstacles.push(reviewDiscoveryFailure(error, fallback, budget, target));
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
  deferred: ReviewDeferral[] = [],
) {
  const obstacles: ReviewObstacle[] = [];
  const firstPage = order?.page ?? 1;
  const visitedPages = new Set<number>();
  for (let page = firstPage; !visitedPages.has(page);) {
    visitedPages.add(page);
    let result;
    let searchStarted = false;
    try {
      const search = () => {
        searchStarted = true;
        return client.discoverReviewRequests(page);
      };
      result = await (budget ? budget.read('request-search', search) : search());
    } catch (error) {
      signal.throwIfAborted();
      const failure = reviewDiscoveryFailure(error, 'review-discovery-failed', budget);
      if (page !== firstPage && error instanceof DiscoveryPaused && error.read)
        deferred.push(error.read);
      else obstacles.push(failure);
      // if no read started, give this page its turn under a fresh budget.
      if (order && searchStarted)
        order.page =
          error instanceof DiscoveryPaused || failure.code === 'review-timeout-request-search'
            ? advanceSearchPage(page)
            : 1;
      return { status: page === firstPage ? ('failed' as const) : ('partial' as const), obstacles };
    }
    if (result.incomplete) {
      if (order) order.page = advanceSearchPage(page);
      obstacles.push({ code: 'review-discovery-incomplete' });
      break;
    }
    const nextPage = page < maximumSearchPages ? (result.nextPage ?? 1) : 1;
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
        recordReviewRead(
          obstacles,
          deferred,
          error,
          'review-request-observation-failed',
          slice,
          target,
        );
        if (budget?.exhausted) return { status: 'partial' as const, obstacles };
      }
    }
    if (attempted < result.candidates.length) {
      deferred.push({ operation: 'discovery', started: false, remainingMs: budget!.remaining });
      break;
    }
    if (page >= maximumSearchPages && result.nextPage && result.nextPage !== 1)
      obstacles.push({ code: 'review-discovery-incomplete' });
    if (nextPage === firstPage || (!order && nextPage === 1)) break;
    page = nextPage;
  }
  return {
    status: obstacles.length || deferred.length ? ('partial' as const) : ('observed' as const),
    obstacles,
  };
}
