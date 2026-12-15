import { dispatchOwner } from '../dispatch/dispatch-state.ts';
import codexCommit from '../../codex-commit.ts';
import { isDeepStrictEqual } from 'node:util';
import resolveGitWorktreeLayout from '../../../tools/git/worktree-layout.ts';
import {
  reviewIntake,
  reviewScanStatus,
  type ReviewNoticeItem,
} from '../../../channels/github/presentation/review.ts';
import { parseReviewRequest } from '../../../tools/dispatch/review-schema.ts';
import GitHubWorkEventClient from '../../../channels/github/provider/work-event-client.ts';
import discoverReviews from './discover-reviews.ts';
import repositoryScope from '../../../channels/github/repository-scope.ts';
import GitHubAssignmentClaimClient from '../../../channels/github/provider/assignment-claim-client.ts';
import publishOwnedReview from './publish-owned-review.ts';
import connectCodexGitHubAccount from '../../codex-github-client.ts';
import { readCodexNativeInventory } from '../../codex-native-inventory.ts';
import { connectCodexThreads } from '../../codex-thread-client.ts';
import {
  selectCodexTaskContext,
  type CodexTaskContextDependencies,
} from '../context/codex-task-context.ts';
import { selectCodexTaskOwner } from '../context/codex-turn-task.ts';
import { codexDispatchNative } from '../dispatch/codex-dispatch-native.ts';
import {
  configuredDispatchProjectPath,
  findDispatchProject,
  verifyDispatchWorktree,
  type DispatchGit,
} from '../dispatch/codex-dispatch-project.ts';
import { codexNativeHandoff } from '../dispatch/codex-dispatch-handoff.ts';
import { codexInstanceStore } from '../dispatch/codex-assignment-claims.ts';
import {
  selectAssignmentClaim,
  acceptAssignmentClaim,
  type ClaimClient,
} from '../dispatch/assignment-claim.ts';
import { recordUnsubmittedCreation } from '../dispatch/codex-dispatch-unsubmitted.ts';
import type { DispatchState } from '../dispatch/codex-dispatch-state.ts';
import codexCapacity from '../dispatch/codex-capacity.ts';
import { inspectCodexReviewActivation } from '../../automations/codex-automation-activation.ts';
import acceptCodexIntakeOccurrence from '../../codex-intake-occurrence.ts';
import { automationHash } from '../../automation-hash.ts';
import reviewModelRouting, { reviewRoutingGuidance } from '../../models/review-model-routing.ts';
import { modelRoutingRubric } from '../../models/model-routing.ts';
import routingInstructions, {
  assertRoutingInstructions,
  routingInstructionsGuidance,
  routingInstructionsReference,
} from '../../models/routing-instructions.ts';
import { admitReview, reviewKey } from './review-admission.ts';
import observeReview, { reviewObserved } from './review-observation.ts';
import reviewClaimSource from './review-claim-source.ts';
import workflowFailure from '../workflow-failure.ts';
import {
  codexReviewContext,
  reviewOpening,
  reviewPreparationContext,
  reviewTarget,
} from './review-context.ts';
import retireCodexReviews from './codex-review-retirement.ts';
import codexRetirementNative from '../retirement/codex-retirement-native.ts';
import {
  codexCleanupConfiguration,
  type CleanupConfiguration,
} from '../../cleanup-configuration.ts';
import { resolve } from 'node:path';
import codexContinuationNative from '../implementation/codex-continuation-native.ts';
import deliverTaskInput from '../context/task-input-delivery.ts';
import assignmentRetirement from '../retirement/assignment-retirement.ts';
import { reconcileRetirementSnapshot } from '../retirement/reconcile-retirement-effects.ts';
import { codexHeartbeatEnvelope } from '../../codex-heartbeat.ts';
import codexSessionSettings from '../../models/codex-session-settings.ts';

