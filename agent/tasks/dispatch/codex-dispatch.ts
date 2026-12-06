import withRecoveryJournal from './dispatch-recovery-journal.ts';
import { taskResponse } from '../response/task-response.ts';
import codexReview from '../review/codex-review.ts';
import { isDeepStrictEqual } from 'node:util';
import { stateSnapshotConflictCode } from '../../../core/merge-state-snapshot.ts';
import reconcileCodexCapacity from './codex-capacity-reconcile.ts';
import { realpath } from 'node:fs/promises';
import { Value } from 'typebox/value';
import { responseRequestSchema } from '../../../tools/dispatch/response-schema.ts';
import codexResponse from '../response/codex-response.ts';
import { connectCodexCaller } from '../../codex-thread-client.ts';
import { withDispatchTask } from './dispatch-task-scope.ts';
import dispatchCreationStatus from './dispatch-creation-status.ts';
import { parseDirectImplementationRequest } from '../../../tools/dispatch/implementation-schema.ts';
import renderNativeAssessment, { renderBoundAssessment } from '../assessment/assessment-render.ts';
import { nativeObject } from '../../../utils/native-object.ts';
import { automationHash } from '../../automation-hash.ts';
import { codexCleanupConfiguration } from '../../cleanup-configuration.ts';
import codexAssessmentEntry from '../assessment/codex-assessment-entry.ts';
import { codexInstanceStore } from './codex-assignment-claims.ts';
import reconcileCodexLifecycle from './codex-assignment-lifecycle.ts';
import { inspectCodexDispatchActivation } from '../../automations/codex-automation-activation.ts';
import runCodexContinuation from '../implementation/codex-continuation.ts';
import runCodexDelivery from '../delivery/codex-delivery.ts';
import {
  dispatchRoutingRequired,
  nextDispatch,
  prepareDispatch,
  recover,
  unpreparedDispatch,
} from './codex-dispatch-admission.ts';
import { assessDispatch, handoffDispatch } from '../assessment/codex-dispatch-assessment.ts';
import {
  issueUrl,
  revalidateDispatchAssignment,
  withNative,
  type CodexDispatchDependencies,
  type CodexDispatchTransaction,
} from './codex-dispatch-context.ts';
import reconcileIntakeDenial, {
  observeIntakeDenial,
  retainIntakeDenial,
} from './codex-dispatch-denial.ts';
import recoverDispatch from './codex-dispatch-recovery.ts';
import reportDispatch, { failDispatch, notice } from './codex-dispatch-reporting.ts';
import validateDispatchRequest from './codex-dispatch-request.ts';
import type { DispatchRecord, DispatchState } from './codex-dispatch-state.ts';
import runCodexFeedback from '../feedback/codex-feedback.ts';
import codexImplementationEntry from '../implementation/codex-implementation-entry.ts';
import acceptCodexIntakeOccurrence from '../../codex-intake-occurrence.ts';
import { codexIntakePolicy } from '../../automations/codex-intake-policy.ts';
import { connectCodexGitHub } from '../../codex-github-client.ts';
import { selectCodexTaskContext } from '../context/codex-task-context.ts';
import codexIssueLaunch from './codex-issue-launch.ts';
import retireCodexNative from '../retirement/codex-native-retirement.ts';
import reconcileCodexRetirementEffects from '../retirement/codex-retirement-effects.ts';
import { selectCodexTaskOwner } from '../context/codex-turn-task.ts';
import { inspectCodexWorkspaceBinding } from '../../identity/codex-workspace-binding.ts';
import dispatchInspection, { dispatchInspectionSummary } from './dispatch-inspection.ts';
import { issueKey } from './dispatch-pending.ts';
import liveWorkflowPolicy from '../live-workflow-policy.ts';
import { dispatchAdmission, managedIssueState } from '../managed-issue.ts';
import { routeMaterialResponse } from '../context/native-material.ts';
import retainedIntakePolicy from '../retained-intake-policy.ts';
import workflowFailure from '../workflow-failure.ts';
import workflowRecovery from '../workflow-recovery.ts';
import workflowStatus from '../workflow-status.ts';
export { revalidateDispatchAssignment } from './codex-dispatch-context.ts';
export type { CodexDispatchDependencies } from './codex-dispatch-context.ts';
/** authorized scheduled dispatch only; host tools execute the one durably prepared native request. */
export function runCodexDispatch(...args: Parameters<typeof runCodexDispatchScoped>) {
  const input = args[2];
  if (
    args[1] === 'assessment' &&
    input &&
    typeof input === 'object' &&
    'operation' in input &&
    input.operation === 'render'
  )
    return runCodexDispatchScoped(...args);
  const deps = args[3] ?? {};
  return withDispatchTask('codex', deps.threadId ?? process.env.CODEX_THREAD_ID, () =>
    runCodexDispatchScoped(...args),
  );
}
async function runCodexDispatchScoped(
  pluginData: string,
  action: string,
  input: unknown,
  deps: CodexDispatchDependencies = {},
) {
  if (action === 'review')
    return codexReview(pluginData, { ...(input as Record<string, unknown>), action });
  if (action === 'response') {
    const authored = { ...(input as Record<string, unknown>), action };
    if (!Value.Check(responseRequestSchema, authored)) throw new Error('response-request-invalid');
    let connection: Awaited<ReturnType<typeof connectCodexCaller>> | undefined;
    try {
      connection = await connectCodexCaller();
      return await codexResponse(
        connection.request,
        process.env.CODEX_THREAD_ID!,
        { entrypoint: await realpath(process.argv[1]!), pluginData, node: process.execPath },
        authored.blocks,
      );
    } catch {
      return taskResponse('codex', authored.blocks ?? []);
    } finally {
      await connection?.close().catch(() => {});
    }
  }
  if (action === 'launch')
    return codexIssueLaunch(pluginData, { ...(input as Record<string, unknown>), action }, deps);
  if (action === 'implementation') {
    const request = parseDirectImplementationRequest({
      ...(input as Record<string, unknown>),
      action,
    });
    const context = await codexImplementationEntry(pluginData, request, deps);
    if (context.status === 'native' && 'id' in context && request.operation === 'delivery')
      return runCodexDelivery(
        pluginData,
        {
          id: context.id,
          action: request.deliveryOperation ?? 'prepare',
          title: request.title,
          body: request.body,
        },
        {
          codexHome: deps.codexHome,
          inspectBinding: deps.inspectBinding,

          threadId: deps.threadId,
          git: deps.git,
          connect: deps.deliveryConnect,
        },
      );
    if (context.status !== 'managed' || !('owner' in context) || !context.owner) return context;
    const pageRequest = {
      action: 'implementation',
      operation: 'context',
      ...(request.target ? { target: request.target } : {}),
    };
    if (context.owner.eventId) {
      if (request.operation === 'delivery')
        throw new Error('implementation-feedback-delivery-owner-required');
      return routeMaterialResponse(
        await runCodexFeedback(
          pluginData,
          {
            action:
              request.operation === 'result' ? 'implementation-result' : 'implementation-context',
            id: context.owner.id,
            eventId: context.owner.eventId,
            ...(request.material ? { material: request.material } : {}),
            ...(request.result ? { implementationResult: request.result } : {}),
          },
          deps,
        ),
        pageRequest,
      );
    }
    return routeMaterialResponse(
      await runCodexContinuation(
        pluginData,
        {
          action:
            request.operation === 'delivery'
              ? 'delivery'
              : request.operation === 'result'
                ? 'result'
                : 'context',
          id: context.owner.id,
          ...(request.material ? { material: request.material } : {}),
          ...(request.result ? { result: request.result } : {}),
          ...(request.operation === 'delivery'
            ? {
                delivery: {
                  action: request.deliveryOperation,
                  title: request.title,
                  body: request.body,
                  base: request.base,
                },
              }
            : {}),
        },
        { ...deps, directOperator: true, directScope: request.scope },
      ),
      pageRequest,
    );
  }
  if (
    action === 'assessment' &&
    input &&
    typeof input === 'object' &&
    'operation' in input &&
    input.operation === 'render'
  ) {
    const binding = await (deps.inspectBinding ?? inspectCodexWorkspaceBinding)(pluginData);
    if (binding.status !== 'unbound' || ('id' in input && input.id)) {
      const current = await selectCodexTaskContext(
        pluginData,
        { ...deps, inspectBinding: async () => binding },
        { resolvePolicy: false, inspectionOnly: true },
      );
      const journal = current.journal;
      let records = (
        await withDispatchTask('codex', deps.threadId ?? process.env.CODEX_THREAD_ID, () =>
          journal.read(),
        )
      ).records;
      const session = deps.threadId ?? process.env.CODEX_THREAD_ID ?? '';
      if (
        session &&
        !records.some((record) => record.threadId === session) &&
        records.some((record) => !record.threadId && dispatchCreationStatus(record) === 'creating')
      ) {
        const owner = await withNative(current, deps, (native) =>
          selectCodexTaskOwner(records, session, native.find),
        );
        if (owner)
          records = records.map((record) =>
            record.id === owner.record.id
              ? {
                  ...record,
                  threadId: session,
                  worktree: record.worktree ?? owner.native.cwd,
                }
              : record,
          );
      }
      return renderBoundAssessment(
        { ...input, action },
        {
          runtime: 'codex',
          records,
          admitted: (await current.store.read())?.records ?? [],
          session,
          workspace: current.workspace,
          debug: current.manifest.debug,
          workflow: current.manifest.github?.notifications?.issueAssignment,
          repositoryDefault: async (admitted) => {
            const client = await (deps.connect ?? connectCodexGitHub)(
              current.workspace,
              new AbortController().signal,
            );
            return (
              await client.getRepository(admitted.repository.owner.login, admitted.repository.name)
            ).defaultBranch;
          },
        },
      );
    }
    return renderNativeAssessment({ ...input, action });
  }
  if (action === 'assessment')
    return codexAssessmentEntry(
      pluginData,
      { ...(input as Record<string, unknown>), action },
      deps,
    );
  validateDispatchRequest(action, input);
  if (action === 'retire' && typeof input.native === 'string')
    return retireCodexNative(
      pluginData,
      {
        native: input.native,
        digest: input.digest as string | undefined,
        apply: input.apply as boolean | undefined,
      },
      deps,
    );
  if (action === 'retire' && (input.apply || input.digest !== undefined))
    await reconcileCodexRetirementEffects(pluginData, deps, true);
  deps = {
    ...deps,
    claimStore: deps.claimStore ?? codexInstanceStore(pluginData),
  };
  if (action === 'next') {
    const observation = await executeCodexDispatch(pluginData, 'observe-denials', {}, deps);
    if (!observation || !('status' in observation) || observation.status !== 'ready')
      return observation;
    await reconcileCodexRetirementEffects(pluginData, deps);
    const feedback = await runCodexFeedback(pluginData, { action: 'next' }, deps);
    if (!['idle', 'disabled'].includes(feedback.status)) return feedback;
    const retirement = await reconcileCodexLifecycle(pluginData, deps, input.threads);
    if (retirement) return retirement;
  }
  return executeCodexDispatch(pluginData, action, input, deps);
}
async function executeCodexDispatch(
  pluginData: string,
  action: string,
  input: unknown,
  deps: CodexDispatchDependencies,
) {
  validateDispatchRequest(action, input);
  const current = await selectCodexTaskContext(pluginData, deps);
  const retainedAdmission = await current.store.read();
  if (retainedAdmission?.records.length)
    current.policy ??= retainedIntakePolicy(current.manifest, retainedAdmission, 'codex');
  const store = current.journal;
  if (action === 'inspect') {
    const state = await store.read();
    const { records, summary, ...page } = dispatchInspection(
      state.records,
      managedIssueState(retainedAdmission, state.records)?.records ?? [],
      input as Parameters<typeof dispatchInspection>[2],
    );
    return {
      ...page,
      version: state.version,
      scope: state.scope,
      resetGeneration: state.resetGeneration,
      run: state.run && {
        id: state.run.id,
        actions: state.run.actions,
        stopped: state.run.stopped,
      },
      records: summary
        ? records.map(dispatchInspectionSummary)
        : records.map((record) => ({
            id: record.id,
            intakeId: record.intakeId,
            phase: dispatchCreationStatus(record),
            threadId: record.threadId,
            clientThreadId: record.clientThreadId,
            worktree: record.worktree,
            effective: record.effective,
            progression: record.progression,
            pullRequestLink: record.pullRequestLink,
            branch: record.issueBranch?.name,
            supersededBy: record.supersededBy,
            reset: record.reset,
            retirement: record.retirement && {
              reason: record.retirement.reason,
              code: record.retirement.code,
              archivedAt: record.retirement.archivedAt,
              worktreeRemovedAt: record.retirement.worktreeRemovedAt,
            },
            denial: record.denial && {
              operation: record.denial.operation,
              callId: record.denial.callId,
              turnId: record.denial.turnId,
            },
            code: record.blocker,
            feedback: record.feedback && {
              events: record.feedback.events.map(({ id, phase, code, mismatchAcknowledgment }) => ({
                id,
                phase,
                code,
                ...(mismatchAcknowledgment ? { mismatchAcknowledgment } : {}),
              })),
            },
            workflowStatus: workflowStatus(record),
            assignmentObservation: record.assignmentObservation,
            assignmentWarning:
              record.assignmentObservation && workflowRecovery(record.assignmentObservation.code),
          })),
    };
  }
  const caller = deps.threadId ?? process.env.CODEX_THREAD_ID;
  if (!caller) throw new Error('dispatch-native-caller-required');
  if (action === 'handoff') return handoffDispatch(input, current, store, caller, deps);
  const operatorRecovery = action === 'retry-denied';
  const operatorReset = action === 'reset';
  const operatorRetire = action === 'retire';
  const operatorAction =
    operatorRecovery || operatorReset || operatorRetire || action === 'recover';
  const childAction = action === 'context';
  const retainedWork = childAction || action === 'reconcile' || action === 'report';
  const manualOwner =
    (childAction || operatorAction) && 'id' in input
      ? (await store.read()).records.find(
          (record) => record.id === input.id && (record.manualIssue || action === 'recover'),
        )
      : undefined;
  if (!retainedWork && !current.policy && !manualOwner) throw new Error('dispatch-policy-disabled');
  const activation = manualOwner
    ? { sourceThreadId: manualOwner.sourceThreadId }
    : await (deps.activation ?? inspectCodexDispatchActivation)(
        pluginData,
        current.automationBinding,
        operatorRecovery,
        true,
      );
  if (operatorAction && !manualOwner && caller === activation.sourceThreadId)
    throw new Error('dispatch-operator-caller-required');
  if (!operatorAction && !childAction && caller !== activation.sourceThreadId)
    throw new Error('dispatch-intake-caller-required');
  const admitted = managedIssueState(await current.store.read(), (await store.read()).records);
  if (!admitted) throw new Error('dispatch-policy-reconciliation-required');
  current.policy ??= retainedIntakePolicy(current.manifest, admitted, 'codex');
  const now = (deps.now ?? Date.now)();
  const waitForLock = childAction || action === 'report';
  const preview =
    operatorAction && !input.apply && input.digest === undefined && typeof input.id === 'string'
      ? input.id
      : undefined;
  const readOccurrence = async () => {
    const occurrence = await withNative(current, deps, (host) => host.occurrence(caller));
    if (
      'nativeId' in activation &&
      activation.nativeId &&
      activation.nativeId !== occurrence.automationId
    )
      throw new Error('dispatch-occurrence-mismatch');
    return occurrence;
  };
  const assertActive = () =>
    (deps.activation ?? inspectCodexDispatchActivation)(
      pluginData,
      current.automationBinding,
      false,
      false,
      'intake',
    );
  const scheduled =
    action === 'next' || action === 'observe-denials'
      ? await (async () => {
          const state = await store.readManaged();
          const occurrence = await readOccurrence();
          if (state.run?.id !== occurrence.id) await assertActive();
          const denials =
            action === 'observe-denials' ? await observeDenials(state, current, deps) : undefined;
          const capacity =
            action === 'next' && (state.run?.id !== occurrence.id || state.run.actions < 12)
              ? await observeCapacity(state, current, deps, occurrence.id, now)
              : [];
          return { state, occurrence, denials, capacity };
        })()
      : undefined;
  return withRecoveryJournal(
    store,
    preview,
    async (state, save, signal) => {
      if (!operatorAction && !childAction) {
        const occurrence = scheduled?.occurrence ?? (await readOccurrence());
        if (scheduled) {
          if (state.resetGeneration !== scheduled.state.resetGeneration)
            throw new Error('notification-reset-stale-operation');
          if (state.run?.id !== occurrence.id && state.run?.id !== scheduled.state.run?.id)
            throw new Error('dispatch-occurrence-mismatch');
          if (
            scheduled.denials &&
            !isDeepStrictEqual(denialInputs(scheduled.state), denialInputs(state))
          )
            throw Object.assign(new Error(stateSnapshotConflictCode), {
              code: stateSnapshotConflictCode,
            });
        }
        await acceptCodexIntakeOccurrence(
          state,
          occurrence,
          scheduled ? async () => {} : assertActive,
          save,
        );
        if (action !== 'report' && action !== 'observe-denials') {
          if (state.run!.actions >= 12) {
            await save();
            return { status: 'budget-exhausted', changed: false, nextAction: 'report' };
          }
          state.run!.actions++;
        }
        await save();
      }
      const fresh = async () => {
        const selected = await selectCodexTaskContext(pluginData, deps);
        const allowed = manualOwner
          ? { sourceThreadId: manualOwner.sourceThreadId }
          : await (deps.activation ?? inspectCodexDispatchActivation)(
              pluginData,
              selected.automationBinding,
              operatorRecovery,
              true,
            );
        if (
          selected.store.location.scope !== current.store.location.scope ||
          allowed.sourceThreadId !== activation.sourceThreadId
        )
          throw new Error('dispatch-workspace-binding-changed');
      };
      const tx: CodexDispatchTransaction = {
        pluginData,
        current,
        deps,
        state,
        admitted,
        activation,
        caller,
        now,
        signal,
        save,
        fresh,
      };
      const fail = (record: DispatchRecord, error: unknown) => failDispatch(record, error, tx);
      if (action === 'report')
        return reportDispatch(input, {
          state,
          admitted,
          intakeStore: current.store,
          claimStore: deps.claimStore,
          now,
          save,
          debug: current.manifest.debug,
          slots: codexIntakePolicy(current.manifest)?.policy.maxConcurrentItems ?? 3,
        });
      if (action === 'observe-denials') {
        // reconcile anchored refusals before selecting or reclassifying any pending operation.
        for (const [id, result] of scheduled!.denials!) {
          const record = state.records.find((entry) => entry.id === id)!;
          try {
            if ('error' in result) throw result.error;
            await retainIntakeDenial(record, tx, result.evidence);
          } catch (error) {
            const result = await fail(record, error);
            // An exact task's missing or conflicting evidence does not establish a shared refusal.
            if (deferredDenial(error)) continue;
            if (state.run) state.run.stopped = 'blocked';
            await save();
            return {
              ...result,
              nextAction: 'report',
              instruction:
                'Native refusal evidence is shared, ambiguous, or unavailable. Stop this occurrence and report it; do not retry the held action.',
            };
          }
        }
        return { status: 'ready', changed: false, nextAction: 'next' };
      }
      if (action === 'next') {
        let changed = false;
        for (const { before, observed } of scheduled!.capacity) {
          const record = state.records.find((entry) => entry.id === before.id);
          if (!record || !isDeepStrictEqual(record, before)) continue;
          record.capacityObservation = observed.capacityObservation;
          if (observed.nativeInactive) record.nativeInactive = true;
          else delete record.nativeInactive;
          changed = true;
        }
        if (changed) await save();
        return nextDispatch(input, tx);
      }
      if (typeof input.id !== 'string') throw new Error('dispatch-request-invalid');
      const record = state.records.find((entry) => entry.id === input.id);
      const intake = record && dispatchAdmission(record, admitted.records ?? []);
      if (!record || !intake) throw new Error('dispatch-receipt-missing');
      if (record.supersededBy && action !== 'recover') throw new Error('dispatch-task-superseded');
      if (record.reset) throw new Error('dispatch-assessment-reset');
      if (record.retirement && !operatorRetire) throw new Error('dispatch-assessment-retired');
      if (record.handoff && !operatorRetire && !['context', 'recover'].includes(action))
        throw new Error('dispatch-assessment-handed-off');
      if (
        action === 'recover' ||
        action === 'retire' ||
        action === 'reset' ||
        action === 'retry-denied'
      )
        return recoverDispatch(input, {
          action,
          state,
          record,
          intake,
          sourceThreadId: activation.sourceThreadId,
          manifestDigest: current.digest,
          issueUrl: issueUrl(intake),
          caller,
          now,
          readConfiguration:
            deps.readCleanupConfiguration ?? (() => codexCleanupConfiguration(pluginData)),
          save,
          fresh: async () => {
            await fresh();
            if (
              action === 'retry-denied' &&
              (await selectCodexTaskContext(pluginData, deps)).digest !== current.digest
            )
              throw new Error('dispatch-recovery-stale');
          },
          revalidate: () => {
            const latest =
              action === 'retry-denied'
                ? (admitted.records.findLast((entry) => issueKey(entry) === record.issueKey) ??
                  intake)
                : intake;
            if (action === 'retry-denied' && liveWorkflowPolicy(current.manifest, 'codex', latest))
              throw new Error('dispatch-recovery-policy-held');
            return revalidateDispatchAssignment(
              current,
              latest,
              deps,
              signal,
              action === 'recover',
              action === 'recover' ? record : undefined,
            );
          },
          connect: () => (deps.connect ?? connectCodexGitHub)(current.workspace, signal),
          withNative: (operation) => withNative(current, deps, operation),
          deliveryConnect: deps.deliveryConnect,
          git: deps.git,
          ...(!('initiation' in intake) && deps.claims?.recover
            ? {
                claim: async (operation: 'preview' | 'reserve') => {
                  const checked = await revalidateDispatchAssignment(
                    current,
                    intake,
                    deps,
                    signal,
                    true,
                    record,
                  );
                  return deps.claims!.recover!(
                    intake,
                    checked.client,
                    record,
                    automationHash([record.id, 'recovery']),
                    operation,
                  );
                },
              }
            : {}),
        });
      if (action === 'prepare' || action === 'reconcile') {
        if (
          await reconcileIntakeDenial(
            record,
            tx,
            action === 'prepare' &&
              record.preparationObservation?.sourceThreadId === caller &&
              record.preparationObservation?.turnId === state.run?.id,
          )
        )
          return { ...notice(record, intake), denial: record.denial };
      }
      if ((action === 'reconcile' || action === 'prepare') && record.creationFailure?.terminal) {
        if (input.receipt !== undefined) throw new Error('dispatch-creation-not-prepared');
        return notice(record, intake);
      }
      if (action === 'prepare') return prepareDispatch(input, record, intake, tx);
      if (action === 'reconcile' || childAction) {
        try {
          if (
            action === 'reconcile' &&
            input.receipt === undefined &&
            dispatchCreationStatus(record) === 'routing' &&
            record.context &&
            record.project &&
            record.routingInstructions &&
            unpreparedDispatch(record)
          ) {
            await revalidateDispatchAssignment(current, intake, deps, signal);
            return dispatchRoutingRequired(record, current, false);
          }
          if (action === 'reconcile' && input.receipt !== undefined) {
            if (
              !nativeObject(input.receipt) ||
              Object.keys(input.receipt).some(
                (key) => !['threadId', 'clientThreadId', 'hostId'].includes(key),
              ) ||
              (input.receipt.hostId !== undefined && input.receipt.hostId !== 'local')
            )
              throw new Error('dispatch-native-receipt-invalid');
            for (const key of ['threadId', 'clientThreadId'] as const) {
              const value = input.receipt[key];
              if (value !== undefined) {
                if (
                  typeof value !== 'string' ||
                  !value ||
                  value.length > 4096 ||
                  (record[key === 'threadId' ? 'receiptThreadId' : key] &&
                    record[key === 'threadId' ? 'receiptThreadId' : key] !== value)
                )
                  throw new Error('dispatch-native-receipt-invalid');
                if (
                  state.records.some(
                    (other) =>
                      other.id !== record.id &&
                      [other.threadId, other.receiptThreadId, other.clientThreadId].includes(value),
                  )
                )
                  throw new Error('dispatch-native-receipt-reused');
              }
            }
            // validate the entire receipt before retaining either identity.
            if (input.receipt.threadId !== undefined)
              record.receiptThreadId = input.receipt.threadId as string;
            if (input.receipt.clientThreadId !== undefined)
              record.clientThreadId = input.receipt.clientThreadId as string;
            await save();
          }
          if (childAction && record.threadId && record.threadId !== caller)
            throw new Error('dispatch-assessment-caller-mismatch');
          await revalidateDispatchAssignment(current, intake, deps, signal, true, record);
          const native = await recover(
            current,
            record,
            intake,
            deps,
            save,
            childAction ? caller : (record.threadId ?? record.receiptThreadId),
            record.handoff ? 'handoff' : 'assessment',
            true,
            state.records,
          );
          await fresh();
          if (childAction) return assessDispatch(action, input, record, intake, native, tx);
          const result = notice(record, intake);
          await save();
          return result;
        } catch (error) {
          if (childAction) throw error;
          return fail(record, error);
        }
      }
      throw new Error('dispatch-action-invalid');
    },
    waitForLock,
  )
    .then((step) => (typeof step === 'function' ? step() : step))
    .then(async (result) => {
      if (
        operatorRetire &&
        (input.apply || input.digest !== undefined) &&
        result?.status === 'retirement-pending'
      )
        return (
          (await reconcileCodexLifecycle(pluginData, deps, input.threads, {
            id: String(input.id),
            caller,
          })) ?? result
        );
      return result;
    })
    .catch((error: unknown) => {
      if (nativeObject(error) && error.code === 'private-state-file-lock-busy') {
        const contention = workflowFailure(error, error.code).contention;
        return {
          status: 'busy',
          changed: false,
          ...(contention ? { contention } : {}),
          ...(childAction
            ? {
                instruction:
                  'The dispatch journal is temporarily busy. Retry this same request; do not investigate or create another chat.',
              }
            : {}),
        };
      }
      throw error;
    });
}

