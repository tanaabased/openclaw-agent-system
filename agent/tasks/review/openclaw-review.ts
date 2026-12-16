import { dispatchOwner } from '../dispatch/dispatch-state.ts';
import { isDeepStrictEqual } from 'node:util';
import { DispatchSnapshotConflict } from '../dispatch/dispatch-snapshot-conflict.ts';
import type { OpenClawDispatchState } from '../dispatch/openclaw-dispatch-state.ts';
import { buildControlUiSessionPath } from 'openclaw/plugin-sdk/session-discussion';
import {
  reviewIntake,
  mergeReviewActivity,
  reviewScanStatus,
  type ReviewNoticeItem,
} from '../../../channels/github/presentation/review.ts';
import OpenClawDispatchContext, {
  type OpenClawDispatchDependencies,
} from '../dispatch/openclaw-dispatch-context.ts';
import reconcileOpenClawLifecycle from '../dispatch/openclaw-assignment-lifecycle.ts';
import { workflowFailureStep } from '../workflow-failure.ts';
import assignmentRetirement from '../retirement/assignment-retirement.ts';
import { operatorInputEvent } from '../../openclaw-session-input.ts';
import { parseReviewRequest } from '../../../tools/dispatch/review-schema.ts';
import GitHubWorkEventClient from '../../../channels/github/provider/work-event-client.ts';
import type { AgentManifest } from '../../../manifest/types.ts';
import type { DispatchAuthority } from '../../../credentials/session-dispatch.ts';
import createIssueSession, {
  describeIssueSession,
  IssueSessionMismatchError,
  type DispatchCaller,
} from '../../openclaw-session-create.ts';
import { openClawSkillResolver } from '../../openclaw-skill.ts';
import { automationHash } from '../../automation-hash.ts';
import type { OpenClawTurn } from '../../openclaw-turn-state.ts';
import { selectOpenClawTaskContext } from '../context/openclaw-task-context.ts';
import reviewPolicy from './review-policy.ts';
import reviewContext, {
  reviewOpening,
  reviewPreparationContext,
  reviewTarget,
} from './review-context.ts';

import publishOwnedReview from './publish-owned-review.ts';
import DiscoveryBudget, { openClawCoordinatorDiscoveryMs } from '../../discovery-budget.ts';
import discoverReviews, {
  ReviewCheckpointConflict,
  recordReviewRead,
  reviewDiscoveryFailure,
  type ReviewDeferral,
  type ReviewObstacle,
} from './discover-reviews.ts';
import { admitReview, reviewKey, type ReviewAdmission } from './review-admission.ts';
import { reviewReadOrder, reviewWorkReads } from './review-read-order.ts';
import reviewRouteAvailable from './openclaw-review-route.ts';
import observeReview, {
  observeReviewCI,
  observeReviewTarget,
  reviewObserved,
  type ReviewDiscoveryReads,
} from './review-observation.ts';
import reviewModelRouting, { reviewRoutingGuidance } from '../../models/review-model-routing.ts';
import routingInstructions, {
  assertRoutingInstructions,
  routingInstructionsReference,
  routingInstructionsGuidance,
} from '../../models/routing-instructions.ts';
import { modelRoutingRubric } from '../../models/model-routing.ts';
import { selectAssignmentClaim, acceptAssignmentClaim } from '../dispatch/assignment-claim.ts';
import reviewClaimSource from './review-claim-source.ts';
import repositoryScope from '../../../channels/github/repository-scope.ts';
import openClawCapacity from '../dispatch/openclaw-capacity.ts';
import managedGroupName from '../../../utils/managed-group-name.ts';
import observeIssueActivity from '../../openclaw-session-activity.ts';
import deliverOpenClawTaskInput from '../context/openclaw-task-input.ts';
import { assertNotificationManagement } from '../../notification-reset-state.ts';

const reviewOwner = (record: OpenClawDispatchState['records'][number]) => [
  dispatchOwner(record),
  record.nativeTurns?.filter((entry) => entry.role === 'review'),
];

// Only the current coordinator's display copy, never a workflow prerequisite.
type ReviewBatch = { run: string; items: ReviewNoticeItem[]; deferred: ReviewDeferral[] };
const reports = new WeakMap<object, Map<string, ReviewBatch>>();

class ReviewCapacityTaken extends Error {}

