import reactivateAssignmentFeedback from '../feedback/assignment-feedback-reactivation.ts';
import {
  codexCleanupConfiguration,
  codexCleanupConfigurationDiagnostic,
} from '../../cleanup-configuration.ts';
import { inspectCodexDispatchActivation } from '../../automations/codex-automation-activation.ts';
import type { CodexDispatchDependencies } from './codex-dispatch-context.ts';
import { codexDispatchNative } from './codex-dispatch-native.ts';
import { codexNativeHandoff } from './codex-dispatch-handoff.ts';
import { verifyDispatchWorktree } from './codex-dispatch-project.ts';
import connectCodexFeedback from '../feedback/codex-feedback-client.ts';
import { connectCodexGitHub } from '../../codex-github-client.ts';
import { selectCodexTaskContext } from '../context/codex-task-context.ts';
import codexRetirementCleanup, {
  type RetirementArchiveRequest,
} from '../retirement/codex-retirement-cleanup.ts';
import codexRetirementNative from '../retirement/codex-retirement-native.ts';
import { connectCodexThreads } from '../../codex-thread-client.ts';
import DiscoveryBudget from '../../discovery-budget.ts';
import { dispatchAdmission, managedIssueState } from '../managed-issue.ts';
import pendingRetirement from '../retirement/pending-retirement.ts';
import reconcileAssignmentLifecycle, {
  lifecycleCandidates,
  observeMembership,
} from './reconcile-assignment-lifecycle.ts';
import replyOwnPublications from '../feedback/reply-own-publications.ts';
import retainedIntakePolicy from '../retained-intake-policy.ts';
import retirementConsumption from '../retirement/retirement-consumption.ts';
import retirementEffects from '../retirement/retirement-effects.ts';
import retirementLocalData from '../retirement/retirement-local-data.ts';
import taskPullRequest from '../delivery/task-pull-request.ts';
/** lifecycle reconciliation belongs to the existing native intake occurrence, before feedback selection. */
export default async function reconcileCodexLifecycle(
  pluginData: string,
  deps: CodexDispatchDependencies,
  inventory?: unknown,
  manual?: {
    id: string;
    caller: string;
  },
) {
  const current = await selectCodexTaskContext(pluginData, deps);
  const readConfiguration =
    deps.readCleanupConfiguration ?? (() => codexCleanupConfiguration(pluginData));
  const configuration = await readConfiguration();
  const store = current.journal;
  const snapshot = await store.read(manual?.id);
  const intakeState = await current.store.read();
  const retained = managedIssueState(intakeState, snapshot.records);
  if (!retained?.records.length) return;
  current.policy = retainedIntakePolicy(current.manifest, retained, 'codex');
  current.policy.policy.issueAssignment!.allowed =
    current.manifest.github?.notifications?.issueAssignment?.allowed ?? [];
  const feedbackBudget = new DiscoveryBudget();
  const now = (deps.now ?? Date.now)();
  if (
    !snapshot.records.some(
      (record) =>
        !record.supersededBy &&
        !record.reset &&
        (manual?.id === record.id ||
          (record.lifecycleCheckedAt ?? -Infinity) + 60000 <= now ||
          record.retirement?.archiveAttempt ||
          record.retirement?.code === 'retirement-native-inventory-required'),
    )
  )
    return;
  const caller = deps.threadId ?? process.env.CODEX_THREAD_ID;
  const manualTarget =
    manual && snapshot.records.find((record) => record.id === manual.id && record.manualIssue);
  const activation = manualTarget
    ? { sourceThreadId: manualTarget.sourceThreadId }
    : await (deps.activation ?? inspectCodexDispatchActivation)(
        pluginData,
        current.automationBinding,
        false,
        true,
      );
  if (!manual && caller !== activation.sourceThreadId)
    throw new Error('dispatch-intake-caller-required');
  const connection = deps.native
    ? undefined
    : await connectCodexThreads(current.workspace, current.codexHome);
  const native = deps.native ?? codexDispatchNative(connection!.request);
  try {
    if (!caller || (manual && manual.caller !== caller))
      throw new Error('dispatch-native-caller-required');
    const occurrence = manual
      ? { id: (await native.operatorInput(caller)).turnId }
      : await native.occurrence(caller);
    const admitted = retained;
    if (!admitted) throw new Error('dispatch-policy-reconciliation-required');
    // Only the ordinary scheduled pass can finish from observations alone. Anything
    // that might change custody goes through the existing locked reconciliation.
    if (!manual) {
      const candidates = lifecycleCandidates({ records: snapshot.records, now });
      if (
        candidates.length &&
        candidates.every(
          (r) =>
            !r.retirement &&
            !r.assignmentObservation &&
            !r.feedbackReactivation &&
            !r.cleanupPending,
        )
      ) {
        const routine = await (async () => {
          const signal = new AbortController().signal;
          const client = await (deps.connect ?? connectCodexGitHub)(current.workspace, signal);
          for (const record of candidates) {
            const intake = dispatchAdmission(record, admitted.records);
            if (!intake) return false;
            const observed = structuredClone(record);
            try {
              if (
                (await observeMembership(
                  { client, policy: current.policy!, now },
                  intake,
                  observed,
                )) ||
                observed.assignmentObservation
              )
                return false;
              if (record.request) {
                const threadId = record.threadId ?? record.receiptThreadId;
                if (!threadId) return false;
                const found = await native.find({
                  sourceThreadId: record.sourceThreadId,
                  prompt: record.request.prompt,
                  createdAfter: record.createdAt,
                  threadId,
                  observationOnly: true,
                });
                if (!found || found.archived || (record.worktree && record.worktree !== found.cwd))
                  return false;
              }
            } catch {
              return false;
            }
          }
          await store.checkpointObservedRecords(
            snapshot,
            async () => candidates.map((record) => ({ record, value: now })),
            (live, unchanged, checkedAt) => {
              if (!live || !unchanged) return;
              live.lifecycleCheckedAt = checkedAt;
              delete live.lifecyclePending;
            },
            signal,
          );
          return true;
        })();
        if (routine) return;
      }
    }
    const client = await (deps.connect ?? connectCodexGitHub)(
      current.workspace,
      new AbortController().signal,
    );
    const reconcile = (id: string) =>
      store.exclusive(
        async (state, save, signal) => {
          if (snapshot.resetGeneration !== state.resetGeneration)
            throw new Error('notification-reset-stale-operation');
          if (
            !manual &&
            !lifecycleCandidates({ records: state.records, now }).some((record) => record.id === id)
          )
            return;
          const target = manual && state.records.find((record) => record.id === manual.id);
          if (manual && (!target || target.retirement?.operatorRequest?.targetId !== target.id))
            throw new Error('dispatch-retire-target-mismatch');
          let prepared:
            | {
                id: string;
                request: RetirementArchiveRequest;
              }
            | undefined;
          let needsInventory = false;
          await reconcileAssignmentLifecycle({
            configuration,
            configurationDiagnostic: codexCleanupConfigurationDiagnostic,
            readConfiguration,
            records: state.records,
            admitted: admitted.records,
            policy: current.policy!,
            client,
            targetId: id,
            now,
            save,
            prepare: async (record, intake) => {
              await retirementConsumption(
                current.store,
                intake,
                record.id,
                now,
                record.retirement?.operatorRequest?.at ?? record.retirement?.at ?? now,
              );
              store.retainRetirementEffects(state, retirementEffects(record, intake));
              pendingRetirement(record);
              await save();
            },
            dispose: async (record, intake) => {
              if (record.threadId)
                await retirementLocalData({
                  sessionStorage: current.sessionStorage,
                  binding: {
                    runtime: 'codex',
                    agentId: current.agentId,
                    workspace: current.workspace,
                    namespace: current.codexHome,
                    session: record.threadId,
                    incarnation: record.threadId,
                  },
                  intake,
                  retain: async (effects) => {
                    store.retainRetirementEffects(state, effects);
                    await save();
                  },
                });
              await store.dispose(state, record);
            },
            fresh: async () => {
              if (manual && (await native.operatorInput(caller)).turnId !== occurrence.id)
                throw new Error('dispatch-native-caller-changed');
              const selected = await selectCodexTaskContext(pluginData, deps);
              const live = retainedIntakePolicy(selected.manifest, admitted, 'codex');
              current.policy!.policy = live.policy;
              current.policy!.policy.issueAssignment!.allowed =
                selected.manifest.github?.notifications?.issueAssignment?.allowed ?? [];
              const verified = manualTarget
                ? { sourceThreadId: manualTarget.sourceThreadId }
                : await (deps.activation ?? inspectCodexDispatchActivation)(
                    pluginData,
                    current.automationBinding,
                    false,
                    true,
                  );
              if (
                selected.store.location.scope !== current.store.location.scope ||
                verified.sourceThreadId !== activation.sourceThreadId
              )
                throw new Error('retirement-workflow-changed');
            },
            pendingStartup: (record) =>
              !record.manualIssue && !record.threadId && !record.effective && !record.worktree,
            observe: async (record) => {
              if (!record.request) return undefined;
              const threadId = record.threadId ?? record.receiptThreadId;
              if (!threadId) throw new Error('retirement-native-creation-unresolved');
              const found = await native.find({
                sourceThreadId: record.sourceThreadId,
                prompt: record.request.prompt,
                createdAfter: record.createdAt,
                threadId,
                observationOnly: true,
              });
              if (!found) throw new Error('retirement-native-observation-unavailable');
              if (record.worktree && !found.archived && found.cwd !== record.worktree) {
                if (
                  record.retirement?.reason !== 'issue-closed' ||
                  record.retirement.archiveAttempt ||
                  !record.project
                )
                  throw new Error('retirement-worktree-identity-changed');
                const intake = dispatchAdmission(record, admitted.records);
                if (!intake) throw new Error('retirement-native-resource-unresolved');
                // native handoff may replace the checkout without replacing this task's identity.
                record.worktree = await verifyDispatchWorktree(
                  record.project,
                  found.cwd,
                  intake.repository.owner.login + '/' + intake.repository.name,
                  deps.git,
                  'handoff',
                );
                await save();
              }
              if (record.retirement?.archiveAttempt && !found.archived) {
                const reader =
                  deps.retirementNative ??
                  (connection ? codexRetirementNative(connection.request) : undefined);
                if (
                  reader &&
                  (await reader.archiveOutcome(
                    record.retirement.archiveAttempt.sourceThreadId ?? record.sourceThreadId,
                    threadId,
                    record.retirement.archiveAttempt,
                    (record.retirement.archiveAttempt.sourceThreadId ?? record.sourceThreadId) ===
                      caller
                      ? occurrence.id
                      : undefined,
                  )) === 'unsubmitted'
                ) {
                  delete record.retirement.archiveAttempt;
                  await save();
                }
              }
              return {
                archived: found.archived === true,
                idle:
                  threadId !== caller &&
                  Boolean(found.turnEnded && ['idle', 'notLoaded'].includes(found.status)),
                activityId: found.turnId,
              };
            },
            reactivate: async (record, intake) => {
              if ('origin' in intake) return false;
              const pr = taskPullRequest(record);
              return reactivateAssignmentFeedback({
                record,
                intake,
                policy: current.policy!,
                client,
                now,
                save,
                budget: feedbackBudget,
                comments: async () =>
                  (await (deps.feedbackConnect ?? connectCodexFeedback)(current.workspace, signal))
                    .comments,
                announcement: record.announcement,
                ownReplies: async () => {
                  const provider = await (deps.feedbackConnect ?? connectCodexFeedback)(
                    current.workspace,
                    signal,
                  );
                  return replyOwnPublications({
                    sessionStorage: current.sessionStorage,
                    binding: {
                      runtime: 'codex',
                      agentId: current.agentId,
                      workspace: current.workspace,
                      namespace: current.codexHome,
                      session: record.threadId!,
                      incarnation: record.threadId!,
                    },
                    client: provider.comments,
                    replies: provider.replies,
                  });
                },
                pullRequest: pr
                  ? { number: pr.pullRequestNumber, nodeId: pr.pullRequestNodeId }
                  : undefined,
              });
            },
            cleanup: async (record, intake, fresh, shared, observed, issueClosed) => {
              if (!record.request && !record.worktree)
                return { archived: true, worktreeRemoved: true };
              if (prepared) return { archived: false, worktreeRemoved: false };
              if (!manual && state.run?.id === occurrence.id && state.run.actions >= 12)
                return {
                  archived: false,
                  worktreeRemoved: false,
                  code: 'retirement-occurrence-budget-exhausted',
                };
              const result = await codexRetirementCleanup({
                record,
                shared,
                codexHome: current.codexHome,
                repository: intake.repository.owner.login + '/' + intake.repository.name,
                archived: observed?.archived === true,
                issueClosed,
                inventory,
                now,
                turnId: occurrence.id,
                sourceThreadId: caller,
                native:
                  deps.retirementNative ??
                  codexRetirementNative(async (method, params) => {
                    if (!connection) throw new Error('retirement-native-observation-unavailable');
                    return connection.request(method, params);
                  }),
                git: deps.git,
                fresh,
                save,
              });
              if ('request' in result && result.request) {
                if (!manual) {
                  if (state.run?.id !== occurrence.id)
                    state.run = { ...(await native.occurrence(caller)), actions: 0 };
                  state.run.actions++;
                }
                prepared = { id: record.id, request: result.request };
                await save();
              }
              if ('code' in result && result.code === 'retirement-native-inventory-required')
                needsInventory = true;
              return result;
            },
          });
          if (prepared)
            return {
              status: 'retirement-prepared',
              ...prepared,
              nativeHandoff: codexNativeHandoff('set_thread_archived', prepared.request),
            };
          if (needsInventory)
            return {
              status: 'retirement-inventory-required',
              ...(target ? { id: target.id, retirement: target.retirement } : {}),
              instructions:
                'Call native list_threads and pass its complete parsed JSON object as threads to the same retire preview/apply request (or dispatch next from intake). Do not archive a chat without a retirement-prepared request.',
            };
          if (target)
            return {
              ...(target.retirement?.retiredAt !== undefined && state.records.includes(target)
                ? {
                    cleanupPending: true,
                    ...(target.worktree && !target.retirement.worktreeRemovedAt
                      ? { message: 'Task retired; checkout retained' }
                      : {}),
                  }
                : {}),
              status:
                target.retirement?.retiredAt !== undefined ||
                !state.records.some((record) => record.id === target.id)
                  ? 'retired'
                  : target.retirement
                    ? 'retirement-pending'
                    : 'active',
              id: target.id,
              retirement: target.retirement,
            };
        },
        true,
        'assignment-lifecycle',
        undefined,
        id,
      );
    if (manual) return await reconcile(manual.id);
    let inventoryRequest;
    for (const { id } of lifecycleCandidates({ records: snapshot.records, now })) {
      const result = await reconcile(id);
      if (result?.status === 'retirement-prepared') return result;
      if (result?.status === 'retirement-inventory-required') inventoryRequest = result;
    }
    return inventoryRequest;
  } finally {
    await connection?.close();
  }
}
