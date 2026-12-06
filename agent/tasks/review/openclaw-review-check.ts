import { reviewIntake } from '../../../channels/github/presentation/review.ts';
import GitHubWorkEventClient from '../../../channels/github/provider/work-event-client.ts';
import type { AgentManifest } from '../../../manifest/types.ts';
import { selectOpenClawTaskContext } from '../context/openclaw-task-context.ts';
import type { OpenClawDispatchDependencies } from '../dispatch/openclaw-dispatch-context.ts';
import { scanReviewFeedback } from './openclaw-review-feedback.ts';
import DiscoveryBudget from '../../discovery-budget.ts';
import repositoryScope from '../../../channels/github/repository-scope.ts';
import reviewRouteAvailable from './openclaw-review-route.ts';
import reviewPolicy from './review-policy.ts';
import discoverReviews, { recordReviewRead, type ReviewDeferral } from './discover-reviews.ts';
import { reviewReadOrder, rotateReviewReads } from './review-read-order.ts';
import observeReview, { type ReviewDiscoveryReads } from './review-observation.ts';
import { reviewKey, type ReviewAdmission } from './review-admission.ts';
import { assertNotificationManagement } from '../../notification-reset-state.ts';

/** A predicate observes both outstanding requests and the owners GitHub no longer lists after submission. */
export default async function openClawReviewCheck(
  deps: OpenClawDispatchDependencies,
  manifest: AgentManifest,
  workspace: string,
  signal?: AbortSignal,
  budget = new DiscoveryBudget(20_000, signal),
) {
  const selected = reviewPolicy(manifest, 'openclaw');
  if (!selected || selected.policy.reviewRequest?.paused)
    return { status: 'ready', changed: false };
  const { policy } = selected;
  const current = await budget.read('review-context', () =>
    selectOpenClawTaskContext(deps.taskContext, manifest, workspace, { resolvePolicy: false }),
  );
  const scope = current.store.location.scope;
  await budget.read('review-storage', () =>
    assertNotificationManagement(scope, current.store.agentStorage),
  );
  const journal = current.dispatch(deps.root);
  const state = await budget.read('review-journal', () => journal.read());
  const records = state.records.filter((r) => r.reviewAdmission && !r.reset && !r.supersededBy);
  const pending = new Map<string, ReviewAdmission>(
    records.map((r) => [r.issueKey, r.reviewAdmission!]),
  );
  const client = await budget.read('review-connection', () =>
    deps.connect({ manifest, workspaceDir: workspace }, budget.signal),
  );
  if (
    !(client instanceof GitHubWorkEventClient) ||
    client.identity.login.toLowerCase() !== selected.username.toLowerCase()
  )
    throw new Error('review-account-mismatch');
  await budget.read('review-identity', () =>
    current.store.identities.resolve(policy, client, 'review'),
  );
  if (!deps.reviewBaseline) throw new Error('review-request-activation-required');
  const baseline = await budget.read('review-baseline', () =>
    deps.reviewBaseline!(manifest, workspace, client.identity.login),
  );
  const order = reviewReadOrder(deps, scope, 'check', {
    credential: client.account.observationScope ?? client.account,
    baseline,
    generation: state.resetGeneration,
  });
  const deferred: ReviewDeferral[] = [];
  const discovered = new Map<string, ReviewDiscoveryReads>();
  const scan = await discoverReviews(
    client,
    policy,
    { scope, workspaceDir: workspace, agentId: manifest.agent.id },
    Date.now(),
    baseline,
    signal ?? new AbortController().signal,
    async (admission, reads) => {
      const key = reviewKey(admission);
      if (!records.some((r) => r.issueKey === key && r.request)) {
        pending.set(key, admission);
        discovered.set(admission.id, reads);
      }
    },
    pending.size ? budget.fork(budget.remaining / 2) : budget,
    order,
    deferred,
  );
  const { obstacles } = scan;
  const result = (changed: boolean) => ({
    status: 'ready',
    changed,
    ...(deferred.length && {
      diagnostic: { deferred: deferred.slice(0, 8), deferredCount: deferred.length },
    }),
    outcome:
      obstacles.length || deferred.length
        ? scan.status === 'failed'
          ? 'failed'
          : 'partial'
        : 'observed',
    obstacles,
    ...(scan.status === 'failed' && { presentation: reviewIntake('failed', obstacles) }),
  });
  let attempted = 0;
  for (const [key, admission] of rotateReviewReads([...pending], budget, order, 'ci')) {
    attempted++;
    const slice = budget.fork(budget.remaining / 2);
    const target = `https://github.com/${admission.repository.owner.login}/${admission.repository.name}/pull/${admission.issue.number}`;
    try {
      const r = records.find((record) => record.issueKey === key);
      const observed = await observeReview(
        admission,
        client,
        policy,
        !!r?.sessionCreation?.verified,
        slice,
        discovered.get(admission.id),
      );
      const newWaitingNotice =
        observed.status === 'waiting-ci' &&
        !r?.request &&
        (r?.id !== admission.id || !r.reviewWaitingNotice);
      if (
        !r?.request &&
        (observed.status === 'ready' || newWaitingNotice) &&
        !(await reviewRouteAvailable(
          deps.claims,
          client,
          admission,
          repositoryScope(policy, observed.repository, 'review-request'),
          slice,
        ))
      )
        continue;

      if ((observed.status === 'closed' && r?.request) || r?.retirement || newWaitingNotice)
        return result(true);
      if (observed.status === 'ready' && r?.sessionCreation?.verified) {
        await slice.read('review-feedback-identity', () =>
          current.store.identities.resolve(policy, client, 'review-feedback', true),
        );
        if (
          await slice.read('review-feedback', () =>
            scanReviewFeedback(r, deps, client, policy, current.sessionStorage),
          )
        )
          return result(true);
      }
      if (
        observed.status === 'ready' &&
        (!r?.sessionCreation?.verified ||
          observed.fingerprint !== r.reviewObservation ||
          r.nativeTurns?.some((t) => t.role === 'review' && t.turn.status === 'attempted'))
      )
        return result(true);
    } catch (error) {
      signal?.throwIfAborted();
      recordReviewRead(
        obstacles,
        deferred,
        error,
        'review-request-observation-failed',
        slice,
        target,
      );
      if (budget.exhausted) break;
    }
  }
  if (attempted < pending.size)
    deferred.push({ operation: 'observation', started: false, remainingMs: budget.remaining });
  return result(obstacles.length > 0);
}