export default async function openClawReview(
  deps: OpenClawDispatchDependencies,
  manifest: AgentManifest,
  workspace: string,
  caller: DispatchCaller,
  raw: Record<string, unknown>,
  operator: boolean,
  authority: DispatchAuthority,
) {
  const input = parseReviewRequest(raw);
  const current = await selectOpenClawTaskContext(deps.taskContext, manifest, workspace, {
    resolvePolicy: false,
  });
  const selected = reviewPolicy(manifest, 'openclaw', true);
  if (!selected) throw new Error('review-runtime-disabled');
  const { policy } = selected;
  const journal = current.dispatch(deps.root);
  await assertNotificationManagement(journal.scope, current.store.agentStorage);
  const operatorInput =
    operator &&
    ['launch', 'retire', 'next', 'prepare', 'reconcile'].includes(input.operation) &&
    !caller.jobId &&
    (input.operation !== 'reconcile' || !!input.target)
      ? await deps.credential.use(authority, (request) =>
          operatorInputEvent({ ...caller, request, senderIsOwner: operator, retained: [] }),
        )
      : undefined;
  const coordinator = Boolean(
    caller.jobId &&
    policy.reviewRequest &&
    !policy.reviewRequest.paused &&
    (await deps.reviewOccurrence?.(manifest, workspace, caller, authority)),
  );
  if (input.operation === 'retire' || (input.operation === 'next' && coordinator)) {
    let targetId: string | undefined;
    if (input.operation === 'retire') {
      if (!operatorInput || !input.target) throw new Error('review-operator-target-required');
      const select = (state: OpenClawDispatchState) => {
        const found = state.records.filter(
          (r) =>
            r.reviewAdmission && !r.supersededBy && !r.reset && reviewTarget(r) === input.target,
        );
        if (found.length !== 1) throw new Error('review-target-unavailable');
        return found[0]!;
      };
      targetId = await journal.transaction(
        async (state, save) => {
          const record = select(state);
          const now = Date.now();
          record.retirement = assignmentRetirement({
            previous: record.retirement,
            reason: 'operator-requested',
            intakeId: record.id,
            now,
            graceMinutes: 0,
            operatorRequest: {
              at: now,
              targetId: record.id,
              caller: caller.sessionKey,
              turnId: caller.runId,
              inputId: operatorInput.inputEventId,
            },
          });
          await authority.assertCurrent?.();
          await save();
          return record.id;
        },
        {
          signal: authority.signal,
          reconcile: (before, _proposed, latest) => {
            if (!isDeepStrictEqual(reviewOwner(select(before)), reviewOwner(select(latest))))
              throw new Error('review-target-unavailable');
          },
        },
      );
    }
    const result = await workflowFailureStep('review-lifecycle', () =>
      reconcileOpenClawLifecycle({
        service: new OpenClawDispatchContext(deps),
        manifest,
        workspace,
        authority,
        reviewOwner: caller.sessionKey,
        activeSessionKey: caller.sessionKey,
        targetId,
      }),
    );
    if (targetId) return result ?? { status: 'retirement-pending', target: input.target };
  }
  const run = async (
    state: OpenClawDispatchState,
    save: () => Promise<void>,
    signal: AbortSignal,
    observing = false,
  ) => {
    const active = state.records.filter(
      (r) => r.reviewAdmission && !r.reset && !r.retirement && !r.supersededBy,
    );
    const owned = active.find(
      (r) =>
        r.threadId === caller.sessionKey &&
        r.sessionCreation?.verified &&
        r.sessionCreation.sessionId === caller.sessionId,
    );
    const target = input.target;
    const candidates = target ? active.filter((r) => reviewTarget(r) === target) : active;
    const manual = !!operatorInput;
    if (!owned && !coordinator && !manual) throw new Error('review-native-caller-required');
    const client = await deps.connect({ manifest, workspaceDir: workspace }, signal);
    if (!(client instanceof GitHubWorkEventClient))
      throw new Error('review-provider-binding-required');
    if (client.identity.login.toLowerCase() !== selected.username.toLowerCase())
      throw new Error('review-account-mismatch');
    await current.store.identities.resolve(policy, client, 'review');
    await current.store.identities.hydrate(policy);
    const manifestDigest = automationHash([
      reviewPolicy(manifest, 'openclaw', true)!.digest,
      manifest.models,
    ]);
    const fresh = async () => {
      signal.throwIfAborted();
      await authority.assertCurrent?.();
      const loaded = await deps.taskContext.manifestService.loadForAgentId(
        manifest.agent.id,
        'service',
      );
      if (
        loaded.status !== 'loaded' ||
        loaded.scope.workspaceDir !== workspace ||
        loaded.manifest.github?.username !== selected.username
      )
        throw new Error('review-policy-changed');
      await current.store.identities.hydrate(loaded.manifest.github?.notifications);
      const live = reviewPolicy(loaded.manifest, 'openclaw', true);
      if (
        !live ||
        automationHash([live.digest, loaded.manifest.models]) !== manifestDigest ||
        (coordinator && live.policy.reviewRequest?.paused)
      )
        throw new Error('review-policy-changed');
    };
    type ReviewRecord = OpenClawDispatchState['records'][number];
    const finishAcceptance = async (reserved: ReviewRecord) => {
      const sessionId = reserved.claimAcceptancePending?.sessionId;
      const commentId = reserved.claimAcceptancePending?.commentId;
      if (!sessionId || !commentId || !reserved.reviewAdmission || !deps.claims)
        throw new Error('review-claim-reservation-invalid');
      const source = reviewClaimSource(reserved.reviewAdmission);
      const select = (latest: OpenClawDispatchState) => {
        const live = latest.records.find((entry) => entry.id === reserved.id);
        if (
          latest.resetGeneration !== state.resetGeneration ||
          !live ||
          !isDeepStrictEqual(live.claimAcceptancePending, reserved.claimAcceptancePending) ||
          live.claimId !== commentId ||
          live.threadId !== reserved.threadId ||
          !live.sessionCreation?.verified ||
          live.sessionCreation.sessionId !== sessionId ||
          !live.reviewAdmission ||
          !isDeepStrictEqual(reviewClaimSource(live.reviewAdmission), source)
        )
          throw new Error('review-claim-reservation-changed');
        return live;
      };
      await acceptAssignmentClaim({
        store: deps.claims.store,
        client: deps.claims.connect(client),
        source,
        expectedCommentId: commentId,
        nativeReceipt: sessionId,
        assertReserved: async () => {
          await fresh();
          select(await journal.readOwnerSnapshot({ id: reserved.id }));
        },
      });
      return journal.transaction(
        async (latest, commit) => {
          const live = select(latest);
          live.claimAccepted = true;
          delete live.claimAcceptancePending;
          await commit();
          return latest.records.find((entry) => entry.id === reserved.id)!;
        },
        {
          signal,
          taskId: reserved.id,
          reconcile: (_before, _proposed, latest) => {
            select(latest);
          },
        },
      );
    };
    const binding = {
      scope: journal.scope,
      workspaceDir: current.workspace,
      agentId: manifest.agent.id,
    };
    const now = Date.now();
    type Record = OpenClawDispatchState['records'][number];
    // Compare the selected records inside the commit, including any competing admission.
    const checkpoint = async (
      stage: 'admission' | 'waiting',
      target: string,
      select: (record: Record) => boolean,
      update: (latest: OpenClawDispatchState) => void,
    ) => {
      const expected = state.records.filter(select);
      try {
        await journal.checkpoint(
          state.resetGeneration,
          (latest) => {
            const selected = latest.records.filter(select);
            if (!isDeepStrictEqual(selected.map(reviewOwner), expected.map(reviewOwner)))
              throw new DispatchSnapshotConflict({ records: expected }, { records: selected });
            update(latest);
          },
          signal,
        );
      } catch (error) {
        if (
          error instanceof Error &&
          ['notification-reset-stale-operation', 'private-state-snapshot-conflict'].includes(
            error.message,
          )
        )
          throw new ReviewCheckpointConflict(
            error.message,
            'review-' + input.operation,
            stage,
            target,
            error,
          );
        throw error;
      }
    };
    const withCurrentReview = <T>(
      record: Record,
      stage: string,
      action: (
        latest: OpenClawDispatchState,
        live: Record,
        save: () => Promise<void>,
        current: () => Promise<void>,
      ) => Promise<T>,
    ) => {
      let expected = structuredClone(record);
      const check = (latest: OpenClawDispatchState) => {
        const live = latest.records.find((r) => r.id === record.id);
        const reset = latest.resetGeneration !== state.resetGeneration;
        // A retained input is only reconciled, never sent again. Its reviewer can
        // publish concurrently without changing the owner of that exact input.
        const owner =
          stage === 'review-delivery' && expected.nativeTurns?.some((e) => e.role === 'review')
            ? { ...expected, reviewPublication: live?.reviewPublication }
            : expected;
        if (reset || !live || !isDeepStrictEqual(reviewOwner(live), reviewOwner(owner)))
          throw new ReviewCheckpointConflict(
            reset ? 'notification-reset-stale-operation' : 'private-state-snapshot-conflict',
            'review-next',
            stage,
            reviewTarget(record),
            reset
              ? undefined
              : new DispatchSnapshotConflict({ records: [expected] }, latest, record.id),
          );
        return live;
      };
      // Reserve an unstarted review before taking the native creation path.
      const firstHandoff = !record.request && stage === 'review-action';
      return journal.transaction(
        async (latest, commit) => {
          const live = structuredClone(check(latest));
          const current = async () => {
            await fresh();
            check(await journal.readOwnerSnapshot({ id: record.id }));
          };
          await current();
          return action(
            latest,
            live,
            async () => {
              // Keep the working record attached so commit refreshes it with
              // concurrent publication changes before the next receipt save.
              latest.records[latest.records.findIndex((r) => r.id === live.id)] = live;
              await commit();
              expected = structuredClone(live);
            },
            current,
          );
        },
        {
          signal,
          reconcile: (_before, _proposed, latest) => {
            check(latest);
            if (
              firstHandoff &&
              record.reviewAdmission?.origin.kind === 'request' &&
              openClawCapacity(latest, policy.maxConcurrentItems, latest.issuePickup).available < 1
            )
              throw new ReviewCapacityTaken();
          },
        },
      );
    };
    const retain = async (admission: ReviewAdmission) => {
      const previous = active.find((r) => r.issueKey === reviewKey(admission));
      if (previous?.request || state.records.some((r) => r.id === admission.id)) return;
      const record = {
        id: admission.id,
        reviewAdmission: admission,
        issueKey: reviewKey(admission),
        sourceThreadId: caller.sessionKey,
        createdAt: now,
        manifestDigest,
      };
      const apply = (latest: OpenClawDispatchState) => {
        if (previous) latest.records.find((r) => r.id === previous.id)!.supersededBy = admission.id;
        latest.records.push(record);
      };
      await fresh();
      if (observing)
        await checkpoint(
          'admission',
          reviewTarget(record),
          (r) => r.issueKey === record.issueKey,
          apply,
        );
      apply(state);
      active.push(record);
      if (!observing) await save();
    };
    if (owned) {
      if (target || !['context', 'publish', 'reconcile'].includes(input.operation))
        throw new Error('review-owner-selectors-forbidden');
      await deps.credential.use(authority, async (request) => {
        await describeIssueSession(request, owned, deps.config());
      });
      if (input.operation === 'context')
        return deps.credential.use(authority, (request) =>
          reviewContext({
            record: owned,
            manifest,
            workspace,
            resolveSkill: openClawSkillResolver(request, {
              agentId: manifest.agent.id,
              key: caller.sessionKey,
            }),
          }),
        );
      const result = await publishOwnedReview(
        owned,
        input,
        caller.runId,
        client,
        policy,
        fresh,
        save,
        (reserve, submit) =>
          journal.submitReview(
            owned.id,
            signal,
            async (held) => {
              await fresh();
              held.throwIfAborted();
              await reserve();
            },
            submit,
          ),
      );
      if (
        input.operation === 'reconcile' &&
        ((!owned.reviewPublication?.attempted &&
          (result.status === 'no-publication' || result.status === 'publication-not-attempted')) ||
          (result.status === 'reconciled' &&
            owned.reviewPublication?.receipt &&
            owned.reviewPublication.head !== owned.reviewAdmission!.head)) &&
        owned.reviewObservation?.startsWith('review:') &&
        owned.reviewRecoveryObservation !== owned.reviewObservation
      ) {
        owned.reviewRecoveryObservation = owned.reviewObservation;
        delete owned.reviewObservation;
        await save();
      }
      if (
        owned.reviewRecoveryObservation &&
        !owned.reviewObservation &&
        owned.reviewPublication?.receipt &&
        owned.reviewPublication.head === owned.reviewAdmission!.head
      ) {
        owned.reviewObservation = owned.reviewRecoveryObservation;
        await save();
      }
      return result;
    }
    if (input.operation === 'launch') {
      const match = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d*)$/u.exec(
        target ?? '',
      );
      if (!manual || !match) throw new Error('review-operator-target-required');
      const repository = await client.getRepository(match[1]!, match[2]!);
      const item = await client.getItem(match[1]!, match[2]!, Number(match[3]));
      const admission = admitReview({
        ...binding,
        repository,
        item,
        policy,
        identity: client.identity,
        now,
        operator: {
          kind: 'operator',
          session: caller.sessionKey,
          turn: caller.runId,
          input: operatorInput!.inputEventId,
        },
      });
      if (input.overrides) admission.selections = input.overrides;
      if (!candidates.length) await retain(admission);
      return { status: 'admitted', target, instruction: 'Call review next with this target.' };
    }
    type NoticeRecord = (typeof active)[number];
    const pendingNotices = new Map<NoticeRecord, ReviewNoticeItem>();
    const noteWaiting = async (
      record: NoticeRecord,
      repository: Parameters<typeof repositoryScope>[1],
      budget: DiscoveryBudget,
    ) => {
      if (
        !record.request &&
        !record.reviewWaitingNotice &&
        (await reviewRouteAvailable(
          deps.claims,
          client,
          record.reviewAdmission!,
          repositoryScope(policy, repository, 'review-request'),
          budget,
        ))
      )
        pendingNotices.set(record, { target: reviewTarget(record), code: 'waiting-ci' });
    };
    const saveNotices = async (conflicts: ReviewObstacle[]) => {
      if (!pendingNotices.size) return [];
      await fresh();
      if (observing) {
        const saved = [];
        for (const [record, notice] of pendingNotices) {
          try {
            await checkpoint(
              'waiting',
              reviewTarget(record),
              (r) => r.id === record.id,
              (latest) => {
                latest.records.find((r) => r.id === record.id)!.reviewWaitingNotice = true;
              },
            );
          } catch (error) {
            if (!(error instanceof ReviewCheckpointConflict)) throw error;
            conflicts.push(reviewDiscoveryFailure(error, error.message));
            continue;
          }
          record.reviewWaitingNotice = true;
          saved.push(notice);
        }
        return saved;
      }
      for (const record of pendingNotices.keys()) record.reviewWaitingNotice = true;
      try {
        await save();
      } catch (error) {
        for (const record of pendingNotices.keys()) delete record.reviewWaitingNotice;
        throw error;
      }
      return [...pendingNotices.values()];
    };
    const deferred: ReviewDeferral[] = [];
    const work = reviewWorkReads(deps, binding.scope, client.account, state.resetGeneration);
    work.prune(new Set(active.map((record) => record.id)));
    const runKey = JSON.stringify([caller.sessionKey, caller.runId, state.resetGeneration]);
    const scopes = reports.get(deps) ?? new Map<string, ReviewBatch>();
    const prior = scopes.get(binding.scope);
    const batch: ReviewBatch =
      coordinator && prior?.run === runKey ? prior : { run: runKey, items: [], deferred: [] };
    if (coordinator) {
      reports.set(deps, scopes);
      scopes.set(binding.scope, batch);
    }
    const scanCard = async (
      obstacles: ReviewObstacle[],
      waiting: ReviewNoticeItem[],
      delivery?: ReviewNoticeItem,
      includeStatus = true,
    ) => {
      batch.items = mergeReviewActivity(batch.items, [
        ...obstacles.map((item) => ({ ...item, activity: 'obstacles' as const })),
        ...waiting.map((item) => ({ ...item, activity: 'waiting' as const })),
        ...(delivery ? [delivery] : []),
      ]);
      batch.deferred = [...batch.deferred, ...deferred].slice(0, 8);
      return reviewIntake('empty', batch.items, {
        deferred: batch.deferred,
        debug: manifest.debug,
        status: includeStatus
          ? reviewScanStatus(
              state.records,
              policy.maxConcurrentItems,
              openClawCapacity(state, policy.maxConcurrentItems, state.issuePickup),
              await deps.claims?.store.read(),
            )
          : undefined,
      });
    };
    if (input.operation === 'scan') {
      if (!coordinator || !policy.reviewRequest || policy.reviewRequest.paused)
        throw new Error('review-coordinator-required');
      if (!deps.reviewBaseline) throw new Error('review-request-activation-required');
      const budget = new DiscoveryBudget(openClawCoordinatorDiscoveryMs, signal);
      const baseline = await budget
        .read('review-baseline', () =>
          deps.reviewBaseline!(manifest, workspace, client.identity.login),
        )
        .catch((error: unknown) => {
          signal.throwIfAborted();
          return reviewDiscoveryFailure(error, 'review-baseline-failed', budget);
        });
      if (typeof baseline !== 'number')
        return {
          status: 'failed',
          obstacles: [baseline],
          presentation: reviewIntake('failed', [baseline]),
        };
      const order = reviewReadOrder(deps, binding.scope, 'scan', {
        credential: client.account.observationScope ?? client.account,
        fingerprint: client.account.credentialFingerprint,
        baseline,
        generation: state.resetGeneration,
      });
      const discovered = new Map<string, ReviewDiscoveryReads>();
      const scan = await discoverReviews(
        client,
        policy,
        binding,
        now,
        baseline,
        signal,
        async (admission, reads) => {
          await retain(admission);
          discovered.set(admission.id, reads);
        },
        budget.discovery(active.some((record) => !record.request && !record.reviewWaitingNotice)),
        order,
        deferred,
      );
      const unchecked = active.filter(
        (record) => !record.supersededBy && !record.request && !record.reviewWaitingNotice,
      );
      let attempted = 0;
      const perAdmission = budget.itemAllowance(unchecked.length);
      for (const record of work.prioritize(unchecked, (record) => record.id, budget, order)) {
        attempted++;
        const slice = budget.fork(perAdmission);
        const target = reviewTarget(record);
        try {
          const observed = await observeReview(
            record.reviewAdmission!,
            client,
            policy,
            false,
            slice,
            discovered.get(record.id),
            work.readCI(record.id, true),
          );
          if (observed.status === 'waiting-ci')
            await noteWaiting(record, observed.repository, slice);
          work.complete(record.id);
        } catch (error) {
          signal.throwIfAborted();
          recordReviewRead(
            scan.obstacles,
            deferred,
            error,
            'review-request-observation-failed',
            slice,
            target,
          );
          if (budget.exhausted) break;
        }
      }
      if (attempted < unchecked.length)
        deferred.push({ operation: 'observation', started: false, remainingMs: budget.remaining });
      const waiting = await saveNotices(scan.obstacles);
      const status =
        scan.status === 'failed'
          ? 'failed'
          : scan.obstacles.length || deferred.length
            ? 'partial'
            : scan.status;
      return {
        ...scan,
        status,
        ...(scan.obstacles.length || waiting.length || deferred.length
          ? {
              presentation:
                status === 'failed'
                  ? reviewIntake('failed', scan.obstacles)
                  : await scanCard(scan.obstacles, waiting),
            }
          : {}),
      };
    }
    if (!['next', 'prepare', 'reconcile'].includes(input.operation))
      throw new Error('review-operation-unavailable');
    if (
      !coordinator &&
      (!manual ||
        !target ||
        !candidates.every(
          (r) =>
            r.sourceThreadId === caller.sessionKey && r.reviewAdmission!.origin.kind === 'operator',
        ))
    )
      throw new Error('review-coordinator-required');
    if (input.operation === 'prepare' && candidates.length !== 1)
      throw new Error(candidates.length ? 'review-target-ambiguous' : 'review-target-unavailable');
    const obstacles: ReviewObstacle[] = [];
    // A previous edit may have landed even if retirement now excludes its review from routing.
    if (coordinator && !target && input.operation === 'next') {
      for (const pending of state.records) {
        if (!pending.claimAcceptancePending) continue;
        try {
          await finishAcceptance(pending);
          return { status: 'reconciled', target: reviewTarget(pending) };
        } catch (error) {
          signal.throwIfAborted();
          recordReviewRead(
            obstacles,
            deferred,
            error,
            'review-claim-acceptance-failed',
            undefined,
            reviewTarget(pending),
          );
        }
      }
    }
    const waiting: ReviewNoticeItem[] = [];
    const observationBudget =
      !target && coordinator
        ? new DiscoveryBudget(openClawCoordinatorDiscoveryMs, signal)
        : undefined;
    const ordered = observationBudget
      ? work.prioritize(
          candidates,
          (record) => record.id,
          observationBudget,
          reviewReadOrder(deps, binding.scope, 'next', {
            credential: client.account.observationScope ?? client.account,
            fingerprint: client.account.credentialFingerprint,
            generation: state.resetGeneration,
          }),
        )
      : candidates;
    let deliveryNotice: ReviewNoticeItem | undefined;
    const finish = async <T extends { status: string }>(result: T) => {
      const notices = await saveNotices(obstacles);
      const terminal = ['unchanged', 'partial', 'obstacles'].includes(result.status);
      if (
        !terminal &&
        !deliveryNotice &&
        !notices.length &&
        !obstacles.length &&
        !waiting.length &&
        !deferred.length
      )
        return result;
      const presentation = await scanCard(
        obstacles,
        [...waiting, ...notices],
        deliveryNotice,
        terminal,
      );
      if (terminal && scopes.get(binding.scope) === batch) scopes.delete(binding.scope);
      return { ...result, presentation };
    };
    let attempted = 0;
    const perAdmission = observationBudget?.itemAllowance(candidates.length) ?? 0;
    for (const record of ordered) {
      attempted++;
      if (!target && record.claimAcceptancePending) continue;
      const slice = observationBudget?.fork(perAdmission);
      try {
        const admission = record.reviewAdmission!;
        const url = reviewTarget(record);
        const subject = await observeReviewTarget(
          admission,
          client,
          policy,
          !!record.sessionCreation?.verified,
          slice,
        );
        const observed =
          subject.status === 'open'
            ? await observeReviewCI(
                admission,
                client,
                subject,
                slice,
                slice ? work.readCI(record.id, true) : undefined,
              )
            : subject;
        if (observed.status !== 'ready') {
          if (observed.status === 'waiting-ci') {
            if (target || !coordinator) waiting.push({ target: url, code: observed.status });
            else {
              await noteWaiting(record, observed.repository, slice!);
            }
          }
          work.complete(record.id);
          if (target)
            return {
              status: observed.status,
              target: url,
              ...(waiting.length ? { presentation: await scanCard(obstacles, waiting) } : {}),
            };
          continue;
        }
        work.complete(record.id);
        const fingerprint = observed.fingerprint!;
        if (
          record.sessionCreation?.verified &&
          reviewObserved(record, observed) &&
          !record.nativeTurns?.some((e) => e.role === 'review')
        ) {
          if (target) return { status: 'unchanged', target: url };
          continue;
        }
        const reserve = async (
          state: OpenClawDispatchState,
          record: NoticeRecord,
          save: () => Promise<void>,
          fresh: () => Promise<void>,
        ) => {
          const admission = record.reviewAdmission!;
          if (!record.request) {
            if (admission.origin.kind === 'request') {
              if (
                openClawCapacity(state, policy.maxConcurrentItems, state.issuePickup).available < 1
              ) {
                waiting.push({ target: url, code: 'at-capacity' });
                if (target)
                  return {
                    status: 'at-capacity',
                    target,
                    presentation: await scanCard(obstacles, waiting),
                  };
                return;
              }
              if (!deps.claims) throw new Error('review-claim-store-required');
              const route = repositoryScope(policy, observed.repository, 'review-request');
              const decision = await selectAssignmentClaim({
                store: deps.claims.store,
                client: deps.claims.connect(client),
                source: reviewClaimSource(admission),
                passId: automationHash([caller.sessionKey, caller.runId]),
                mode: route.decision,
                eligibleInstanceIds: route.eligibleInstanceIds,
                hasCapacity:
                  openClawCapacity(state, policy.maxConcurrentItems, state.issuePickup).available >
                  0,
              });
              if (!['local', 'owned'].includes(decision.status)) {
                if (target) return { ...decision, target: url };
                return;
              }
              record.claimId = decision.winnerId;
            }
            const instructions = await routingInstructions({
              configuration: manifest.models?.routing,
              workspace,
              observedAt: now,
              resolveSkill: (id) =>
                deps.credential.use(authority, (request) =>
                  openClawSkillResolver(request, {
                    agentId: manifest.agent.id,
                    key: caller.sessionKey,
                  })(id),
                ),
            });
            if (input.operation !== 'prepare') {
              record.routingInstructions = instructions;
              record.context = JSON.stringify(
                await client.getReviewRoutingContext(
                  admission.repository.owner.login,
                  admission.repository.name,
                  admission.issue.number,
                ),
              );
              admission.head = observed.ci.head;
              record.manifestDigest = manifestDigest;
              await save();
              return {
                status: 'routing-required',
                target: url,
                context: JSON.parse(record.context),
                guidance: reviewRoutingGuidance,
                rubric: modelRoutingRubric,
                instructions: routingInstructionsGuidance,
                routingInstructions: routingInstructionsReference(instructions),
              };
            }
            const context = reviewPreparationContext(record, observed.ci.head, manifestDigest);
            assertRoutingInstructions(instructions, record.routingInstructions);
            if (input.overrides && !manual) throw new Error('review-operator-selection-required');
            const routingContext = JSON.parse(context);
            const routing = reviewModelRouting({
              models: manifest.models,
              manifestDigest,
              runtime: 'openclaw',
              context: routingContext,
              assessment: input.assessment,
              overrides: input.overrides ?? admission.selections,
            });
            if (!('candidate' in routing)) throw new Error(routing.code);
            record.routing = JSON.stringify(routing);
            record.request = {
              key: 'agent:' + manifest.agent.id + ':dashboard:agent-system-review-' + record.id,
              idempotencyKey: record.id,
              agentId: manifest.agent.id,
              label: reviewOpening(
                admission,
                url,
                observed.item.title,
                input.title,
                undefined,
                routingContext.linkedIssueNumber,
              ).title,
              category: managedGroupName(admission.repository.name, 512),
              cwd: current.workspace,
              model: routing.candidate.model,
              thinkingLevel: routing.candidate.thinking,
            };
            record.sessionCreation = {
              attempted: false,
              sourceSessionId: caller.sessionId,
              sourceRunId: caller.runId,
              sourceToolCallId: caller.toolCallId,
            };
            await fresh();
            await save();
          }
        };
        const evidenceGuard = (record: NoticeRecord, fresh: () => Promise<void>) => async () => {
          const admission = record.reviewAdmission!;
          await fresh();
          const live = await observeReview(
            admission,
            client,
            policy,
            !!record.sessionCreation?.verified,
          );
          if (live.status !== 'ready' || live.fingerprint !== observed.fingerprint)
            throw new Error('review-evidence-changed');
        };
        const create = (
          record: NoticeRecord,
          save: () => Promise<void>,
          fresh: () => Promise<void>,
        ) =>
          createIssueSession({
            record,
            save,
            authority,
            config: deps.config(),
            credential: new OpenClawDispatchContext(deps).guardedCredential(
              evidenceGuard(record, fresh),
            ),
          });
        const deliver = async (
          _state: OpenClawDispatchState,
          record: NoticeRecord,
          save: () => Promise<void>,
          fresh: () => Promise<void>,
        ) => {
          const admission = record.reviewAdmission!;
          const assertEvidence = evidenceGuard(record, fresh);
          const resumed = !!record.reviewObservation;
          if (!record.sessionCreation?.verified) await create(record, save, fresh);
          if (record.claimId && !record.claimAccepted && deps.claims) {
            await acceptAssignmentClaim({
              store: deps.claims.store,
              client: deps.claims.connect(client),
              source: reviewClaimSource(admission),
              nativeReceipt: record.sessionCreation!.sessionId!,
            });
            record.claimAccepted = true;
            await save();
          }
          const delivery = await deps.credential.use(authority, async (request) => {
            const session = await observeIssueActivity(request, record, deps.config());
            const existing = record.nativeTurns?.find((e) => e.role === 'review')?.turn;
            if (session.busy && !existing) return { status: 'busy', target: url };
            const receipt = await deliverOpenClawTaskInput({
              record,
              turn: existing as OpenClawTurn | undefined,
              source: 'feedback',
              request,
              config: deps.config(),
              save,
              assertCurrent: assertEvidence,
              prepare: async () => ({
                runId: automationHash([
                  record.id,
                  fingerprint,
                  caller.runId,
                  ...(record.reviewRecoveryObservation === fingerprint && !record.reviewObservation
                    ? ['recovery']
                    : []),
                ]),
                leaf: typeof session.leaf === 'string' ? session.leaf : null,
                message: reviewOpening(
                  admission,
                  url,
                  observed.item.title,
                  undefined,
                  observed.requester,
                ).prompt,
              }),
              retain: (turn) => {
                const { nativeTurns, reviewObservation } = record;
                const { head, baseRef } = admission;
                record.nativeTurns = [{ role: 'review', turn }];
                admission.head = observed.ci.head;
                admission.baseRef = observed.item.pullRequest!.baseRef;
                record.reviewObservation = fingerprint;
                return () => {
                  record.nativeTurns = nativeTurns;
                  record.reviewObservation = reviewObservation;
                  record.reviewAdmission!.head = head;
                  record.reviewAdmission!.baseRef = baseRef;
                };
              },
            });
            if (receipt.status === 'delivered') {
              record.nativeTurns = record.nativeTurns?.filter((e) => e.role !== 'review');
              await save();
            }
            const chat =
              buildControlUiSessionPath({
                namespace: 'chat',
                sessionKey: record.threadId!,
                exactKey: true,
              }) ?? undefined;
            deliveryNotice = {
              target: url,
              chat,
              activity:
                receipt.status === 'delivered'
                  ? resumed
                    ? 'resumed'
                    : 'created'
                  : receipt.status === 'pending'
                    ? 'waiting'
                    : 'obstacles',
              ...(receipt.status === 'delivered' ? {} : { code: receipt.status }),
            };
            return { status: receipt.status, target: url };
          });
          if (!target && ['pending', 'busy'].includes(delivery.status)) {
            waiting.push({ target: url, code: delivery.status, chat: deliveryNotice?.chat });
            deliveryNotice = undefined;
            return;
          }
          return delivery;
        };
        let reserved = record;
        if (!record.request) {
          const result = observing
            ? await withCurrentReview(
                record,
                'review-action',
                async (latest, live, commit, current) => {
                  const result = await reserve(latest, live, commit, current);
                  reserved = latest.records.find((r) => r.id === live.id)!;
                  return result;
                },
              )
            : await reserve(state, record, save, fresh);
          if (result) return finish(result);
          if (!reserved.request) continue;
        }
        if (observing && !reserved.sessionCreation?.verified) {
          reserved = await withCurrentReview(
            reserved,
            'review-creation',
            async (_latest, live, commit, current) => {
              // Persist the fence with attempted=true, before the native request can escape.
              live.sessionCreation!.resetFence = true;
              await create(live, commit, current);
              return live;
            },
          );
        }
        if (observing && reserved.claimId && !reserved.claimAccepted) {
          if (!reserved.claimAcceptancePending)
            reserved = await withCurrentReview(
              reserved,
              'review-acceptance',
              async (_latest, live, commit) => {
                if (
                  live.retirement ||
                  live.reset ||
                  live.supersededBy ||
                  !live.sessionCreation?.verified
                )
                  throw new Error('review-claim-reservation-changed');
                live.claimAcceptancePending = {
                  commentId: live.claimId!,
                  sessionId: live.sessionCreation.sessionId!,
                };
                await commit();
                return live;
              },
            );
          reserved = await finishAcceptance(reserved);
          if (reserved.retirement || reserved.reset || reserved.supersededBy)
            return { status: 'retirement-pending', target: url };
        }
        const result = observing
          ? await withCurrentReview(reserved, 'review-delivery', deliver)
          : await deliver(state, reserved, save, fresh);
        if (result) return finish(result);
      } catch (error) {
        deliveryNotice = undefined;
        signal.throwIfAborted();
        if (error instanceof ReviewCapacityTaken) {
          waiting.push({ target: reviewTarget(record), code: 'at-capacity' });
          if (target)
            return {
              status: 'at-capacity',
              target,
              presentation: await scanCard(obstacles, waiting),
            };
          continue;
        }
        if (error instanceof IssueSessionMismatchError && error.field === 'cwd') {
          obstacles.push({
            target: reviewTarget(record),
            code: error.message,
            mismatchedField: 'cwd',
          });
          if (target) return finish({ status: 'obstacles', obstacles });
          continue;
        }
        if (target) throw error;
        recordReviewRead(
          obstacles,
          deferred,
          error,
          'review-operation-failed',
          slice,
          reviewTarget(record),
        );
        if (observationBudget?.exhausted) break;
      }
    }
    if (attempted < candidates.length)
      deferred.push({
        operation: 'observation',
        started: false,
        remainingMs: observationBudget!.remaining,
      });
    return finish({
      status: obstacles.length ? 'obstacles' : deferred.length ? 'partial' : 'unchanged',
      ...(obstacles.length ? { obstacles } : {}),
    });
  };
  if (!input.target && ['context', 'publish', 'reconcile'].includes(input.operation)) {
    // GitHub reads need no dispatch lock. Compare the exact owner at each checkpoint,
    // including the attempted reservation under the submission fence.
    const owners = (state: OpenClawDispatchState) =>
      state.records.filter((record) => record.threadId === caller.sessionKey).map(dispatchOwner);
    if (input.operation === 'context') {
      const select = () => journal.readOwnerSnapshot({ threadId: caller.sessionKey });
      const state = await select();
      const result = await run(
        state,
        async () => {
          throw new Error('review-context-read-only');
        },
        authority.signal ?? new AbortController().signal,
      );
      const latest = await select();
      if (
        state.resetGeneration !== latest.resetGeneration ||
        !isDeepStrictEqual(owners(state), owners(latest))
      )
        throw new Error('review-owner-changed');
      return result;
    }
    return journal.ownedReview(caller.sessionKey, run, authority.signal);
  }
  return journal.transaction((state, save, signal) => run(state, save, signal, true), {
    signal: authority.signal,
  });
}
