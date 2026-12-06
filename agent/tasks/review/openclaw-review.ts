import manualReviewLaunch from './manual-review-launch.ts';
import { buildControlUiSessionPath } from 'openclaw/plugin-sdk/session-discussion';
import {
  reviewIntake,
  type ReviewNoticeItem,
} from '../../../channels/github/presentation/review.ts';
import OpenClawDispatchContext, {
  type OpenClawDispatchDependencies,
} from '../dispatch/openclaw-dispatch-context.ts';
import type {
  OpenClawDispatchState,
  OpenClawDispatchRecord,
} from '../dispatch/openclaw-dispatch-state.ts';
import reconcileOpenClawLifecycle from '../dispatch/openclaw-assignment-lifecycle.ts';
import assignmentRetirement from '../retirement/assignment-retirement.ts';
import { operatorInputEvent } from '../../openclaw-session-input.ts';
import DiscoveryBudget from '../../discovery-budget.ts';
import reviewRouteAvailable from './openclaw-review-route.ts';
import { reviewReadOrder, rotateReviewReads } from './review-read-order.ts';
import { parseReviewRequest } from '../../../tools/dispatch/review-schema.ts';
import GitHubWorkEventClient from '../../../channels/github/provider/work-event-client.ts';
import type { AgentManifest } from '../../../manifest/types.ts';
import type { DispatchAuthority } from '../../../credentials/session-dispatch.ts';
import createIssueSession, {
  describeIssueSession,
  type DispatchCaller,
} from '../../openclaw-session-create.ts';
import { openClawSkillResolver } from '../../openclaw-skill.ts';
import { automationHash } from '../../automation-hash.ts';
import type { OpenClawTurn } from '../../openclaw-turn-state.ts';
import { selectOpenClawTaskContext } from '../context/openclaw-task-context.ts';
import reviewPolicy from './review-policy.ts';
import reviewContext, {
  readCommittedReviewContext,
  reviewOpening,
  reviewTarget,
} from './review-context.ts';
import { scanReviewFeedback } from './openclaw-review-feedback.ts';
import { advanceFeedbackTurn } from '../feedback/openclaw-feedback.ts';
import authorizeFeedback from '../feedback/feedback-source-context.ts';
import feedbackPresentation from '../feedback/feedback-presentation.ts';
import publishOwnedReview from './publish-owned-review.ts';
import discoverReviews, { reviewDiscoveryFailure } from './discover-reviews.ts';
import { admitReview, reviewKey, type ReviewAdmission } from './review-admission.ts';
import observeReview from './review-observation.ts';
import reviewCandidates, { type Locked, type Poll } from './review-polling.ts';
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
      targetId = await journal.exclusive(async (state, save) => {
        const found = state.records.filter(
          (r) =>
            r.reviewAdmission && !r.supersededBy && !r.reset && reviewTarget(r) === input.target,
        );
        if (found.length !== 1) throw new Error('review-target-unavailable');
        const record = found[0]!;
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
      });
    }
    const result = await reconcileOpenClawLifecycle({
      service: new OpenClawDispatchContext(deps),
      manifest,
      workspace,
      authority,
      reviewOwner: caller.sessionKey,
      activeSessionKey: caller.sessionKey,
      targetId,
    });
    if (targetId) return result ?? { status: 'retirement-pending', target: input.target };
  }
  const activeReview = (r: OpenClawDispatchRecord) =>
    r.reviewAdmission && !r.reset && !r.retirement && !r.supersededBy;
  const callerOwns = (r: OpenClawDispatchRecord) =>
    r.threadId === caller.sessionKey &&
    r.sessionCreation?.verified &&
    r.sessionCreation.sessionId === caller.sessionId;
  const connect = async (signal: AbortSignal) => {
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
    return { client, manifestDigest, fresh };
  };
  const binding = {
    scope: journal.scope,
    workspaceDir: current.workspace,
    agentId: manifest.agent.id,
  };
  const retain = async (
    admission: ReviewAdmission,
    state: OpenClawDispatchState,
    manifestDigest: string,
    fresh: () => Promise<void>,
    save: () => Promise<void>,
    owners?: Map<string, string>,
  ) => {
    const key = reviewKey(admission);
    const previous = state.records.find((r) => activeReview(r) && r.issueKey === key);
    if (previous?.request || state.records.some((r) => r.id === admission.id)) return;
    if (owners && previous?.id !== owners.get(key)) throw new Error('review-owner-changed');
    await fresh();
    if (previous) previous.supersededBy = admission.id;
    state.records.push({
      id: admission.id,
      reviewAdmission: admission,
      issueKey: key,
      sourceThreadId: caller.sessionKey,
      createdAt: admission.admittedAt,
      manifestDigest,
    });
    await save();
    owners?.set(key, admission.id);
  };
  if (input.operation === 'scan') {
    const before = await journal.read();
    const active = before.records.filter(activeReview);
    if (active.some(callerOwns)) throw new Error('review-owner-selectors-forbidden');
    if (!coordinator) throw new Error('review-native-caller-required');
    if (!deps.reviewBaseline) throw new Error('review-request-activation-required');
    const signal = authority.signal ?? new AbortController().signal;
    const owners = new Map(active.map((r) => [r.issueKey, r.id]));
    const budget = new DiscoveryBudget(20_000, signal);
    let connection: Awaited<ReturnType<typeof connect>>;
    let baseline: number;
    try {
      connection = await budget.read('review-connection', () => connect(budget.signal));
      baseline = await budget.read('review-baseline', () =>
        deps.reviewBaseline!(manifest, workspace, connection.client.identity.login),
      );
    } catch (error) {
      signal.throwIfAborted();
      const obstacles = [reviewDiscoveryFailure(error, 'review-discovery-failed', budget)];
      return { status: 'failed', obstacles, presentation: reviewIntake('failed', obstacles) };
    }
    const { client, manifestDigest, fresh } = connection;
    const scan = await discoverReviews(
      client,
      policy,
      binding,
      Date.now(),
      baseline,
      signal,
      async (admission) => {
        await journal.exclusive(
          async (state, save) => {
            if (state.resetGeneration !== before.resetGeneration)
              throw new Error('notification-reset-stale-operation');
            if (state.records.some((r) => activeReview(r) && callerOwns(r)))
              throw new Error('review-owner-selectors-forbidden');
            await retain(admission, state, manifestDigest, fresh, save, owners);
          },
          true,
          'dispatch-commit',
          signal,
        );
      },
      budget,
      reviewReadOrder(deps, binding.scope, 'scan'),
    );
    return {
      ...scan,
      ...(scan.obstacles.length
        ? {
            presentation: reviewIntake(
              scan.status === 'failed' ? 'failed' : 'obstacles',
              scan.obstacles,
            ),
          }
        : {}),
    };
  }
  if (input.operation === 'context') {
    return readCommittedReviewContext(
      journal,
      (records) => records.filter((r) => activeReview(r) && callerOwns(r)),
      async (owners) => {
        if (owners.length !== 1) throw new Error('review-native-caller-required');
        const owned = owners[0]!;
        const { fresh } = await connect(authority.signal ?? new AbortController().signal);
        const result = await deps.credential.use(authority, async (request) => {
          await describeIssueSession(request, { ...owned }, deps.config());
          return reviewContext({
            record: owned,
            manifest,
            workspace,
            resolveSkill: openClawSkillResolver(request, {
              agentId: manifest.agent.id,
              key: caller.sessionKey,
            }),
          });
        });
        await fresh();
        return { owner: owned, context: result };
      },
    );
  }
  if (
    !coordinator &&
    !operatorInput &&
    !(await journal.read()).records.some((r) => activeReview(r) && callerOwns(r))
  )
    throw new Error('review-native-caller-required');
  const { client, manifestDigest, fresh } = await connect(
    authority.signal ?? new AbortController().signal,
  );
  if (input.operation === 'launch') {
    const target = input.target;
    if (!operatorInput || !target) throw new Error('review-operator-target-required');
    return manualReviewLaunch(
      journal,
      (state) => {
        const active = state.records.filter(activeReview);
        if (active.some(callerOwns)) throw new Error('review-owner-selectors-forbidden');
        return active.find((record) => reviewTarget(record) === target);
      },
      async () => {
        await fresh();
        const match = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d*)$/u.exec(
          target,
        );
        if (!match) throw new Error('review-operator-target-required');
        const repository = await client.getRepository(match[1]!, match[2]!);
        const item = await client.getItem(match[1]!, match[2]!, Number(match[3]));
        const admission = admitReview({
          ...binding,
          repository,
          item,
          policy,
          identity: client.identity,
          now: Date.now(),
          operator: {
            kind: 'operator',
            session: caller.sessionKey,
            turn: caller.runId,
            input: operatorInput.inputEventId,
          },
        });
        if (input.overrides) admission.selections = input.overrides;
        return admission;
      },
      async (admission, existing, state, save) => {
        await fresh();
        if (!existing) await retain(admission, state, manifestDigest, fresh, save);
        return { status: 'admitted', target, instruction: 'Call review next with this target.' };
      },
    );
  }
  const notices: ReviewNoticeItem[] = [];
  const step = await journal.exclusive(async (state, save, signal) => {
    const active = state.records.filter(activeReview);
    const owned = active.find(callerOwns);
    const target = input.target;
    const candidates = target ? active.filter((r) => reviewTarget(r) === target) : active;
    const manual = !!operatorInput;
    if (!owned && !coordinator && !manual) throw new Error('review-native-caller-required');
    await fresh();
    const now = Date.now();
    if (owned) {
      if (target || !['publish', 'reconcile'].includes(input.operation))
        throw new Error('review-owner-selectors-forbidden');
      await deps.credential.use(authority, async (request) => {
        await describeIssueSession(request, owned, deps.config());
      });
      return publishOwnedReview(
        owned,
        input,
        caller.runId,
        client,
        policy,
        fresh,
        save,
        journal,
        state.resetGeneration,
        async (live) => {
          const current = live.records.find((record) => activeReview(record) && callerOwns(record));
          if (current?.id !== owned.id) throw new Error('review-owner-changed');
          await deps.credential.use(authority, (request) =>
            describeIssueSession(request, current, deps.config()),
          );
        },
      );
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
    const obstacles: ReviewNoticeItem[] = [];
    const waiting: ReviewNoticeItem[] = [];
    const scheduledNext = coordinator && input.operation === 'next';
    const budget =
      scheduledNext && !target ? new DiscoveryBudget(20_000, authority.signal) : undefined;
    const order = budget ? reviewReadOrder(deps, binding.scope, 'next') : undefined;
    const queue = rotateReviewReads(candidates, budget, order, 'ci');
    let visited = 0;
    let sawWaiting = false;
    return reviewCandidates(journal, { state, save, signal }, queue, {
      async fresh(signal, live) {
        signal.throwIfAborted();
        authority.signal?.throwIfAborted();
        if (live.records.some((r) => activeReview(r) && callerOwns(r)))
          throw new Error('review-owner-selectors-forbidden');
        await fresh();
      },
      async visit({ record }, poll) {
        visited++;
        const slice = budget?.fork(budget.remaining / 2);
        const admission = record.reviewAdmission!;
        const url = reviewTarget(record);
        return poll(
          async () => {
            const observed = await observeReview(
              admission,
              client,
              policy,
              !!record.sessionCreation?.verified,
              slice,
            );
            if (
              observed.status === 'waiting-ci' &&
              coordinator &&
              !record.request &&
              !record.reviewWaitingNotice &&
              !(await reviewRouteAvailable(
                deps.claims,
                client,
                admission,
                repositoryScope(policy, observed.repository, 'review-request'),
                slice ?? new DiscoveryBudget(20_000, authority.signal),
              ))
            )
              return;
            if (observed.status === 'ready' && record.sessionCreation?.verified) {
              const copy = structuredClone(record);
              await current.store.identities.resolve(policy, client, 'review-feedback', true);
              const event = await scanReviewFeedback(
                copy,
                deps,
                client,
                policy,
                current.sessionStorage,
              );
              return { observed, feedback: copy.feedback, eventId: event?.id };
            }
            return { observed };
          },
          async ({ state, record, save, signal: commitSignal }, observation, pollRouting) => {
            if (!observation) return target ? { status: 'unchanged', target: url } : undefined;
            const { observed } = observation;
            const assertCurrent = async () => {
              commitSignal.throwIfAborted();
              await fresh();
            };
            const admission = record.reviewAdmission!;
            if (observed.status !== 'ready') {
              if (observed.status === 'waiting-ci') {
                if (!scheduledNext) waiting.push({ target: url, code: observed.status });
                else {
                  sawWaiting = true;
                  if (!record.request && !record.reviewWaitingNotice) {
                    await assertCurrent();
                    record.reviewWaitingNotice = true;
                    await save();
                    notices.push({ target: url, code: observed.status });
                  }
                }
              }
              if (target)
                return {
                  status: observed.status,
                  target: url,
                  ...(waiting.length ? { presentation: reviewIntake('waiting', waiting) } : {}),
                };
              return;
            }
            if (record.sessionCreation?.verified) {
              if (observation.feedback) {
                record.feedback = observation.feedback;
                await save();
              }
              const event = record.feedback?.events.find((e) => e.id === observation.eventId);
              if (event && record.reviewObservation === observed.fingerprint) {
                const authorizeInput = async () => {
                  await authorizeFeedback({
                    conversation: true,
                    record,
                    event,
                    intake: admission,
                    policy,
                    provider: client,
                    assertCurrent,
                  });
                };
                await authorizeInput();
                return deps.credential.use(authority, (request) =>
                  advanceFeedbackTurn({
                    record,
                    event,
                    request,
                    config: deps.config(),
                    save,
                    assertCurrent,
                    authorizeInput,
                    sourcePresentation: feedbackPresentation(
                      event,
                      admission.repository.owner.login + '/' + admission.repository.name,
                      'review-request',
                    ),
                  }),
                );
              }
            }
            const fingerprint = observed.fingerprint!;
            if (
              record.sessionCreation?.verified &&
              record.reviewObservation === fingerprint &&
              !record.nativeTurns?.some((e) => e.role === 'review')
            ) {
              if (target) return { status: 'unchanged', target: url };
              return;
            }
            if (!record.request) {
              if (admission.origin.kind === 'request') {
                if (
                  openClawCapacity(state, policy.maxConcurrentItems, state.issuePickup).available <
                  1
                ) {
                  waiting.push({ target: url, code: 'at-capacity' });
                  if (target)
                    return {
                      status: 'at-capacity',
                      target,
                      presentation: reviewIntake('waiting', waiting),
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
                    openClawCapacity(state, policy.maxConcurrentItems, state.issuePickup)
                      .available > 0,
                });
                if (!['local', 'owned'].includes(decision.status)) {
                  if (target) return { ...decision, target: url };
                  return;
                }
                if (record.claimId !== decision.winnerId) {
                  record.claimId = decision.winnerId;
                  await save();
                }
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
                return pollRouting(
                  () =>
                    client.getReviewRoutingContext(
                      admission.repository.owner.login,
                      admission.repository.name,
                      admission.issue.number,
                    ),
                  async ({ record, save }, context) => {
                    record.routingInstructions = instructions;
                    record.context = JSON.stringify(context);
                    record.reviewAdmission!.head = observed.ci.head;
                    record.manifestDigest = manifestDigest;
                    await save();
                    return {
                      status: 'routing-required',
                      target: url,
                      context,
                      guidance: reviewRoutingGuidance,
                      rubric: modelRoutingRubric,
                      instructions: routingInstructionsGuidance,
                      routingInstructions: routingInstructionsReference(instructions),
                    };
                  },
                );
              }
              if (
                !target ||
                !record.context ||
                admission.head !== observed.ci.head ||
                manifestDigest !== record.manifestDigest
              )
                throw new Error('review-preparation-stale');
              assertRoutingInstructions(instructions, record.routingInstructions);
              if (input.overrides && !manual) throw new Error('review-operator-selection-required');
              const routing = reviewModelRouting({
                models: manifest.models,
                manifestDigest,
                runtime: 'openclaw',
                context: JSON.parse(record.context),
                assessment: input.assessment,
                overrides: input.overrides ?? admission.selections,
              });
              if (!('candidate' in routing)) throw new Error(routing.code);
              record.routing = JSON.stringify(routing);
              record.request = {
                key: 'agent:' + manifest.agent.id + ':dashboard:agent-system-review-' + record.id,
                idempotencyKey: record.id,
                agentId: manifest.agent.id,
                label: reviewOpening(admission, url, observed.item.title, input.title).title,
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
              await assertCurrent();
              await save();
            }
            const verifyEvidence = async (retained: boolean) => {
              const live = await observeReview(admission, client, policy, retained);
              if (live.status !== 'ready' || live.fingerprint !== observed.fingerprint)
                throw new Error('review-evidence-changed');
            };
            const deliver = async ({ record, save, signal }: Locked<OpenClawDispatchRecord>) => {
              const admission = record.reviewAdmission!;
              const resumed = !!record.reviewObservation;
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
                  assertCurrent: async () => {
                    signal.throwIfAborted();
                    await fresh();
                  },
                  prepare: async () => ({
                    runId: automationHash([record.id, fingerprint, caller.runId]),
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
                    record.nativeTurns = [{ role: 'review', turn }];
                    admission.head = observed.ci.head;
                    admission.baseRef = observed.item.pullRequest!.baseRef;
                    record.reviewObservation = fingerprint;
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
                return {
                  status: receipt.status,
                  target: url,
                  presentation: reviewIntake(
                    receipt.status === 'delivered'
                      ? resumed
                        ? 'resumed'
                        : 'created'
                      : 'obstacles',
                    [
                      {
                        target: url,
                        chat,
                        ...(receipt.status === 'delivered' ? {} : { code: receipt.status }),
                      },
                    ],
                  ),
                };
              });
              if (!target && ['pending', 'busy'].includes(delivery.status)) {
                waiting.push({ target: url, code: delivery.status });
                return;
              }
              return delivery;
            };
            const beforeDelivery = (poll: Poll<OpenClawDispatchRecord>) =>
              poll(() => verifyEvidence(true), deliver);
            if (record.sessionCreation?.verified) return beforeDelivery(pollRouting);
            return pollRouting(
              () => verifyEvidence(false),
              async ({ record, save }, _observation, poll) => {
                await createIssueSession({
                  record,
                  save,
                  credential: new OpenClawDispatchContext(deps).guardedCredential(fresh),
                  authority,
                  config: deps.config(),
                });
                return beforeDelivery(poll);
              },
            );
          },
        );
      },
      onError(record, error) {
        if (target) throw error;
        obstacles.push({
          target: reviewTarget(record),
          code: reviewDiscoveryFailure(error, 'review-operation-failed', budget).code,
        });
      },
      finish() {
        if (visited < candidates.length && budget && budget.remaining <= 500)
          obstacles.push({ code: 'review-observation-budget-exhausted' });
        return {
          status: obstacles.length ? 'obstacles' : 'unchanged',
          ...(obstacles.length ? { obstacles } : {}),
          ...(sawWaiting && !obstacles.length && !waiting.length
            ? {}
            : {
                presentation: reviewIntake(
                  obstacles.length ? 'obstacles' : waiting.length ? 'waiting' : 'empty',
                  [...obstacles, ...waiting],
                ),
              }),
        };
      },
    });
  });
  const result = typeof step === 'function' ? await step() : step;
  if (!notices.length) return result;
  return {
    ...result,
    presentation: [
      reviewIntake('waiting', notices),
      'presentation' in result && result.presentation,
    ]
      .filter(Boolean)
      .join('\n\n'),
  };
}
