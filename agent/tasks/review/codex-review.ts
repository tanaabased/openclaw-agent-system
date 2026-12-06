import manualReviewLaunch from './manual-review-launch.ts';
import resolveGitWorktreeLayout from '../../../tools/git/worktree-layout.ts';
import {
  reviewIntake,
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
import { codexTaskOwnerCandidates, selectCodexTaskOwner } from '../context/codex-turn-task.ts';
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
import acceptCodexIntakeOccurrence, {
  registerVerifiedScan,
} from '../../codex-intake-occurrence.ts';
import { automationHash } from '../../automation-hash.ts';
import reviewModelRouting, { reviewRoutingGuidance } from '../../models/review-model-routing.ts';
import { modelRoutingRubric } from '../../models/model-routing.ts';
import routingInstructions, {
  assertRoutingInstructions,
  routingInstructionsGuidance,
  routingInstructionsReference,
} from '../../models/routing-instructions.ts';
import { admitReview, reviewKey } from './review-admission.ts';
import observeReview from './review-observation.ts';
import reviewCandidates from './review-polling.ts';
import reviewClaimSource from './review-claim-source.ts';
import workflowFailure from '../workflow-failure.ts';
import reviewContext, {
  readCommittedReviewContext,
  reviewOpening,
  reviewTarget,
} from './review-context.ts';
import withLifecycleJournal, {
  type LifecycleJournal,
} from '../dispatch/assignment-lifecycle-journal.ts';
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
import reconcileRetirementEffects from '../retirement/reconcile-retirement-effects.ts';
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
  const inspectOccurrence = async (previousId?: string) => {
    const inspect = (turnId: string) =>
      (deps.activation ?? inspectCodexReviewActivation)(pluginData, deps, previousId === turnId);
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
  const retain = async (
    admission: ReturnType<typeof admitReview>,
    state: DispatchState,
    save: () => Promise<void>,
    signal: AbortSignal,
    scanOwners?: Map<string, string>,
  ) => {
    if (state.records.some((entry) => entry.id === admission.id)) return false;
    const key = reviewKey(admission);
    const existing = state.records.find(
      (entry) => entry.issueKey === key && !entry.reset && !entry.supersededBy,
    );
    if (existing?.request) return false;
    if (scanOwners && existing?.id !== scanOwners.get(key)) throw new Error('review-owner-changed');
    await fresh(signal);
    if (existing) existing.supersededBy = admission.id;
    state.records.push({
      id: admission.id,
      reviewAdmission: admission,
      issueKey: key,
      sourceThreadId: caller,
      createdAt: admission.admittedAt,
      manifestDigest: current.digest,
    });
    await save();
    scanOwners?.set(key, admission.id);
    return true;
  };
  try {
    if (input.operation === 'scan') {
      const now = Date.now();
      const { occurrence, activation, resetGeneration } = await journal.observeIntake(
        async (state, save) => {
          const { occurrence, activation } = await inspectOccurrence(state.run?.id);
          await acceptCodexIntakeOccurrence(state, occurrence, async () => activation, save);
          return { occurrence, activation, resetGeneration: state.resetGeneration };
        },
      );
      const before = await journal.read();
      if (before.resetGeneration !== resetGeneration)
        throw new Error('notification-reset-stale-operation');
      const owners = new Map(
        before.records
          .filter((r) => r.reviewAdmission && !r.reset && !r.supersededBy)
          .map((r) => [r.issueKey, r.id]),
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
          await journal.exclusive(async (state, save, commitSignal) => {
            if (state.resetGeneration !== resetGeneration)
              throw new Error('notification-reset-stale-operation');
            if (await retain(admission, state, save, commitSignal, owners)) admitted++;
          });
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
          'Continue review next to observe retained CI and eligible work. No waiting announcement is needed. Continue even if native project inventory is unavailable.',
      };
    }
    const verifyOwnerCheckout = (
      owner: NonNullable<Awaited<ReturnType<typeof selectCodexTaskOwner>>>,
    ) => {
      const { record, native } = owner;
      if (!record.request) throw new Error('review-native-creation-unverified');
      return record.project
        ? verifyDispatchWorktree(
            record.project,
            native.cwd,
            `${record.reviewAdmission!.repository.owner.login}/${record.reviewAdmission!.repository.name}`,
            deps.git,
          )
        : undefined;
    };
    if (input.operation === 'context') {
      return await readCommittedReviewContext(
        journal,
        (records, verified) => {
          const candidates = codexTaskOwnerCandidates(records, caller);
          // An unreconciled child proves ownership from its native creation prompt and parent.
          return verified
            ? candidates.filter(
                (r) =>
                  r.threadId === caller ||
                  (r.sourceThreadId === verified.sourceThreadId &&
                    r.request?.prompt === verified.request?.prompt),
              )
            : candidates;
        },
        async (records) => {
          const owner = await selectCodexTaskOwner(records, caller, native.find);
          if (!owner?.record.reviewAdmission) throw new Error('review-native-owner-required');
          const signal = new AbortController().signal;
          await connect(signal);
          const path = await verifyOwnerCheckout(owner);
          const result = await reviewContext({
            record: { ...owner.record, worktree: path },
            manifest: current.manifest,
            workspace: current.workspace,
            resolveSkill: (id) => native.assessmentSkill(path ?? current.workspace, id),
          });
          await fresh(signal);
          return { owner: owner.record, context: result };
        },
      );
    }
    const selectTarget = (records: DispatchState['records']) => {
      const selected = input.target
        ? records.filter(
            (record) =>
              record.reviewAdmission &&
              reviewTarget(record) === input.target &&
              !record.reset &&
              !record.supersededBy,
          )
        : [];
      if (selected.length > 1) throw new Error('review-target-ambiguous');
      return selected[0];
    };
    const operatorFor = (record?: DispatchState['records'][number]) =>
      ['launch', 'retire'].includes(input.operation) ||
      (record?.reviewAdmission?.origin.kind === 'operator' && record.sourceThreadId === caller);
    if (input.operation === 'launch') {
      const target = input.target;
      if (!target) throw new Error('review-operator-target-required');
      return await manualReviewLaunch(
        journal,
        (state) => selectTarget(state.records),
        async () => {
          const operatorInput = await native.operatorInput(caller);
          const client = await connect(new AbortController().signal);
          const match =
            /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9]\d*)$/u.exec(
              target,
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
            now: Date.now(),
          });
          if (input.overrides) admission.selections = input.overrides;
          return { admission, operatorInput };
        },
        async ({ admission, operatorInput }, selected, state, save, signal) => {
          const live = await native.operatorInput(caller);
          if (live.turnId !== operatorInput.turnId || live.inputId !== operatorInput.inputId)
            throw new Error('review-operator-input-changed');
          await fresh(signal);
          if (!selected) await retain(admission, state, save, signal);
          else if (
            input.overrides &&
            automationHash(selected.reviewAdmission!.selections) !== automationHash(input.overrides)
          )
            throw new Error('review-saved-selection-conflict');
          return {
            status: 'admitted',
            target,
            instruction: 'Continue review next with this target for CI readiness and routing.',
          };
        },
      );
    }
    if (input.operation === 'next' || input.operation === 'retire') {
      const snapshot = await journal.read();
      const effects = snapshot.retirementEffects?.filter((effect) => effect.kind === 'review');
      if (effects?.length) {
        const target = selectTarget(snapshot.records);
        if (input.operation === 'retire' && !target)
          throw new Error('review-operator-target-required');
        if (operatorFor(target)) await native.operatorInput(caller);
        else await inspectOccurrence(snapshot.run?.id);
        const client = await connect(new AbortController().signal);
        await reconcileRetirementEffects(
          journal,
          { ...snapshot, retirementEffects: effects },
          {
            comments: async () => {
              throw new Error('review-retirement-wrong-effect');
            },
            delivery: async () => {
              throw new Error('review-retirement-wrong-effect');
            },
            review: async () => client,
          },
        );
      }
    }
    let reviewTurn: Awaited<ReturnType<typeof native.occurrence>> | undefined;
    const assertReviewTurn = async (state: DispatchState) => {
      if (!reviewTurn) return;
      const active =
        state.run?.automationId === reviewTurn.automationId
          ? state.run
          : await native.occurrence(caller);
      if (active.automationId !== reviewTurn.automationId || active.id !== reviewTurn.id)
        throw new Error('dispatch-occurrence-mismatch');
    };
    const reviewPlacement = async () => {
      if (input.operation !== 'prepare' || !input.target) return;
      const state = await journal.readManaged();
      const selected = selectTarget(state.records);
      const repository = selected?.reviewAdmission?.repository;
      if (!selected?.context || selected.request || selected.denial || !repository) return;
      const projects = deps.readProjects
        ? await deps.readProjects()
        : connection &&
          (await readCodexNativeInventory(connection.request, caller)).projects?.projects;
      if (!Array.isArray(projects) || !projects.length) return;
      if (operatorFor(selected)) await native.operatorInput(caller);
      else await inspectOccurrence(state.run?.id);
      const slug = `${repository.owner.login}/${repository.name}`;
      const project = await findDispatchProject(
        {
          projects,
          repository: slug,
          workspace: current.workspace,
          explicitPath: configuredDispatchProjectPath(
            resolveGitWorktreeLayout(current.workspace, current.manifest.git?.worktrees ?? {}),
            'github-' + repository.databaseId,
            repository.name,
          ),
          skipIneligiblePaths: true,
        },
        deps.git,
      ).catch((error: unknown) => {
        if (
          error instanceof Error &&
          [
            'dispatch-project-ambiguous',
            'dispatch-project-inventory-invalid',
            'dispatch-project-inventory-unavailable',
          ].includes(error.message)
        )
          return undefined;
        throw error;
      });
      if (project) return { slug, nodeId: repository.nodeId, project };
    };
    const placement = await reviewPlacement();
    const run = async (
      state: DispatchState,
      save: () => Promise<void>,
      signal: AbortSignal,
      lifecycle?: LifecycleJournal,
    ) => {
      const now = Date.now();
      const selected = selectTarget(state.records);
      const currentOwner =
        ['publish', 'reconcile'].includes(input.operation) && !input.target
          ? await selectCodexTaskOwner(state.records, caller, native.find)
          : undefined;
      if (currentOwner && !currentOwner.record.reviewAdmission)
        throw new Error('review-native-owner-required');
      const record = currentOwner?.record ?? selected;
      const operator = operatorFor(record);
      let turnId: string;
      let baseline:
        Awaited<ReturnType<typeof inspectCodexReviewActivation>>['baseline'] | undefined;
      let operatorInput: Awaited<ReturnType<typeof native.operatorInput>> | undefined;
      if (currentOwner) turnId = currentOwner.native.turnId!;
      else if (operator) {
        operatorInput = await native.operatorInput(caller);
        turnId = operatorInput.turnId;
      } else {
        const { occurrence, activation } = await inspectOccurrence(state.run?.id);
        if (lifecycle && state.run?.id !== occurrence.id)
          await registerVerifiedScan(journal, state, occurrence);
        else await acceptCodexIntakeOccurrence(state, occurrence, async () => activation, save);
        reviewTurn = occurrence;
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
      if (currentOwner) {
        if (input.target || input.overrides || input.assessment || input.title)
          throw new Error('review-owner-selectors-forbidden');
        const owned = currentOwner.record;
        await verifyOwnerCheckout(currentOwner);
        return publishOwnedReview(
          owned,
          input,
          turnId,
          client,
          policy,
          () => fresh(signal),
          save,
          journal,
          state.resetGeneration,
          async (live) => {
            const owner = await selectCodexTaskOwner(live.records, caller, native.find);
            if (owner?.record.id !== owned.id || owner.native.turnId !== turnId)
              throw new Error('review-owner-changed');
            await verifyOwnerCheckout(owner);
          },
        );
      }
      if (input.operation === 'publish') throw new Error('review-native-owner-required');
      if (input.operation === 'retire') {
        if (!record || !operatorInput) throw new Error('review-operator-target-required');
        lifecycle!.watch(record.id);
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
        const retirement = await retireCodexReviews({
          lifecycle: lifecycle!,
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
      const retainLease = input.operation === 'prepare' && !operator;
      const visit = reviewCandidates(journal, { state, save, signal }, candidates, {
        retainLease,
        async fresh(signal, live) {
          await assertReviewTurn(live);
          await fresh(signal);
        },
        async visit({ record: pending, save, signal, state }, poll) {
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
                return;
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
                return;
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
            const reconciled = () =>
              started || record
                ? {
                    status: 'reconciled',
                    target,
                    threadId: found.id,
                    ...(started
                      ? { presentation: reviewIntake('created', [{ target, chat }]) }
                      : {}),
                  }
                : undefined;
            const beforeTurnId = found.turnId;
            if (pending.nativeInactive && beforeTurnId) {
              return poll(
                () => observeReview(admission, client, policy, true),
                async ({ record: pending, save, signal }, observed) => {
                  const admission = pending.reviewAdmission!;
                  if (observed.status === 'waiting-ci')
                    waiting.push({ target, chat, code: observed.status });
                  const fingerprint = observed.fingerprint ?? observed.status;
                  if (
                    pending.reviewObservation &&
                    observed.legacyFingerprints?.includes(pending.reviewObservation)
                  ) {
                    pending.reviewObservation = fingerprint;
                    await save();
                  } else if (pending.reviewObservation !== fingerprint) {
                    if (observed.status === 'ready' && observed.item.itemType === 'pull-request') {
                      {
                        const live = await native.find({
                          sourceThreadId: pending.sourceThreadId,
                          threadId: found.id,
                          prompt: pending.request!.prompt,
                          createdAfter: pending.createdAt,
                        });
                        if (
                          !live ||
                          live.id !== found.id ||
                          live.turnId !== beforeTurnId ||
                          !live.turnEnded ||
                          !['idle', 'notLoaded'].includes(live.status)
                        )
                          return reconciled();
                      }
                      const attempt = {
                        id: automationHash([pending.id, fingerprint, turnId]),
                        sourceThreadId: caller,
                        sourceTurnId: turnId,
                        beforeTurnId,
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
                        nativeHandoff: codexNativeHandoff(
                          'send_message_to_thread',
                          attempt.request,
                        ),
                      };
                    }
                    pending.reviewObservation = fingerprint;
                    await save();
                  }
                  return reconciled();
                },
              );
            }
            return reconciled();
          }
          return poll(
            () => observeReview(admission, client, policy),
            async ({ state, record: pending, save, signal }, observation, pollRouting) => {
              const admission = pending.reviewAdmission!;
              if (observation.status !== 'ready') {
                if (observation.status === 'waiting-ci')
                  waiting.push({ target, code: 'waiting-ci' });
                if (record)
                  return {
                    status: observation.status,
                    target,
                    ...(waiting.length ? { presentation: reviewIntake('waiting', waiting) } : {}),
                  };
                return;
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
                return;
              }
              const item = observation.item;
              if (item.itemType !== 'pull-request')
                throw new Error('review-open-pull-request-required');
              const { repository } = observation;
              // Preparation charges the current occurrence. Never spend a sibling run's budget.
              if (input.operation === 'prepare' && !operator && state.run?.id !== turnId)
                throw new Error('dispatch-occurrence-mismatch');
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
                if (!operator && state.run && state.run.actions >= 12)
                  return { status: 'occurrence-budget-exhausted' };
                if (
                  !record ||
                  !pending.context ||
                  admission.head !== item.pullRequest.headSha ||
                  pending.manifestDigest !== current.digest
                )
                  throw new Error('review-preparation-stale');
                const instructions = await routingInstructions({
                  configuration: current.manifest.models?.routing,
                  workspace: current.workspace,
                  observedAt: now,
                  resolveSkill: (id) => native.assessmentSkill(current.workspace, id),
                });
                assertRoutingInstructions(instructions, pending.routingInstructions);
                if (input.overrides && !operator)
                  throw new Error('review-operator-selection-required');
                const project =
                  placement?.nodeId === repository.nodeId &&
                  placement.slug === `${repository.owner.login}/${repository.name}`
                    ? placement.project
                    : undefined;
                let settings: { model: string; thinking: string };
                if (pending.creationFailure) {
                  settings = pending.creationFailure;
                } else {
                  const routing = reviewModelRouting({
                    models: current.manifest.models,
                    manifestDigest: current.digest,
                    runtime: 'codex',
                    context: JSON.parse(pending.context),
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
                  ...reviewOpening(admission, target, item.title, input.title),
                  model: settings.model,
                  thinking: settings.thinking,
                  target: project
                    ? { type: 'project', projectId: project.id, environment: { type: 'local' } }
                    : { type: 'projectless' },
                };
                await fresh(signal);
                if (!operator && state.run) state.run.actions++;
                await save();
                return {
                  status: 'prepared',
                  target,
                  nativeHandoff: codexNativeHandoff('create_thread', pending.request),
                };
              }
              const head = item.pullRequest.headSha;
              return pollRouting(
                () =>
                  client.getReviewRoutingContext(
                    repository.owner.login,
                    repository.name,
                    item.number,
                  ),
                async ({ record: pending, save }, context) => {
                  delete pending.project;
                  pending.reviewAdmission!.head = head;
                  pending.context = JSON.stringify(context);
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
                      head,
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
                      'If native list_projects is available, call it in this turn before review prepare. Continue without it if unavailable. Do not copy the inventory.',
                    context,
                    guidance: reviewRoutingGuidance,
                    rubric: modelRoutingRubric,
                    instructions: routingInstructionsGuidance,
                    routingInstructions: routingInstructionsReference(pending.routingInstructions),
                  };
                },
              );
            },
          );
        },
        onError(pending, error) {
          if (record) throw error;

          obstacles.push({
            target: reviewTarget(pending),
            code: workflowFailure(error, 'review-operation-failed').code,
          });
        },
        finish() {
          const presentation = reviewIntake(
            obstacles.length ? 'obstacles' : waiting.length ? 'waiting' : 'empty',
            [...obstacles, ...waiting],
          );
          return {
            status: obstacles.length ? 'obstacles' : 'unchanged',
            presentation,
            ...(baseline && reviewTurn && !obstacles.length
              ? {
                  quietResponse: codexHeartbeatEnvelope(
                    reviewTurn.automationId,
                    presentation,
                    false,
                  ),
                }
              : {}),
            ...(obstacles.length ? { obstacles } : {}),
          };
        },
      });
      return retainLease ? visit() : visit;
    };
    const step =
      input.operation === 'next' || input.operation === 'retire'
        ? await withLifecycleJournal(journal, run, undefined, assertReviewTurn)
        : await journal.exclusive(run);
    return typeof step === 'function' ? await step() : step;
  } finally {
    await connection?.close();
  }
}