type ReviewClient = Pick<
  GitHubWorkEventClient,
  | 'identity'
  | 'resolveIdentity'
  | 'resolveIdentities'
  | 'getItem'
  | 'getRepository'
  | 'discoverAssigned'
  | 'listAssignmentEvents'
  | 'discoverReviewRequests'
  | 'getReviewCI'
  | 'getReviewRoutingContext'
> & {
  reviewRequests: Pick<GitHubWorkEventClient['reviewRequests'], 'current' | 'latest'>;
  reviews: Pick<GitHubWorkEventClient['reviews'], 'getReviewComments' | 'listReviews' | 'submit'>;
};
export interface CodexReviewDependencies extends CodexTaskContextDependencies {
  threadId?: string;
  native?: ReturnType<typeof codexDispatchNative>;
  connect?: (workspace: string, signal: AbortSignal) => Promise<ReviewClient>;
  claimClient?: ClaimClient;
  activation?: typeof inspectCodexReviewActivation;
  git?: DispatchGit;
  readProjects?: () => Promise<unknown>;
  readCleanupConfiguration?: () => Promise<CleanupConfiguration>;
  retirementNative?: ReturnType<typeof codexRetirementNative>;
  continuationNative?: ReturnType<typeof codexContinuationNative>;
}

/** review-specific admission composes the existing native dispatch and effect owners. */
export default async function codexReview(
  pluginData: string,
  raw: Record<string, unknown>,
  deps: CodexReviewDependencies = {},
) {
  const authored = { ...raw };
  delete authored.projects;
  delete authored.threads;
  const input = parseReviewRequest(authored);
  if (input.operation === 'check') throw new Error('review-condition-openclaw-only');
  const caller = deps.threadId ?? process.env.CODEX_THREAD_ID;
  if (!caller) throw new Error('review-native-caller-required');
  const current = await selectCodexTaskContext(pluginData, deps, { resolvePolicy: false });
  const policy = current.manifest.github?.notifications;
  if (!policy || !policy.runtimes.includes('codex')) throw new Error('review-runtime-disabled');
  const journal = current.journal;
  const connection = deps.native
    ? undefined
    : await connectCodexThreads(current.workspace, current.codexHome);
  const native = deps.native ?? codexDispatchNative(connection!.request);
  const registerOccurrence = async (
    state: Pick<DispatchState, 'reviewRun'>,
    save: () => Promise<void>,
  ) => {
    const inspect = (turnId: string) =>
      (deps.activation ?? inspectCodexReviewActivation)(
        pluginData,
        deps,
        state.reviewRun?.id === turnId,
      );
    let scanActivation: Awaited<ReturnType<typeof inspect>> | undefined;
    const occurrence = await native.occurrence(
      caller,
      input.operation === 'scan'
        ? async (id) => {
            scanActivation = await inspect(id);
            return scanActivation.nativeId;
          }
        : undefined,
    );
    const activation = scanActivation ?? (await inspect(occurrence.id));
    if (activation.threadId !== caller || activation.nativeId !== occurrence.automationId)
      throw new Error('review-native-occurrence-mismatch');
    await acceptCodexIntakeOccurrence(state, occurrence, async () => activation, save, 'reviewRun');
    return { occurrence, activation };
  };
  const connect = async (signal: AbortSignal) => {
    const client = deps.connect
      ? await deps.connect(current.workspace, signal)
      : new GitHubWorkEventClient(
          (await connectCodexGitHubAccount(current.workspace, signal)).account,
        );
    if (
      typeof current.manifest.github?.username !== 'string' ||
      client.identity.login.toLowerCase() !== current.manifest.github.username.toLowerCase()
    )
      throw new Error('review-account-mismatch');
    await current.store.identities.resolve(policy, client, 'review');
    return client;
  };
  const fresh = async (signal: AbortSignal) => {
    signal.throwIfAborted();
    const next = await selectCodexTaskContext(pluginData, deps, {
      resolvePolicy: false,
      inspectionOnly: true,
    });
    if (
      next.workspace !== current.workspace ||
      next.agentId !== current.agentId ||
      next.digest !== current.digest
    )
      throw new Error('review-policy-changed');
  };
  const retain = (
    admission: ReturnType<typeof admitReview>,
    state: DispatchState,
    scanOwners?: Map<string, string>,
  ) => {
    if (state.records.some((entry) => entry.id === admission.id)) return false;
    const key = reviewKey(admission);
    const existing = state.records.find(
      (entry) => entry.issueKey === key && !entry.reset && !entry.supersededBy,
    );
    if (existing?.request) return false;
    if (scanOwners && existing?.id !== scanOwners.get(key)) throw new Error('review-owner-changed');
    if (existing) existing.supersededBy = admission.id;
    state.records.push({
      id: admission.id,
      reviewAdmission: admission,
      issueKey: key,
      sourceThreadId: caller,
      createdAt: admission.admittedAt,
      manifestDigest: current.digest,
    });
    return true;
  };
  const ownerPath = (owner: NonNullable<Awaited<ReturnType<typeof selectCodexTaskOwner>>>) => {
    const { record, native } = owner;
    return record.project
      ? verifyDispatchWorktree(
          record.project,
          native.cwd,
          `${record.reviewAdmission!.repository.owner.login}/${record.reviewAdmission!.repository.name}`,
          deps.git,
        )
      : undefined;
  };
  try {
    if (input.operation === 'context') {
      const signal = new AbortController().signal;
      const select = () => journal.readOwnerSnapshot({ threadId: caller, pending: true });
      const state = await select();
      const possibleOwners = (snapshot: DispatchState) => {
        const active = snapshot.records.filter((r) => !r.reset && !r.supersededBy);
        const bound = active.filter((r) => r.threadId === caller);
        return bound.length ? bound : active.filter((r) => !r.threadId && r.request);
      };
      const candidates = possibleOwners(state);
      const owner = await selectCodexTaskOwner(candidates, caller, native.find);
      if (!owner?.record.reviewAdmission) throw new Error('review-native-owner-required');
      await connect(signal);
      const path = await ownerPath(owner);
      const context = await codexReviewContext({
        record: { ...owner.record, worktree: path },
        manifest: current.manifest,
        workspace: current.workspace,
        resolveSkill: (id) => native.assessmentSkill(path ?? current.workspace, id),
      });
      await fresh(signal);
      const latest = await select();
      if (
        latest.resetGeneration !== state.resetGeneration ||
        !isDeepStrictEqual(candidates.map(dispatchOwner), possibleOwners(latest).map(dispatchOwner))
      )
        throw new Error('review-owner-changed');
      return context;
    }
    if (input.operation === 'scan') {
      const now = Date.now();
      const { occurrence, activation, resetGeneration, owners } = await journal.observeIntake(
        async (state, save, readOwners) => {
          const { records, resetGeneration } = readOwners();
          return {
            ...(await registerOccurrence(state, save)),
            resetGeneration,
            owners: new Map(
              records
                .filter((r) => r.reviewAdmission && !r.reset && !r.supersededBy)
                .map((r) => [r.issueKey, r.id]),
            ),
          };
        },
        'review',
      );
      const signal = new AbortController().signal;
      const client = await connect(signal);
      let admitted = 0;
      const scan = await discoverReviews(
        client,
        policy,
        {
          scope: journal.scope,
          workspaceDir: current.workspace,
          agentId: current.agentId,
        },
        now,
        await activation.baseline(client.identity.login),
        signal,
        async (admission) => {
          await fresh(signal);
          if (
            await journal.checkpoint(
              resetGeneration,
              (state) => retain(admission, state, owners),
              signal,
            )
          ) {
            owners.set(reviewKey(admission), admission.id);
            admitted++;
          }
        },
      );
      if (scan.status === 'failed') {
        const presentation = reviewIntake('failed', scan.obstacles);
        return {
          ...scan,
          admitted,
          presentation,
          response: codexHeartbeatEnvelope(occurrence.automationId, presentation, true),
          instruction: 'Return response unchanged as the final heartbeat.',
        };
      }
      return {
        ...scan,
        admitted,
        ...(scan.obstacles.length
          ? {
              presentation: reviewIntake('obstacles', scan.obstacles),
            }
          : {}),
        instruction:
          'Continue review next to observe retained CI and eligible work; no waiting announcement is needed.',
      };
    }
    let observeRetiredReviews: (() => Promise<void>) | undefined;
    const checks = codexCommit(policy.maxConcurrentItems, undefined, 'review');
    const ownership = !input.target && ['publish', 'reconcile'].includes(input.operation);
    const execute = <T>(
      run: (state: DispatchState, save: () => Promise<void>, signal: AbortSignal) => Promise<T>,
    ) =>
      ownership
        ? journal.ownedReview(caller, run, undefined, () => journal.transaction(run, checks))
        : journal.transaction(run, checks);
    const result = await execute(async (state, save, signal) => {
      const now = Date.now();
      const selected = input.target
        ? state.records.filter(
            (record) =>
              record.reviewAdmission &&
              reviewTarget(record) === input.target &&
              !record.reset &&
              !record.supersededBy,
          )
        : [];
      if (selected.length > 1) throw new Error('review-target-ambiguous');
      if (input.operation === 'prepare' && (!selected[0] || selected[0].retirement))
        throw new Error('review-target-unavailable');
      const currentOwner =
        ['publish', 'reconcile'].includes(input.operation) && !input.target
          ? await selectCodexTaskOwner(state.records, caller, native.find)
          : undefined;
      if (currentOwner && !currentOwner.record.reviewAdmission)
        throw new Error('review-native-owner-required');
      const record = currentOwner?.record ?? selected[0];
      const operator =
        ['launch', 'retire'].includes(input.operation) ||
        (record?.reviewAdmission?.origin.kind === 'operator' && record.sourceThreadId === caller);
      let turnId: string;
      let baseline:
        Awaited<ReturnType<typeof inspectCodexReviewActivation>>['baseline'] | undefined;
      let operatorInput: Awaited<ReturnType<typeof native.operatorInput>> | undefined;
      if (currentOwner) turnId = currentOwner.native.turnId!;
      else if (operator) {
        operatorInput = await native.operatorInput(caller);
        turnId = operatorInput.turnId;
      } else {
        const { occurrence, activation } = await registerOccurrence(state, save);
        turnId = occurrence.id;
        baseline = activation.baseline;
      }
      const client = await connect(signal);
      const claimClient = () => {
        if (deps.claimClient) return deps.claimClient;
        if (!(client instanceof GitHubWorkEventClient))
          throw new Error('review-provider-binding-required');
        return new GitHubAssignmentClaimClient(client);
      };
      const obstacles: Array<{ target?: string; code: string }> = [];
      if (input.operation === 'launch') {
        if (!operatorInput || !input.target) throw new Error('review-operator-target-required');
        const match =
          /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9]\d*)$/u.exec(
            input.target,
          );
        if (!match) throw new Error('review-target-invalid');
        const repository = await client.getRepository(match[1]!, match[2]!);
        const item = await client.getItem(match[1]!, match[2]!, Number(match[3]));
        const admission = admitReview({
          scope: journal.scope,
          workspaceDir: current.workspace,
          agentId: current.agentId,
          identity: client.identity,
          repository,
          item,
          operator: {
            kind: 'operator',
            session: caller,
            turn: operatorInput.turnId,
            input: operatorInput.inputId,
          },
          policy,
          now,
        });
        if (input.overrides) admission.selections = input.overrides;
        if (!selected[0]) {
          await fresh(signal);
          if (retain(admission, state)) await save();
        } else if (
          input.overrides &&
          automationHash(selected[0].reviewAdmission!.selections) !==
            automationHash(input.overrides)
        )
          throw new Error('review-saved-selection-conflict');
        return {
          status: 'admitted',
          target: input.target,
          instruction: 'Continue review next with this target for CI readiness and routing.',
        };
      }
      if (currentOwner) {
        if (input.target || input.overrides || input.assessment || input.title)
          throw new Error('review-owner-selectors-forbidden');
        const owned = currentOwner.record;
        if (!owned.request) throw new Error('review-native-creation-unverified');
        await ownerPath(currentOwner);
        return publishOwnedReview(
          owned,
          input,
          turnId,
          client,
          policy,
          () => fresh(signal),
          save,
          (reserve, submit) =>
            journal.submitReview(
              owned.id,
              signal,
              async (held) => {
                await fresh(held);
                held.throwIfAborted();
                await reserve();
              },
              submit,
            ),
        );
      }
      if (input.operation === 'publish') throw new Error('review-native-owner-required');
      if (input.operation === 'retire') {
        if (!record || !operatorInput) throw new Error('review-operator-target-required');
        record.retirement = assignmentRetirement({
          previous: record.retirement,
          reason: 'operator-requested',
          intakeId: record.id,
          now,
          graceMinutes: 0,
          operatorRequest: {
            at: now,
            targetId: record.id,
            caller,
            turnId,
            inputId: operatorInput.inputId,
          },
        });
        await save();
      }
      if (input.operation === 'next' || input.operation === 'retire') {
        const receipts = (state.retirementEffects ?? []).filter(
          (effect) => effect.kind === 'review',
        );
        if (receipts.length) {
          const generation = state.resetGeneration;
          const snapshot = structuredClone(receipts);
          observeRetiredReviews = () =>
            reconcileRetirementSnapshot(
              journal,
              generation,
              snapshot,
              {
                comments: async () => {
                  throw new Error('review-retirement-wrong-effect');
                },
                delivery: async () => {
                  throw new Error('review-retirement-wrong-effect');
                },
                review: async () => client,
              },
              AbortSignal.timeout(20_000),
            );
        }
        const retirement = await retireCodexReviews({
          current,
          journal,
          state,
          client,
          native,
          retirementNative:
            deps.retirementNative ??
            codexRetirementNative(async (method, args) => {
              if (!connection) throw new Error('review-retirement-native-unavailable');
              return connection.request(method, args);
            }),
          inventory: raw.threads,
          caller,
          turnId,
          now,
          targetId: operator ? record?.id : undefined,
          git: deps.git,
          readConfiguration:
            deps.readCleanupConfiguration ?? (() => codexCleanupConfiguration(pluginData)),
          fresh: () => fresh(signal),
          save,
        });
        if (retirement) return retirement;
        if (input.operation === 'retire')
          return { status: state.records.includes(record!) ? 'retirement-pending' : 'retired' };
      }
      const candidates = record
        ? [record]
        : state.records.filter(
            (entry) =>
              entry.reviewAdmission && !entry.reset && !entry.supersededBy && !entry.retirement,
          );
      const waiting: ReviewNoticeItem[] = [];
      for (const pending of candidates) {
        try {
          if (pending.denial) throw new Error('review-native-approval-denied');
          if (!pending.request && pending.preparationObservation) {
            const denied = await native.intakeDenial(pending, true, undefined, state.records);
            if (denied) {
              pending.denial = { ...denied, observedAt: now };
              await save();
              throw new Error('review-native-approval-denied');
            }
          }
          const admission = pending.reviewAdmission!;
          const target = reviewTarget(pending);
          if (pending.request) {
            const denial = pending.threadId
              ? undefined
              : await native.intakeDenial(pending, false, undefined, state.records);
            if (denial) {
              pending.denial = { ...denial, observedAt: now };
              await save();
              throw new Error('review-native-approval-denied');
            }
            const found = await native.find({
              sourceThreadId: pending.sourceThreadId,
              prompt: pending.request.prompt,
              createdAfter: pending.createdAt,
              ...(pending.threadId ? { threadId: pending.threadId } : {}),
            });
            if (!found) {
              const proof = await native.unsubmittedCreation(
                pending.sourceThreadId,
                {
                  createdAt: pending.createdAt,
                  turnId: pending.preparationTurnId,
                  prompt: pending.request.prompt,
                },
                turnId,
                admission.origin.kind === 'request' ? pending.request : undefined,
              );
              if (proof) {
                await fresh(signal);
                recordUnsubmittedCreation(pending, proof, now);
                await save();
                if (pending.creationFailure?.terminal) throw new Error(pending.blocker);
                return {
                  status: 'creation-unsubmitted',
                  target,
                  instruction:
                    'Native history confirms no chat was created. Use review next to refresh evidence before preparing a new request.',
                };
              }
              if (!record) {
                obstacles.push({ target, code: 'review-creation-uncertain' });
                continue;
              }
              return {
                status: 'creation-uncertain',
                presentation: reviewIntake('obstacles', [
                  { target, code: 'review-creation-uncertain' },
                ]),
                target,
                instruction:
                  'Reconcile native creation. Never repeat the prepared create_thread request.',
              };
            }
            if (pending.project) {
              pending.worktree = await verifyDispatchWorktree(
                pending.project,
                found.cwd,
                `${admission.repository.owner.login}/${admission.repository.name}`,
                deps.git,
              );
            }
            const effective = codexSessionSettings(pending, found);
            const started = !pending.threadId;
            const chat = 'codex://threads/' + encodeURIComponent(found.id);
            pending.threadId = found.id;
            pending.effective = effective;
            pending.nativeInactive =
              ['idle', 'notLoaded'].includes(found.status) && found.turnEnded === true;
            await save();
            if (
              admission.origin.kind === 'request' &&
              pending.claimId &&
              !pending.claimAccepted &&
              !pending.reviewPublication?.attempted
            ) {
              await acceptAssignmentClaim({
                store: codexInstanceStore(pluginData),
                client: claimClient(),
                source: reviewClaimSource(admission),
                nativeReceipt: found.id,
              });
              pending.claimAccepted = true;
              await save();
            }
            if (pending.reviewInput) {
              const reader =
                deps.continuationNative ??
                (connection && codexContinuationNative(connection.request));
              if (!reader) throw new Error('review-input-native-unavailable');
              const receipt = await reader(
                pending.reviewInput.sourceThreadId ?? pending.sourceThreadId,
                pending.reviewInput,
              );
              if (receipt.status !== 'verified') {
                const status = receipt.status === 'blocked' ? 'input-denied' : 'input-uncertain';
                if (record)
                  return {
                    status,
                    target,
                    presentation: reviewIntake('obstacles', [{ target, chat, code: status }]),
                  };
                obstacles.push({ target, code: status });
                continue;
              }
              delete pending.reviewInput;
              delete pending.nativeInactive;
              await save();
              return {
                status: 'reconciled',
                target,
                threadId: found.id,
                presentation: reviewIntake('resumed', [{ target, chat }]),
              };
            }
            if (pending.nativeInactive && found.turnId) {
              const observed = await observeReview(admission, client, policy, true);
              if (observed.status === 'waiting-ci')
                waiting.push({ target, chat, code: observed.status });
              const fingerprint = observed.fingerprint ?? observed.status;
              if (
                pending.reviewObservation &&
                observed.legacyFingerprints?.includes(pending.reviewObservation)
              ) {
                pending.reviewObservation = fingerprint;
                await save();
              } else if (!reviewObserved(pending, observed)) {
                if (observed.status === 'ready' && observed.item.itemType === 'pull-request') {
                  const attempt = {
                    id: automationHash([pending.id, fingerprint, turnId]),
                    sourceThreadId: caller,
                    sourceTurnId: turnId,
                    beforeTurnId: found.turnId,
                    request: {
                      threadId: found.id,
                      prompt:
                        reviewOpening(
                          admission,
                          target,
                          observed.item.title,
                          undefined,
                          observed.requester,
                        ).prompt +
                        '\n\nReviewed revision: ' +
                        observed.ci.head,
                    },
                  };
                  await deliverTaskInput({
                    attempt: undefined,
                    prepare: async () => attempt,
                    retain: (value) => {
                      admission.head = observed.ci.head;
                      admission.baseRef = observed.item.pullRequest!.baseRef;
                      pending.reviewInput = value;
                      pending.reviewObservation = fingerprint;
                      delete pending.nativeInactive;
                    },
                    assertCurrent: () => fresh(signal),
                    save,
                  });
                  return {
                    status: 'evidence-prepared',
                    target,
                    nativeHandoff: codexNativeHandoff('send_message_to_thread', attempt.request),
                  };
                }
                pending.reviewObservation = fingerprint;
                await save();
              }
            }
            if (started || record)
              return {
                status: 'reconciled',
                target,
                threadId: found.id,
                ...(started ? { presentation: reviewIntake('created', [{ target, chat }]) } : {}),
              };
            continue;
          }
          const observation = await observeReview(admission, client, policy);
          if (observation.status !== 'ready') {
            if (observation.status === 'waiting-ci') waiting.push({ target, code: 'waiting-ci' });
            if (record)
              return {
                status: observation.status,
                target,
                ...(waiting.length ? { presentation: reviewIntake('waiting', waiting) } : {}),
              };
            continue;
          }
          if (pending.creationFailure?.terminal) throw new Error(pending.blocker);
          if (
            !operator &&
            codexCapacity(state, policy.maxConcurrentItems, state.issuePickup).available === 0
          ) {
            waiting.push({ target, code: 'at-capacity' });
            if (record)
              return {
                status: 'at-capacity',
                target,
                presentation: reviewIntake('waiting', waiting),
              };
            continue;
          }
          const item = observation.item;
          if (item.itemType !== 'pull-request')
            throw new Error('review-open-pull-request-required');
          const { repository } = observation;
          if (admission.origin.kind === 'request') {
            const route = repositoryScope(policy, repository, 'review-request');
            const decision = await selectAssignmentClaim({
              store: codexInstanceStore(pluginData),
              client: claimClient(),
              source: reviewClaimSource(admission),
              passId: automationHash({ caller, turnId }),
              hasCapacity: true,
              mode: route.decision,
              eligibleInstanceIds: route.eligibleInstanceIds,
            });
            if (!['local', 'owned'].includes(decision.status)) return { ...decision, target };
            if (decision.winnerId) {
              pending.claimId = decision.winnerId;
              await save();
            }
          }
          if (input.operation === 'prepare') {
            if (!operator && state.reviewRun && state.reviewRun.actions >= 12)
              return { status: 'occurrence-budget-exhausted' };
            const context = reviewPreparationContext(
              pending,
              item.pullRequest.headSha,
              current.digest,
            );
            const instructions = await routingInstructions({
              configuration: current.manifest.models?.routing,
              workspace: current.workspace,
              observedAt: now,
              resolveSkill: (id) => native.assessmentSkill(current.workspace, id),
            });
            assertRoutingInstructions(instructions, pending.routingInstructions);
            if (input.overrides && !operator) throw new Error('review-operator-selection-required');
            const projects = deps.readProjects
              ? await deps.readProjects()
              : (await readCodexNativeInventory(connection!.request, caller)).projects?.projects;
            if (projects === undefined) throw new Error('review-project-inventory-required');
            const project = await findDispatchProject(
              {
                projects,
                repository: `${repository.owner.login}/${repository.name}`,
                workspace: current.workspace,
                explicitPath: configuredDispatchProjectPath(
                  resolveGitWorktreeLayout(
                    current.workspace,
                    current.manifest.git?.worktrees ?? {},
                  ),
                  'github-' + repository.databaseId,
                  repository.name,
                ),
                skipIneligiblePaths: true,
              },
              deps.git,
            );
            const routingContext = JSON.parse(context);
            let settings: { model: string; thinking: string };
            if (pending.creationFailure) {
              settings = pending.creationFailure;
            } else {
              const routing = reviewModelRouting({
                models: current.manifest.models,
                manifestDigest: current.digest,
                runtime: 'codex',
                context: routingContext,
                assessment: input.assessment,
                overrides: input.overrides ?? admission.selections,
              });
              if (!('candidate' in routing)) throw new Error(routing.code);
              pending.routing = JSON.stringify(routing);
              settings = routing.candidate;
            }
            admission.head = item.pullRequest.headSha;
            admission.baseRef = item.pullRequest.baseRef;
            pending.sourceThreadId = caller;
            pending.createdAt = now;
            pending.preparationTurnId = turnId;
            pending.creationAfterItemId = await native.intakeBoundary(caller, turnId);
            delete pending.preparationObservation;
            pending.reviewObservation = observation.fingerprint;
            pending.request = {
              ...reviewOpening(
                admission,
                target,
                item.title,
                input.title,
                undefined,
                routingContext.linkedIssueNumber,
              ),
              model: settings.model,
              thinking: settings.thinking,
              target: project
                ? { type: 'project', projectId: project.id, environment: { type: 'local' } }
                : { type: 'projectless' },
            };
            await fresh(signal);
            if (!operator && state.reviewRun) state.reviewRun.actions++;
            await save();
            return {
              status: 'prepared',
              target,
              nativeHandoff: codexNativeHandoff('create_thread', pending.request),
            };
          }
          delete pending.project;
          admission.head = item.pullRequest.headSha;
          pending.context = JSON.stringify(
            await client.getReviewRoutingContext(
              repository.owner.login,
              repository.name,
              item.number,
            ),
          );
          pending.manifestDigest = current.digest;
          pending.routingInstructions = await routingInstructions({
            configuration: current.manifest.models?.routing,
            workspace: current.workspace,
            observedAt: now,
            resolveSkill: (id) => native.assessmentSkill(current.workspace, id),
          });
          pending.preparationObservation = {
            sourceThreadId: caller,
            turnId,
            intakeId: pending.id,
            digest: automationHash({
              context: pending.context,
              head: admission.head,
              manifest: current.digest,
            }),
            at: now,
            runtime: {
              nodeExecutable: process.execPath,
              ...(process.argv0 === 'node' ? { nodeCommand: 'node' as const } : {}),
              entrypoint: resolve(process.argv[1]!),
              pluginData,
            },
            afterItemId: await native.intakeBoundary(caller, turnId),
          };
          await save();
          return {
            status: 'routing-required',
            target,
            instruction:
              'Call native list_projects in this turn before review prepare. Do not copy the inventory.',
            context: JSON.parse(pending.context),
            guidance: reviewRoutingGuidance,
            rubric: modelRoutingRubric,
            instructions: routingInstructionsGuidance,
            routingInstructions: routingInstructionsReference(pending.routingInstructions),
          };
        } catch (error) {
          if (record) throw error;
          signal.throwIfAborted();
          obstacles.push({
            target: reviewTarget(pending),
            code: workflowFailure(error, 'review-operation-failed').code,
          });
        }
      }
      const presentation = reviewIntake(
        obstacles.length ? 'obstacles' : waiting.length ? 'waiting' : 'empty',
        [...obstacles, ...waiting.map((item) => ({ ...item, activity: 'waiting' as const }))],
        {
          status: reviewScanStatus(
            state.records,
            policy.maxConcurrentItems,
            codexCapacity(state, policy.maxConcurrentItems, state.issuePickup),
            await codexInstanceStore(pluginData).read(),
          ),
        },
      );
      return {
        status: obstacles.length ? 'obstacles' : 'unchanged',
        presentation,
        ...(baseline && state.reviewRun?.automationId && !obstacles.length
          ? {
              quietResponse: codexHeartbeatEnvelope(
                state.reviewRun.automationId,
                presentation,
                false,
              ),
            }
          : {}),
        ...(obstacles.length ? { obstacles } : {}),
      };
    });
    // Receipt housekeeping must not hide a handoff the action already prepared.
    if (observeRetiredReviews) {
      try {
        await observeRetiredReviews();
      } catch (error) {
        return {
          ...result,
          retirementReceiptWarning: workflowFailure(error, 'retirement-effect-checkpoint').code,
        };
      }
    }
    return result;
  } finally {
    await connection?.close();
  }
}