function denialCandidate(record: DispatchRecord) {
  return !record.reviewAdmission && !record.supersededBy && !record.reset && !record.retirement;
}

function denialInputs(state: DispatchState) {
  // Native history can associate a refusal with a different retained preparation.
  // Compare those anchors as well as each observed creation's own inputs.
  return state.records.map((record) => [
    record.id,
    record.createdAt,
    denialCandidate(record),
    record.sourceThreadId,
    record.preparationObservation,
    record.preparationTurnId,
    record.creationAfterItemId,
    record.request,
    record.context,
    record.project,
    record.manualIssue?.id,
    record.denial,
    record.blocker,
    record.retryAfter,
    record.creationRecovery,
    record.threadId,
    record.receiptThreadId,
    record.clientThreadId,
    record.worktree,
    record.handoff,
  ]);
}

function deferredDenial(error: unknown) {
  return ['dispatch-denial-history-unavailable', 'dispatch-denial-execution-unresolved'].includes(
    workflowFailure(error, 'dispatch-operation-failed').code,
  );
}

async function observeDenials(
  state: DispatchState,
  current: CodexDispatchTransaction['current'],
  deps: CodexDispatchDependencies,
) {
  type Observation =
    { evidence: Awaited<ReturnType<typeof observeIntakeDenial>> } | { error: unknown };
  const observations = new Map<string, Observation>();
  for (const record of state.records.filter(denialCandidate)) {
    try {
      observations.set(record.id, {
        evidence: await observeIntakeDenial(record, { current, deps, state }),
      });
    } catch (error) {
      observations.set(record.id, { error });
      if (!deferredDenial(error)) break;
    }
  }
  return observations;
}

async function observeCapacity(
  state: DispatchState,
  current: CodexDispatchTransaction['current'],
  deps: CodexDispatchDependencies,
  turnId: string,
  now: number,
) {
  const records = state.records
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
  const observations = [];
  for (const before of records) {
    const observed = structuredClone(before);
    try {
      await withNative(current, deps, (native) =>
        reconcileCodexCapacity(observed, native, turnId, now),
      );
    } catch (error) {
      delete observed.nativeInactive;
      observed.capacityObservation = {
        ...observed.capacityObservation,
        at: now,
        code: workflowFailure(error, 'dispatch-capacity-observation-unavailable').code,
      };
    }
    observations.push({ before, observed });
  }
  return observations;
}
