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
import { reviewReadOrder, reviewWorkReads } from './review-read-order.ts';
import {
  observeReviewCI,
  observeReviewTarget,
  type ReviewDiscoveryReads,
} from './review-observation.ts';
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
  // Wake for known due work before discovery spends the budget. Lifecycle still
  // revalidates the PR and native session before it can archive anything.
  const now = (deps.now ?? Date.now)();
  if (records.some(({ retirement }) => retirement && retirement.eligibleAt <= now))
    return { status: 'ready', changed: true };
  const order = reviewReadOrder(deps, scope, 'check', {
    credential: client.account.observationScope ?? client.account,
    fingerprint: client.account.credentialFingerprint,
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
    budget.discovery(pending.size > 0),
    order,
    deferred,
  );
  signal?.throwIfAborted();
  const work = reviewWorkReads(deps, scope, client.account, state.resetGeneration);
  work.prune(new Set([...pending.values()].map((admission) => admission.id)));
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
  let wake = false;
  const remaining = new Map(pending);
  const prioritized = work.prioritize([...pending], ([, admission]) => admission.id, budget, order);
  const perAdmission = budget.itemAllowance(pending.size);
  for (const [key, admission] of prioritized) {
    if (budget.exhausted) break;
    remaining.delete(key);
    const slice = budget.fork(perAdmission);
    const target = `https://github.com/${admission.repository.owner.login}/${admission.repository.name}/pull/${admission.issue.number}`;
    try {
      const r = records.find((record) => record.issueKey === key);
      const subject = await observeReviewTarget(
        admission,
        client,
        policy,
        !!r?.sessionCreation?.verified,
        slice,
        discovered.get(admission.id),
      );
      if (r?.retirement || (subject.status === 'closed' && r?.request)) {
        work.complete(admission.id);
        return result(true);
      }
      if (
        (subject.status === 'open' || subject.status === 'draft') &&
        r?.sessionCreation?.verified
      ) {
        await slice.read('review-feedback-identity', () =>
          current.store.identities.resolve(policy, client, 'review-feedback', true),
        );
        const feedback = await slice.read('review-feedback', () =>
          scanReviewFeedback(r, deps, client, policy, current.sessionStorage),
        );
        work.complete(admission.id, 'review-feedback');
        if (feedback) return result(true);
      }
      if (subject.status !== 'open') {
        work.complete(admission.id);
        continue;
      }
      const observed = await observeReviewCI(
        admission,
        client,
        subject,
        slice,
        work.readCI(admission.id, false, budget.clock),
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
      ) {
        work.complete(admission.id);
        continue;
      }

      work.complete(admission.id);
      if (newWaitingNotice) return result(true);
      if (
        observed.status === 'ready' &&
        (!r?.sessionCreation?.verified ||
          observed.fingerprint !== r.reviewObservation ||
          r.nativeTurns?.some((t) => t.role === 'review' && t.turn.status === 'attempted'))
      )
        return result(true);
    } catch (error) {
      signal?.throwIfAborted();
      const deferredRead = recordReviewRead(
        obstacles,
        deferred,
        error,
        'review-request-observation-failed',
        slice,
        target,
      );
      if (deferredRead && work.defer(admission.id, deferredRead.operation, true)) wake = true;
      if (budget.exhausted) break;
    }
  }
  signal?.throwIfAborted();
  if (remaining.size) {
    deferred.push({ operation: 'observation', started: false, remainingMs: budget.remaining });
    for (const admission of remaining.values())
      if (work.defer(admission.id, 'observation', false)) wake = true;
  }
  return result(wake || obstacles.length > 0);
}
