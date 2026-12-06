import { isIssueTask } from '../task-admission.ts';
import codexStorageLocation from '../../storage/codex-storage.ts';
import dispatchCreationStatus from './dispatch-creation-status.ts';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { workflowFeedbackAccepting } from '../../../channels/github/feedback-policy.ts';
import assignmentCard from '../../../channels/github/presentation/assignment-card.ts';
import { recordUnsubmittedCreation } from './codex-dispatch-unsubmitted.ts';
import resolveGitProtocol from '../../../tools/git/protocol.ts';
import { RepositoryPreparationError } from '../../../tools/git/repository-service.ts';
import resolveGitWorktreeLayout from '../../../tools/git/worktree-layout.ts';
import { gitWorktreeRepositoryDirectoryName } from '../../../tools/git/worktree-names.ts';
import { assignmentClaimRoute } from './assignment-claim-source.ts';
import { automationHash } from '../../automation-hash.ts';
import reconcileCodexCapacity from './codex-capacity-reconcile.ts';
import codexCapacity from './codex-capacity.ts';
import { adoptedCodexDelivery } from '../delivery/issue-delivery-state.ts';
import { dispatchCheckDigest } from './codex-dispatch-check.ts';
import {
  code,
  issueUrl,
  repository,
  revalidateDispatchAssignment,
  withNative,
  type CodexDispatchDependencies,
  type CodexDispatchTransaction,
  type CodexDispatchSelection as Selection,
} from './codex-dispatch-context.ts';
import {
  assertDispatchProjectInventory,
  configuredDispatchProjectPath,
  dispatchGit,
  resolveDispatchProject,
  verifyDispatchWorktree,
} from './codex-dispatch-project.ts';
import { failDispatch, notice } from './codex-dispatch-reporting.ts';
import prepareDispatchRepository from './codex-dispatch-repository.ts';
import { type DispatchRecord } from './codex-dispatch-state.ts';
import connectCodexGitHubAccount from '../../codex-github-client.ts';
import { selectCodexTaskContext } from '../context/codex-task-context.ts';
import codexIssueBranch from './codex-issue-branch.ts';
import codexSessionSettings from '../../models/codex-session-settings.ts';
import dispatchContext from './dispatch-context.ts';
import pendingDispatchAssignments, { issueKey } from './dispatch-pending.ts';
import { dispatchRecheckable, repositoryPreparationFailure } from './dispatch-retry.ts';
import dispatchRoutingAssessment from './dispatch-routing-assessment.ts';
import { dispatchStoragePressure } from './dispatch-storage.ts';
import assertDormantAssignmentUnclaimed from './dormant-assignment-claim.ts';
import issueChatTitle from './issue-chat-title.ts';
import verifyIssuePullRequest from '../delivery/issue-pr-selection.ts';
import issueWorkflowMode from '../issue-workflow-mode.ts';
import liveWorkflowPolicy, { WorkflowPolicyHeld } from '../live-workflow-policy.ts';
import {
  dispatchAdmission,
  managedPullRequest,
  type ManagedIssue as IntakeRecord,
} from '../managed-issue.ts';
import resolveModelRoutingRequest from '../../models/model-routing-request.ts';
import { assessmentSchema } from '../../models/model-routing.ts';
import routingInstructions, {
  assertRoutingInstructions,
  routingInstructionsDigest,
  routingInstructionsGuidance,
  routingInstructionsReference,
} from '../../models/routing-instructions.ts';
import workflowFailure from '../workflow-failure.ts';
import deliverTaskInput from '../context/task-input-delivery.ts';
import { codexNativeHandoff } from './codex-dispatch-handoff.ts';
async function verifySelectedPullRequest(
  record: DispatchRecord,
  intake: IntakeRecord,
  tx: CodexDispatchTransaction,
) {
  const selected = record.adoptedPullRequest;
  if (!selected) return;
  const connected = await (tx.deps.deliveryConnect ?? connectCodexGitHubAccount)(
    tx.current.workspace,
    tx.signal,
  );
  await verifyIssuePullRequest(intake, selected, connected.account);
  if (record.project && record.project.commit !== selected.head)
    throw new Error('launch-pr-head-changed');
}
export async function recover(
  current: Selection,
  record: DispatchRecord,
  intake: IntakeRecord,
  deps: CodexDispatchDependencies,
  save: () => Promise<void>,
  threadId = record.threadId ?? record.receiptThreadId,
  purpose: 'assessment' | 'handoff' = 'assessment',
  acceptClaim = true,
  records?: DispatchRecord[],
) {
  if (record.supersededBy) throw new Error('dispatch-task-superseded');
  if (!record.request || !record.project) throw new Error('dispatch-creation-not-prepared');
  const found = await withNative(current, deps, (native) =>
    native.find({
      sourceThreadId: record.sourceThreadId,
      prompt: record.request!.prompt,
      createdAfter: record.createdAt,
      ...(threadId ? { threadId } : {}),
    }),
  );
  if (!found) throw new Error('dispatch-creation-unresolved');
  // identity is retained even when later workspace or model verification fails.
  record.threadId = found.id;
  record.worktree = found.cwd;
  await save();
  await verifyDispatchWorktree(record.project, found.cwd, repository(intake), deps.git, purpose);
  const settings = codexSessionSettings(record, found);
  // native titles may be edited independently of the retained issue identity.
  if (!record.effective) record.dispatchedAt = (deps.now ?? Date.now)();
  record.effective = settings;
  delete record.creationFailure;
  if (record.adoptedPullRequest && !record.delivery && acceptClaim && records) {
    const localBranch = await codexIssueBranch({
      record,
      records,
      intake,
      workspace: current.workspace,
      agentId: current.agentId,
      git: deps.git,
      prepare: true,
      save,
    });
    record.delivery = adoptedCodexDelivery({
      id: record.id,
      repositoryId: intake.repository.nodeId,
      issueId: intake.issue.nodeId,
      threadId: found.id,
      worktree: found.cwd,
      localBranch,
      head: record.project.commit,
      adopted: record.adoptedPullRequest,
    });
  }
  if (record.predecessorId && acceptClaim && records) {
    const predecessor = records.find((r) => r.id === record.predecessorId);
    const admission =
      predecessor && dispatchAdmission(predecessor, (await current.store.read())?.records ?? []);
    if (predecessor && admission && !('initiation' in admission) && deps.claims?.recover) {
      const checked = await revalidateDispatchAssignment(
        current,
        intake,
        deps,
        new AbortController().signal,
        true,
        record,
      );
      const accepted = await deps.claims.recover(
        admission,
        checked.client,
        predecessor,
        record.id,
        'accept',
        found.id,
      );
      if (accepted) {
        record.claimId = accepted.commentId;
        record.claimAccepted = true;
        await save();
      }
    } else if (predecessor?.claimId || predecessor?.claimAccepted)
      throw new Error('claim-recovery-owner-unresolved');
  }
  if (record.blocker !== undefined) {
    delete record.blocker;
  }
  await save();
  if (
    acceptClaim &&
    !('initiation' in intake) &&
    deps.claims &&
    record.claimId &&
    !record.claimAccepted
  ) {
    const { client } = await revalidateDispatchAssignment(
      current,
      intake,
      deps,
      new AbortController().signal,
      true,
      record,
    );
    await deps.claims.accept(intake, client, record);
    record.claimAccepted = true;
    await save();
  }
  return found;
}
async function selectClaim(
  record: DispatchRecord,
  intake: IntakeRecord,
  client: Awaited<ReturnType<typeof revalidateDispatchAssignment>>['client'],
  tx: CodexDispatchTransaction,
) {
  if ('initiation' in intake) return;
  if ((await tx.current.store.consume(intake, record.id)) !== record.id)
    throw new Error('dispatch-assignment-consumed');
  const { state, deps, current, save } = tx;
  const route = assignmentClaimRoute(current.policy!.policy, intake);
  if (!deps.claims) {
    await assertDormantAssignmentUnclaimed(deps.claimStore, intake);
    if (route.decision === 'swarm') throw new Error('claim-runtime-unavailable');
    return;
  }
  const claim = await deps.claims.select({
    mode: route.decision,
    eligibleInstanceIds: route.eligibleInstanceIds,
    intake,
    client,
    threadId: tx.caller,
    turnId: tx.operatorInput?.turnId ?? state.run!.id,
    hasCapacity:
      codexCapacity(
        state,
        current.policy?.policy.maxConcurrentItems ?? 3,
        state.issuePickup,
        intake.evidence?.projectWork?.pickup?.issueNodeId,
      ).available > 0,
  });
  if (claim.status === 'local') return;
  if (claim.status === 'recovery-required')
    throw new Error(claim.code ?? 'claim-recovery-required');
  if (claim.status === 'owned') {
    record.claimId = claim.winnerId;
    await save();
    return;
  }
  record.claimPass = tx.operatorInput?.turnId ?? state.run!.id;
  await save();
  return {
    status: 'claim-waiting' as const,
    changed: false,
    id: record.id,
    claim,
    nextAction: 'next' as const,
  };
}
function launchPrompt(record: DispatchRecord, intake: IntakeRecord) {
  const attempt = (record.creationRecovery?.attempts ?? 0) + 1;
  const card = assignmentCard(
    {
      emoji: '📥',
      item: {
        kind: managedPullRequest(intake) ? 'Pull request' : 'Issue',
        label: repository(intake) + '#' + intake.issue.number,
        url: issueUrl(intake),
      },
      sender: intake.assignment
        ? {
            label: intake.assignment.actor.login,
            url: 'https://github.com/' + intake.assignment.actor.login,
          }
        : undefined,
    },
    attempt > 1 ? `Creation attempt ${attempt}.` : undefined,
  );
  return card;
}
export function unpreparedDispatch(record: DispatchRecord) {
  return (
    !record.request &&
    !record.threadId &&
    !record.receiptThreadId &&
    !record.clientThreadId &&
    !record.worktree &&
    !record.effective &&
    !record.denial &&
    !record.retirement &&
    !record.supersededBy &&
    !record.handoff
  );
}
function creationRecovery(record: DispatchRecord, next: 'prepare' | 'create') {
  const unsubmitted =
    record.creationRecovery?.latest?.kind === 'unsubmitted'
      ? record.creationRecovery.latest
      : undefined;
  const denied =
    record.creationRecovery?.latest?.kind === 'denied' ? record.creationRecovery.latest : undefined;
  const instruction =
    next === 'prepare'
      ? 'Use the current routing result to call dispatch prepare. There is no pending creation to reconcile. Native approval still applies to the next creation.'
      : 'Execute this exact new prepared request at most once; native approval still applies.';
  if (unsubmitted && (!denied || unsubmitted.recoveredAt > denied.recoveredAt))
    return {
      recovery: {
        status: 'verified-unsubmitted' as const,
        previousAttempt: {
          turnId: unsubmitted.turnId,
          createdAt: unsubmitted.createdAt,
          recoveredAt: unsubmitted.recoveredAt,
        },
        instruction:
          'Complete native history verified that the previous prepared request was never submitted to create_thread. Its earlier unresolved status has been reconciled. ' +
          instruction,
      },
    };
  if (record.creationRecovery?.latest?.kind === 'rejected')
    return {
      recovery: {
        status: 'verified-pre-creation-rejection' as const,
        instruction: 'Desktop rejected the earlier request before creating a chat. ' + instruction,
      },
    };
  if (denied)
    return {
      recovery: {
        status: 'verified-denial' as const,
        previousAttempt: {
          turnId: denied.turnId,
          callId: denied.callId,
          recoveredAt: denied.recoveredAt,
          approvedBy: denied.approvedBy,
        },
        instruction:
          'The operator recovered a verified non-executed denial. This is not a replay of an uncertain creation. ' +
          instruction,
      },
    };
  return {};
}
export function dispatchRoutingRequired(
  record: DispatchRecord,
  current: Selection,
  changed: boolean,
) {
  return {
    status: 'routing-required' as const,
    changed,
    id: record.id,
    context: JSON.parse(record.context!),
    assessmentSchema,
    nextAction: 'prepare' as const,
    instruction:
      'No chat creation is pending. Assess the source and call dispatch prepare with this issue target, a title and routing assessment. Create the returned native request once, then reconcile. Do not reconcile before preparation.',
    ...creationRecovery(record, 'prepare'),
    digest: automationHash({
      context: record.context,
      ...(record.adoptedPullRequest ? { adoptedPullRequest: record.adoptedPullRequest } : {}),
      project: record.project,
      manifest: record.manifestDigest,
      instructions:
        record.routingInstructions && routingInstructionsDigest(record.routingInstructions),
    }),
    routing: {
      ...resolveModelRoutingRequest(
        current.manifest.models,
        current.digest,
        { action: 'inspect' },
        'codex',
      ),
      instructions: routingInstructionsReference(record.routingInstructions!),
      instructionsDigest: routingInstructionsDigest(record.routingInstructions!),
      instructionsGuidance: routingInstructionsGuidance,
    },
  };
}
export async function nextDispatch(input: Record<string, unknown>, tx: CodexDispatchTransaction) {
  const { current, deps, state, admitted, activation, now, signal, save, fresh } = tx;
  const fail = (record: DispatchRecord, error: unknown) => failDispatch(record, error, tx);
  const scan = await current.store.read();
  if (!scan) throw new Error('dispatch-intake-record-missing');
  const checked = async (status: 'idle' | 'at-capacity') => {
    state.checked = { at: now, digest: dispatchCheckDigest(state, admitted) };
    await save();
    return { status, changed: false };
  };
  // historical custody is observed independently of provider authorization and checkout availability.
  const observations = state.records
    .filter(
      (entry) =>
        entry.request &&
        !entry.cleanupPending &&
        !entry.supersededBy &&
        !entry.denial &&
        (entry.threadId || entry.receiptThreadId),
    )
    .sort((a, b) => (a.capacityObservation?.at ?? 0) - (b.capacityObservation?.at ?? 0))
    .filter(
      (entry) =>
        !entry.retirement ||
        !entry.capacityObservation ||
        entry.capacityObservation.at + 300000 <= now,
    )
    .slice(0, 12);
  for (const record of observations) {
    try {
      await withNative(current, deps, (native) =>
        reconcileCodexCapacity(record, native, tx.operatorInput?.turnId ?? state.run!.id, now),
      );
    } catch (error) {
      // failure to open the native reader neither proves inactivity nor stops unrelated work.
      delete record.nativeInactive;
      record.capacityObservation = {
        ...record.capacityObservation,
        at: now,
        code: workflowFailure(error, 'dispatch-capacity-observation-unavailable').code,
      };
    }
  }
  if (observations.length) await save();
  const assignments = pendingDispatchAssignments(state, admitted);
  const successors = new Map(
    assignments.flatMap(({ record, intake }) =>
      record && record.intakeId !== intake.id ? [[record.id, intake] as const] : [],
    ),
  );
  for (const pending of state.records.filter(
    (record) =>
      isIssueTask(record) &&
      (record.retryAfter ?? 0) <= now &&
      !record.denial &&
      !record.supersededBy &&
      !record.retirement &&
      !record.handoff &&
      record.request &&
      (!record.effective || (deps.claims && record.claimId && !record.claimAccepted)) &&
      (record.blocker === undefined ||
        record.blocker === 'dispatch-intake-record-missing' ||
        record.blocker === 'dispatch-assignment-superseded' ||
        (dispatchCreationStatus(record) !== 'blocked' &&
          (Boolean(record.retry) || dispatchRecheckable(record.blocker))) ||
        (successors.has(record.id) &&
          ['dispatch-assignment-removed', 'dispatch-issue-closed'].includes(record.blocker))),
  )) {
    const intake = dispatchAdmission(pending, admitted.records);
    if (!intake) continue;
    try {
      await revalidateDispatchAssignment(current, intake, deps, signal);
      await recover(
        current,
        pending,
        intake,
        deps,
        save,
        undefined,
        'assessment',
        true,
        state.records,
      );
      delete pending.retry;
      pending.retryAfter = now + 300000;
      await fresh();
      const result = notice(pending, intake);
      await save();
      if (result.changed || result.status !== 'assessing') return result;
    } catch (error) {
      if (code(error) === 'dispatch-assignment-superseded') {
        try {
          await recover(
            current,
            pending,
            intake,
            deps,
            save,
            undefined,
            'assessment',
            true,
            state.records,
          );
          const successor = successors.get(pending.id);
          if (!successor || liveWorkflowPolicy(current.manifest, 'codex', successor))
            return fail(pending, error);
          await revalidateDispatchAssignment(current, successor, deps, signal);
          delete pending.retry;
          await fresh();
          await save();
          return notice(pending, intake);
        } catch (recoveryError) {
          if (code(recoveryError) !== 'dispatch-creation-unresolved')
            return fail(pending, recoveryError);
        }
      }
      if (
        ['dispatch-creation-unresolved', 'dispatch-assignment-superseded'].includes(code(error)) &&
        !pending.threadId &&
        !pending.receiptThreadId &&
        !pending.clientThreadId &&
        !pending.worktree &&
        !pending.capacityObservation?.threadId
      ) {
        try {
          const proof = await withNative(current, deps, (native) =>
            native.unsubmittedCreation(
              pending.sourceThreadId,
              {
                createdAt: pending.createdAt,
                turnId: pending.preparationTurnId,
                prompt: pending.request!.prompt,
              },
              tx.operatorInput?.turnId ?? state.run!.id,
              pending.manualIssue ? undefined : pending.request,
            ),
          );
          if (proof) {
            await fresh();
            delete pending.nativeWork;
            delete pending.blocker;
            delete pending.retryAfter;
            delete pending.retry;
            recordUnsubmittedCreation(pending, proof, now);
            await save();
            continue;
          }
        } catch (recoveryError) {
          return fail(pending, recoveryError);
        }
      }
      return fail(pending, error);
    }
  }
  if (['paused', 'emergency'].includes(dispatchStoragePressure(state).level))
    return { ...(await checked('at-capacity')), code: 'dispatch-storage-admission-paused' };
  const intake = assignments
    .filter(({ intake }) => !liveWorkflowPolicy(current.manifest, 'codex', intake))
    .find(
      ({ record, intake }) =>
        (record?.retryAfter ?? 0) <= now &&
        codexCapacity(
          state,
          current.policy?.policy.maxConcurrentItems ?? 3,
          state.issuePickup,
          intake.evidence?.projectWork?.pickup?.issueNodeId,
        ).available > 0 &&
        !record?.denial &&
        !record?.request &&
        (!record?.creationFailure?.terminal || record.intakeId !== intake.id) &&
        (!deps.claims || record?.claimPass !== (tx.operatorInput?.turnId ?? state.run!.id)) &&
        (dispatchCreationStatus(record) !== 'blocked' || record?.intakeId !== intake.id) &&
        (!record ||
          record.blocker === undefined ||
          Boolean(record.retry) ||
          dispatchRecheckable(record.blocker, true) ||
          (record.blocker === 'dispatch-creation-not-prepared' && unpreparedDispatch(record)) ||
          record.intakeId !== intake.id),
    )?.intake;
  if (!intake)
    return checked(
      codexCapacity(state, current.policy?.policy.maxConcurrentItems ?? 3, state.issuePickup)
        .available
        ? 'idle'
        : 'at-capacity',
    );
  let record = state.records.find(
    (entry) =>
      !entry.reset &&
      !entry.supersededBy &&
      !entry.retirement &&
      entry.issueKey === issueKey(intake),
  );
  if (!record) {
    record = {
      id: automationHash([current.store.location.scope, randomUUID()]),
      intakeId: intake.id,
      ...(!('initiation' in intake) && intake.evidence.projectWork
        ? { projectWork: structuredClone(intake.evidence.projectWork) }
        : {}),
      issueKey: issueKey(intake),
      sourceThreadId: activation.sourceThreadId,

      createdAt: now,
      feedback: {
        startedAt: now,
        admission: {
          observedAt: now,
          enabled: workflowFeedbackAccepting(
            current.manifest.github?.notifications,
            'issue-assignment',
          ),
        },
        baseline: {},
        events: [],
      },
      manifestDigest: current.digest,
    };
    state.records.push(record);
  }
  return prepareIssueProject(input, record, intake, tx);
}
// These fields select the assignment, its checkout and the preparation already retained for it.
function preparationIdentity(record: DispatchRecord) {
  return automationHash([
    record.issueKey,
    record.sourceThreadId,
    record.createdAt,
    record.intakeId,
    record.manualIssue,
    record.adoptedPullRequest,
    record.claimId,
    record.claimPass,
    record.claimAccepted,
    record.creationFailure,
    record.manifestDigest,
    record.project,
    record.repositoryPreparation,
    record.preparationObservation,
    record.blocker,
  ]);
}
export async function prepareIssueProject(
  input: Record<string, unknown>,
  record: DispatchRecord,
  intake: IntakeRecord,
  tx: CodexDispatchTransaction,
) {
  const { current, deps, state, signal, save } = tx;
  assertDispatchProjectInventory(input.projects);
  try {
    if (!record.manualIssue && !('initiation' in intake)) {
      if (record.intakeId !== intake.id && record.creationFailure) {
        delete record.creationFailure;
        // a fresh assignment participates in its own claim election.
        delete record.claimId;
        delete record.claimPass;
      }
      record.intakeId = intake.id;
      await save();
    }
    const { client } = await revalidateDispatchAssignment(current, intake, deps, signal);
    const waiting = await selectClaim(record, intake, client, tx);
    if (waiting) return waiting;
    await save();
    const generation = state.resetGeneration;
    const occurrence = tx.operatorInput ? undefined : state.run;
    const turnId = tx.operatorInput?.turnId ?? state.run!.id;
    const expected = preparationIdentity(record);
    const journal = current.journal;
    return () => {
      let committed = expected;
      const verify = (live: typeof state) => {
        if (generation !== live.resetGeneration)
          throw new Error('notification-reset-stale-operation');
        const owner = live.records.find((entry) => entry.id === record.id);
        if (
          !owner ||
          owner.reset ||
          !unpreparedDispatch(owner) ||
          preparationIdentity(owner) !== committed ||
          (occurrence &&
            (!live.run ||
              (live.run.automationId === occurrence.automationId && live.run.id !== occurrence.id)))
        )
          throw new Error('dispatch-preparation-stale');
        return owner;
      };
      return journal.transaction(
        async (live, checkpoint, operationSignal) => {
          const owner = verify(live);
          const fresh = async () => {
            await tx.fresh();
            const latest = await journal.read();
            verify(latest);
            if (occurrence && latest.run?.automationId !== occurrence.automationId) {
              const active = await withNative(current, deps, (host) => host.occurrence(tx.caller));
              if (active.id !== turnId || active.automationId !== occurrence.automationId)
                throw new Error('dispatch-preparation-stale');
            }
          };
          return resolveIssueProject(input, owner, intake, turnId, {
            ...tx,
            state: live,
            signal: operationSignal,
            fresh,
            save: async () => {
              await checkpoint();
              committed = preparationIdentity(owner);
            },
          });
        },
        {
          reconcile: (before, proposed, live) => {
            verify(live);
            // A setup failure may stop its own turn. Preserve a sibling coordinator's accounting.
            if (live.run?.id !== turnId) proposed.run = before.run;
          },
        },
      );
    };
  } catch (error) {
    return failDispatch(record, error, tx);
  }
}
async function resolveIssueProject(
  input: Record<string, unknown>,
  record: DispatchRecord,
  intake: IntakeRecord,
  turnId: string,
  tx: CodexDispatchTransaction,
) {
  const { current, deps, activation, now, signal, save, fresh } = tx;
  let repositoryPreparation = false;
  try {
    await fresh();
    const { client, repo } = await revalidateDispatchAssignment(current, intake, deps, signal);
    repositoryPreparation = true;
    const configuration = current.manifest.git?.worktrees ?? {};
    const repositoryId = 'github-' + repo.databaseId;
    const layout = resolveGitWorktreeLayout(current.workspace, configuration);
    const managedCheckout = join(
      layout.worktreeRoot,
      gitWorktreeRepositoryDirectoryName(repositoryId).replace(/\.git$/u, ''),
      'codex-project',
    );
    const explicitPath = configuredDispatchProjectPath(layout, repositoryId, repo.name);
    const projectInput = {
      projects: input.projects,
      repository: repository(intake),
      defaultBranch: record.adoptedPullRequest?.branch ?? repo.defaultBranch,
      startingHead: managedPullRequest(intake),
      workspace: current.workspace,
      explicitPath,
    };
    const prepareRepository = async () => {
      await fresh();
      await revalidateDispatchAssignment(current, intake, deps, signal);
      return (deps.prepareRepository ?? prepareDispatchRepository)(
        {
          workspace: current.workspace,
          configuration,
          repositoryId,
          repository: repository(intake),
          cloneUrl: repo.cloneUrl,
          protocol: resolveGitProtocol(current.manifest),
          defaultBranch: repo.defaultBranch,
          previous: record.repositoryPreparation,
        },
        {
          sqliteInstallation: codexStorageLocation(tx.pluginData, current.manifest),

          git: deps.git,
          signal,
          authorize: fresh,
          retain: async (value) => {
            record.repositoryPreparation = value;
            await save();
          },
        },
      );
    };
    let project;
    if (record.repositoryPreparation) projectInput.explicitPath = await prepareRepository();
    try {
      project = await resolveDispatchProject(projectInput, deps.git ?? dispatchGit);
    } catch (error) {
      if (
        !['dispatch-project-missing', 'dispatch-configured-project-missing'].includes(
          code(error),
        ) &&
        !(
          error instanceof RepositoryPreparationError &&
          error.code === 'dispatch-project-workspace-required' &&
          error.path === managedCheckout &&
          !explicitPath
        )
      )
        throw error;
      const checkout = record.repositoryPreparation?.checkout ?? (await prepareRepository());
      try {
        project = await resolveDispatchProject(
          { ...projectInput, explicitPath: checkout },
          deps.git ?? dispatchGit,
        );
      } catch (selectionError) {
        if (code(selectionError) === 'dispatch-project-missing')
          throw new RepositoryPreparationError(
            'dispatch-project-registration-unavailable',
            checkout,
            'github.com/' + repository(intake),
          );
        throw selectionError;
      }
    }
    if (!record.repositoryPreparation && project.path === managedCheckout && !explicitPath) {
      const checkout = await prepareRepository();
      project = await resolveDispatchProject(
        { ...projectInput, explicitPath: checkout },
        deps.git ?? dispatchGit,
      );
    }
    if (record.adoptedPullRequest && project.commit !== record.adoptedPullRequest.head)
      throw new Error('launch-pr-head-changed');
    repositoryPreparation = false;
    await verifySelectedPullRequest(record, intake, tx);
    if (record.adoptedPullRequest) {
      repositoryPreparation = true;
      const base = record.adoptedPullRequest.base;
      const git = deps.git ?? dispatchGit;
      await git(project.path, ['check-ref-format', `refs/heads/${base}`], signal);
      await git(
        project.path,
        ['fetch', '--no-tags', 'origin', `refs/heads/${base}:refs/remotes/origin/${base}`],
        signal,
      );
    }
    repositoryPreparation = false;
    const context = await client.getItemContext(
      repo.owner.login,
      repo.name,
      intake.issue.number,
      managedPullRequest(intake) ? 'pull-request' : 'issue',
      true,
      false,
      true,
    );
    const snapshot = dispatchContext(context, issueUrl(intake), now);
    record.project = project;
    record.context = JSON.stringify(snapshot);
    record.manifestDigest = current.digest;

    record.routingInstructions = await routingInstructions({
      configuration: current.manifest.models?.routing,
      workspace: current.workspace,
      observedAt: now,
      resolveSkill: (id) =>
        withNative(current, deps, (native) => native.assessmentSkill(current.workspace, id)),
    });
    if (!record.manualIssue)
      record.preparationObservation = {
        sourceThreadId: activation.sourceThreadId,
        turnId,
        intakeId: intake.id,
        at: now,
        digest: automationHash({
          context: record.context,
          ...(record.adoptedPullRequest ? { adoptedPullRequest: record.adoptedPullRequest } : {}),
          project: record.project,
          manifest: record.manifestDigest,
          instructions:
            record.routingInstructions && routingInstructionsDigest(record.routingInstructions),
        }),
        runtime: {
          nodeExecutable: process.execPath,
          ...(process.argv0 === 'node' ? { nodeCommand: 'node' as const } : {}),
          entrypoint: resolve(process.argv[1]!),
          pluginData: tx.pluginData,
        },
        afterItemId: await withNative(current, deps, (native) =>
          native.intakeBoundary(activation.sourceThreadId, turnId),
        ),
      };
    delete record.blocker;
    await fresh();
    await save();
    return dispatchRoutingRequired(record, current, true);
  } catch (error) {
    if (code(error) === 'dispatch-preparation-stale') throw error;
    return failDispatch(
      record,
      repositoryPreparation ? repositoryPreparationFailure(error) : error,
      tx,
      repositoryPreparation,
    );
  }
}
export async function prepareDispatch(
  input: Record<string, unknown>,
  record: DispatchRecord,
  intake: IntakeRecord,
  tx: CodexDispatchTransaction,
) {
  const { pluginData, current, deps, state, now, signal, save, fresh } = tx;
  const fail = (record: DispatchRecord, error: unknown) => failDispatch(record, error, tx);
  if (record.denial) throw new Error('dispatch-denial-held');
  if (record.request)
    return { status: 'reconcile-required' as const, changed: false, id: record.id };
  if (
    dispatchCreationStatus(record) !== 'routing' ||
    !record.project ||
    !record.context ||
    input.digest !==
      automationHash({
        context: record.context,
        ...(record.adoptedPullRequest ? { adoptedPullRequest: record.adoptedPullRequest } : {}),
        project: record.project,
        manifest: record.manifestDigest,
        instructions:
          record.routingInstructions && routingInstructionsDigest(record.routingInstructions),
      })
  )
    throw new Error('dispatch-preparation-stale');
  try {
    const { client } = await revalidateDispatchAssignment(current, intake, deps, signal);
    await verifySelectedPullRequest(record, intake, tx);
    const waiting = await selectClaim(record, intake, client, tx);
    if (waiting) return waiting;
    const instructions = await routingInstructions({
      configuration: current.manifest.models?.routing,
      workspace: current.workspace,
      observedAt: now,
      resolveSkill: (id) =>
        withNative(current, deps, (native) => native.assessmentSkill(current.workspace, id)),
    });
    assertRoutingInstructions(instructions, record.routingInstructions);
    let settings: Pick<NonNullable<DispatchRecord['request']>, 'model' | 'thinking'>;
    if (record.creationFailure) {
      settings = record.creationFailure;
    } else {
      const snapshot = JSON.parse(record.context);
      const metadata = snapshot.metadata?.complexity;
      const decision = resolveModelRoutingRequest(
        current.manifest.models,
        current.digest,
        {
          action: 'resolve',
          context: JSON.stringify({ source: snapshot.source, metadata: snapshot.metadata }),
          assessment: dispatchRoutingAssessment(input.assessment, metadata),
          ...(record.manualIssue?.selections?.routing
            ? { overrides: record.manualIssue.selections.routing }
            : {}),
          ...(metadata?.status === 'verified'
            ? { evidence: { complexity: metadata.value, source: metadata.source } }
            : {}),
          ...(input.fallback ? { fallback: input.fallback } : {}),
        },
        'codex',
      );
      if (!('candidate' in decision)) throw new Error(decision.code);
      settings = decision.candidate;
      record.routing = JSON.stringify(decision);
    }
    const live = await selectCodexTaskContext(pluginData, deps);
    const held = liveWorkflowPolicy(live.manifest, 'codex', intake);
    if (held) throw new WorkflowPolicyHeld(held);
    current.manifest = live.manifest;
    current.policy = live.policy;
    record.issueMode = issueWorkflowMode(current.manifest.github?.notifications, record);
    record.routingInstructions = instructions;
    record.createdAt = now;
    record.preparationTurnId = tx.operatorInput?.turnId ?? state.run!.id;
    record.sourceThreadId = tx.activation.sourceThreadId;
    record.creationAfterItemId = await withNative(current, deps, (native) =>
      native.intakeBoundary(record.sourceThreadId, tx.operatorInput?.turnId ?? state.run!.id),
    );
    delete record.preparationObservation;
    delete record.retry;
    delete record.retryAfter;
    delete record.capacityObservation;
    delete record.nativeInactive;
    const request: NonNullable<DispatchRecord['request']> = {
      title: issueChatTitle(
        input.title as string,
        intake.issue.number,
        `${intake.repository.owner.login}/${intake.repository.name}`,
      ),
      prompt: launchPrompt(record, intake),
      model: settings.model,
      thinking: settings.thinking,
      target: {
        type: 'project',
        projectId: record.project.id,
        environment: {
          type: 'worktree',
          startingState: { type: 'branch', branchName: record.project.commit },
        },
      },
    };

    await deliverTaskInput({
      attempt: record.request,
      prepare: async () => request,
      retain(prepared) {
        record.request = prepared;
      },
      assertCurrent: fresh,
      save,
    });
    return {
      status: 'prepared' as const,
      changed: true,
      id: record.id,
      request: record.request,
      nativeHandoff: codexNativeHandoff('create_thread', request),
      instruction:
        (intake.assignment
          ? `The runtime has revalidated GitHub assignment ${intake.assignment.nodeId} from ${intake.assignment.createdAt} and prepared a new native creation attempt for it. This attempt has no prior creation request to repeat. An archived chat for an earlier assignment does not prohibit this prepared launch; fresh assignments after completed retirement are supported. Native approval review still applies. `
          : '') +
        'Execute nativeHandoff exactly once in a separate functions.exec call. It contains the complete native create_thread request; do not reconstruct it or call prepare again to retrieve it. Then reconcile the original attempt using the receipt returned by that call. If execution was omitted, failed, or its outcome is unknown, reconcile without a receipt; never execute an old handoff again.',
      ...creationRecovery(record, 'create'),
    };
  } catch (error) {
    return fail(record, error);
  }
}
