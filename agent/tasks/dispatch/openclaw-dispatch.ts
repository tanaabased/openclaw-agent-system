import { hasIssueTarget } from '../task-admission.ts';
import openClawReview from '../review/openclaw-review.ts';
import openClawResponse from '../response/openclaw-response.ts';
import { selectOpenClawTaskContext } from '../context/openclaw-task-context.ts';
import { withDispatchTask } from './dispatch-task-scope.ts';
import dispatchCreationStatus from './dispatch-creation-status.ts';
import { isDeepStrictEqual } from 'node:util';
import type { Static } from 'typebox';
import { Value } from 'typebox/value';
import { snapshotGuard, stateSnapshotConflictCode } from '../../../core/merge-state-snapshot.ts';
import { privateStateFileLockBusyErrorCode } from '../../../core/private-state-file-lock.ts';
import openClawDeliveryRecovery from '../delivery/openclaw-delivery-recovery.ts';
import type { DispatchAuthority } from '../../../credentials/session-dispatch.ts';
import type { AgentManifest } from '../../../manifest/types.ts';
import { launchRequestSchema } from '../../../tools/dispatch/launch-schema.ts';
import {
  assertDispatchModelRequest,
  type dispatchParameters,
} from '../../../tools/dispatch/tool-schema.ts';
import assessmentMaterial from '../assessment/assessment-material.ts';
import renderNativeAssessment, { renderBoundAssessment } from '../assessment/assessment-render.ts';
import DiscoveryBudget, { openClawCoordinatorDiscoveryMs } from '../../discovery-budget.ts';
import discoveryNotice from '../../discovery-notice.ts';
import dispatchInspection, { dispatchInspectionSummary } from './dispatch-inspection.ts';
import {
  dispatchFailurePhase,
  repositoryPreparationFailure,
  scheduleDispatchRetry,
} from './dispatch-retry.ts';
import feedbackContextMaterial from '../feedback/feedback-context-material.ts';
import implementationMaterial, {
  type ImplementationMaterialRead,
} from '../implementation/implementation-material.ts';
import issueLaunch from './issue-launch.ts';
import launchPending from './launch-pending.ts';
import { WorkflowPolicyHeld } from '../live-workflow-policy.ts';
import { dispatchAdmission } from '../managed-issue.ts';
import {
  assertNativeContextInput,
  isNativeContextRequest,
  isNativeFeedbackRequest,
  nativeContextRequest,
  nativeContextResponse,
} from '../context/native-context-request.ts';
import {
  isNativeDispatchSelection,
  nativeDispatchDigest,
  nativeDispatchResponse,
  nativeDispatchSelection,
} from './native-dispatch-selection.ts';
import nativeFeedbackReconciliation from '../feedback/native-feedback-reconciliation.ts';
import nativeFeedbackSource from '../feedback/native-feedback-source.ts';
import { nativeMaterialResponse } from '../context/native-material.ts';
import nativeOperatorSelection from '../native-operator-selection.ts';
import openClawAssessmentEntry from '../assessment/openclaw-assessment-entry.ts';
import reconcileOpenClawLifecycle from './openclaw-assignment-lifecycle.ts';
import dispatchCapacity from './openclaw-capacity.ts';
import OpenClawDispatchAdmission from './openclaw-dispatch-admission.ts';
import OpenClawDispatchContext, {
  openClawDispatchFailureCode,
  type OpenClawDispatchDependencies,
  type OpenClawDispatchTransaction,
} from './openclaw-dispatch-context.ts';
import OpenClawDispatchCoordinator from './openclaw-dispatch-coordinator.ts';
import OpenClawDispatchIssue from './openclaw-dispatch-issue.ts';
import recoverOpenClawTask from './openclaw-dispatch-recovery.ts';
import retireOpenClawTask from '../retirement/openclaw-dispatch-retirement.ts';
import {
  type default as OpenClawDispatchStore,
  preserveOpenClawProgress,
  type OpenClawDispatchRecord,
} from './openclaw-dispatch-state.ts';
import openClawEntryContext from '../context/openclaw-entry-context.ts';
import { resolveOpenClawTurnFeedback } from '../feedback/openclaw-feedback-input.ts';
import {
  saveFeedbackCheckpoint,
  applyOpenClawFeedbackScans,
  scanOpenClawFeedback,
} from '../feedback/openclaw-feedback-scan.ts';
import openClawImplementationEntry from '../implementation/openclaw-implementation-entry.ts';
import { sameIntakeRun } from '../../openclaw-intake-pass.ts';
import openClawNativeMaterial from '../context/openclaw-native-material.ts';
import retireOpenClawNative from '../retirement/openclaw-native-retirement.ts';
import { nativeTurnFor } from '../../openclaw-native-turns.ts';
import openClawReply from '../feedback/openclaw-reply.ts';
import reconcileOpenClawRetirementEffects from '../retirement/openclaw-retirement-effects.ts';
import {
  describeIssueSession,
  IssueSessionMismatchError,
  type DispatchCaller,
} from '../../openclaw-session-create.ts';
import workflowFailure, { workflowFailureStep } from '../workflow-failure.ts';
import workflowRecovery from '../workflow-recovery.ts';
import workflowStatus from '../workflow-status.ts';
export { openClawDispatchFailureCode } from './openclaw-dispatch-context.ts';
export type { OpenClawDispatchDependencies } from './openclaw-dispatch-context.ts';
export async function checkpointOpenClawDispatchFailure(
  store: OpenClawDispatchStore,
  id: string,
  error: unknown,
  now: () => number,
  stage?: OpenClawDispatchRecord['failureStage'],
) {
  let failure = error;
  let code = openClawDispatchFailureCode(failure);
  let status: 'blocked' | 'waiting' | 'retrying' = 'waiting';
  await store.checkpointFailure(id, (record) => {
    if (stage === 'worktree' && !record.request) {
      failure = repositoryPreparationFailure(error);
      code = openClawDispatchFailureCode(failure);
    }
    record.blocker = code;
    scheduleDispatchRetry(record, code, failure, now(), stage === 'worktree' && !record.request);
    if (stage) record.failureStage = stage;
    status = dispatchFailurePhase(record, code, failure);
  });
  return {
    status,
    id,
    nextAction: 'next' as const,
    ...workflowFailure(failure, code),
    ...(stage ? { stage } : {}),
    ...(error instanceof IssueSessionMismatchError ? { mismatchedField: error.field } : {}),
  };
}

export function assertUniqueActiveIssues(records: OpenClawDispatchRecord[]) {
  const activeKeys = records
    .filter(
      (record) =>
        !record.supersededBy && !record.retirement && !record.reset && !record.manualIssue?.fresh,
    )
    .map((record) => record.issueKey);
  if (new Set(activeKeys).size !== activeKeys.length) throw snapshotGuard('duplicate-active-issue');
}

export default class OpenClawDispatch {
  private readonly context: OpenClawDispatchContext;
  private readonly issue: OpenClawDispatchIssue;
  private readonly coordinator: OpenClawDispatchCoordinator;
  private readonly admission: OpenClawDispatchAdmission;
  constructor(readonly dependencies: OpenClawDispatchDependencies) {
    this.context = new OpenClawDispatchContext(dependencies);
    this.issue = new OpenClawDispatchIssue(this.context);
    this.coordinator = new OpenClawDispatchCoordinator(this.context, this.issue, (...args) =>
      this.validate(...args),
    );
    this.admission = new OpenClawDispatchAdmission(this.context);
  }
  scope(...args: Parameters<OpenClawDispatchContext['scope']>) {
    return this.context.scope(...args);
  }
  validate(...args: Parameters<OpenClawDispatchContext['validate']>) {
    return this.context.validate(...args);
  }
  promptContext(...args: Parameters<OpenClawDispatchContext['promptContext']>) {
    return this.context.promptContext(...args);
  }
  check(...args: Parameters<OpenClawDispatchCoordinator['check']>) {
    return this.coordinator.check(...args);
  }
  private async block(
    store: OpenClawDispatchStore,
    id: string,
    error: unknown,
    stage?: OpenClawDispatchRecord['failureStage'],
  ) {
    return checkpointOpenClawDispatchFailure(
      store,
      id,
      error,
      this.dependencies.now ?? Date.now,
      stage,
    );
  }
  runModel(...args: Parameters<OpenClawDispatch['runModelScoped']>) {
    return withDispatchTask('openclaw', args[2].sessionKey, () => this.runModelScoped(...args));
  }
  private async runModelScoped(
    manifest: AgentManifest,
    workspace: string,
    caller: DispatchCaller,
    input: Record<string, unknown>,
    operator = false,
    authority: DispatchAuthority = {},
  ) {
    if (isNativeContextRequest('dispatch', input)) assertNativeContextInput(input);
    assertDispatchModelRequest(input);
    if (input.action === 'review')
      return openClawReview(
        this.dependencies,
        manifest,
        workspace,
        caller,
        input,
        operator,
        authority,
      );
    if (input.action === 'response') {
      return this.dependencies.credential.use(authority, (request) =>
        openClawResponse(request, caller, input.blocks as unknown[] | undefined),
      );
    }
    const modelInput = input;
    if (input.material)
      input = await this.dependencies.credential.use(authority, (request) =>
        openClawNativeMaterial(request, caller, 'agent_system_dispatch', input),
      );
    if (input.action === 'context') {
      const retained = await this.context.readTurnContext(
        manifest,
        workspace,
        { ...caller, agentId: manifest.agent.id },
        authority,
      );
      if (!retained)
        return {
          status: 'unmanaged-turn',
          instructions:
            'No admitted task was verified for this native chat. Continue ordinary native work; do not enroll or invent a task.',
        };
      return nativeMaterialResponse(
        assessmentMaterial(
          retained.context,
          { action: 'context' },
          input.material as ImplementationMaterialRead | undefined,
        ),
        'agent_system_dispatch',
        modelInput,
      );
    }
    let request = input;
    if (input.action === 'retry') {
      const current = await this.scope(manifest, workspace);
      const record = nativeOperatorSelection(
        input,
        (await current.journal.read()).records,
        current.admitted.records,
        caller.sessionKey,
      );
      request = { action: 'retry', id: record.id };
    }
    if (input.action === 'recover') {
      const current = await this.scope(manifest, workspace);
      const record = await openClawEntryContext(
        {
          manifest,
          workspace,
          caller,
          action: input,
          operator,
          authority,
          dependencies: this.dependencies,
        },
        async (entry) =>
          nativeOperatorSelection(
            input,
            (await current.journal.read()).records,
            current.admitted.records,
            caller.sessionKey,
            entry,
          ),
      );
      const authored = { ...input };
      delete authored.target;
      delete authored.chat;
      delete authored.preview;
      request = { ...authored, id: record.id, apply: !input.preview };
    }
    if (input.action === 'retire') {
      if (!operator) throw new Error('dispatch-operator-required');
      await authority.assertCurrent?.();
      if (!input.preview && !input.native)
        await reconcileOpenClawRetirementEffects({
          dependencies: this.dependencies,
          manifest,
          workspace,
        });
      const authored = { ...input };
      delete authored.target;
      delete authored.preview;
      request = { ...authored, apply: !input.preview };
      if (!input.native) {
        const current = await this.scope(manifest, workspace);
        const record = nativeOperatorSelection(
          input,
          (await current.journal.read()).records,
          current.admitted.records,
          caller.sessionKey,
        );
        request.id = record.id;
      }
    }
    if (isNativeDispatchSelection(input.action)) {
      const current = await this.scope(manifest, workspace);
      const record = nativeDispatchSelection(
        input,
        (await current.journal.read()).records,
        current.admitted.records,
        caller.sessionKey,
      );
      const authored = { ...input };
      delete authored.target;
      request = {
        ...authored,
        id: record.id,
        ...(input.action === 'prepare' ? { digest: nativeDispatchDigest(record, 'openclaw') } : {}),
      };
    }
    if (isNativeContextRequest('dispatch', input)) {
      assertNativeContextInput(input);
      const current = await workflowFailureStep('dispatch-scope', () =>
        this.scope(manifest, workspace),
      );
      const owners = (
        await workflowFailureStep('task-validation', () => current.journal.read())
      ).records.filter((record) => record.threadId === caller.sessionKey);
      if (owners.length > 1) throw new Error('native-context-owner-ambiguous');
      const owner = owners[0];
      if (!owner && input.action === 'feedback' && input.operation === 'reconcile') {
        const authored = { ...input };
        delete authored.source;
        request = {
          ...authored,
          ...nativeFeedbackReconciliation(
            (await current.journal.read()).records,
            current.admitted.records,
            caller.sessionKey,
            input.source,
          ),
        };
      } else {
        request = nativeContextRequest(input, owner);
      }
      if (owner && isNativeFeedbackRequest('dispatch', input)) {
        const admission = dispatchAdmission(owner!, current.admitted.records);
        const selected = input.source
          ? undefined
          : await this.dependencies.credential.use(authority, (request) =>
              resolveOpenClawTurnFeedback(owner, caller, request, this.dependencies.config()),
            );
        const event = nativeFeedbackSource(
          owner.feedback?.events ?? [],
          selected?.event.id,
          admission && `${admission.repository.owner.login}/${admission.repository.name}`,
          input.source,
        );
        const authored = { ...request };
        delete authored.source;
        request = { ...authored, eventId: event.id };
      }
    }
    let response = await this.run(
      manifest,
      workspace,
      caller,
      request as Static<typeof dispatchParameters>,
      operator,
      authority,
    );
    if (response && typeof response === 'object' && 'id' in response) {
      const current = await selectOpenClawTaskContext(
        this.dependencies.taskContext,
        manifest,
        workspace,
        {
          resolvePolicy: false,
        },
      );
      const journal = current.dispatch(this.dependencies.root);
      response = nativeDispatchResponse(
        response,
        (await journal.read()).records,
        (await current.store.read())?.records ?? [],
      );
    }
    return nativeMaterialResponse(
      nativeContextResponse(
        response,
        'dispatch',
        typeof input.source === 'string' ? input.source : undefined,
      ),
      'agent_system_dispatch',
      modelInput,
    );
  }
  run(...args: Parameters<OpenClawDispatch['runScoped']>) {
    return withDispatchTask('openclaw', args[2].sessionKey, () => this.runScoped(...args));
  }
  private async runScoped(
    manifest: AgentManifest,
    workspace: string,
    caller: DispatchCaller,
    input: Static<typeof dispatchParameters>,
    operator = false,
    authority: DispatchAuthority = {},
  ) {
    if (input.action === 'response')
      return this.dependencies.credential.use(authority, (request) =>
        openClawResponse(request, caller, input.blocks),
      );
    if (
      'material' in input &&
      input.material &&
      !(
        input.action === 'context' ||
        (input.action === 'implementation-context' && !input.scope) ||
        (input.action === 'feedback' && input.operation === 'context') ||
        (input.action === 'assessment' && ['context', 'render'].includes(input.operation)) ||
        (input.action === 'delivery' &&
          input.operation === 'compose' &&
          !input.publicText &&
          !input.title &&
          !input.body &&
          input.pullRequest === undefined) ||
        (input.action === 'reply' && ['context', 'compose'].includes(input.operation)) ||
        (input.action === 'implementation' &&
          input.operation === 'context' &&
          !input.scope &&
          !input.plan)
      )
    )
      throw new Error('implementation-material-request-invalid');
    const response = await (input.action === 'launch'
      ? this.launch(manifest, workspace, caller, input, operator, authority)
      : this.execute(manifest, workspace, caller, input, operator, authority));
    if (
      input.action === 'implementation-context' ||
      (input.action === 'implementation' && input.operation === 'context')
    ) {
      if (response.status === 'verified' && 'implementation' in response) {
        const request =
          input.action === 'implementation'
            ? {
                action: 'implementation',
                operation: 'context',
                ...(input.target ? { target: input.target } : {}),
              }
            : { action: 'implementation-context', id: input.id };
        return workflowFailureStep('implementation-material', () =>
          implementationMaterial(response, request, input.material),
        );
      }
    }
    if (
      input.action === 'feedback' &&
      input.operation === 'context' &&
      response.status === 'verified'
    )
      return feedbackContextMaterial(
        { ...response, id: input.id },
        { action: 'feedback', operation: 'context', id: input.id, eventId: input.eventId },
        input.material,
      );
    if (
      input.action === 'context' &&
      'resultContract' in response &&
      response.resultContract === 'assessment-result/v1'
    )
      return assessmentMaterial(response, { action: 'context', id: input.id }, input.material);
    return response;
  }
  private async launch(
    manifest: AgentManifest,
    workspace: string,
    caller: DispatchCaller,
    input: Extract<
      Static<typeof dispatchParameters>,
      {
        action: 'launch';
      }
    >,
    operator: boolean,
    authority: DispatchAuthority,
  ) {
    if (!Value.Check(launchRequestSchema, input)) throw new Error('launch-request-invalid');
    const action = input;
    const admitted = await openClawEntryContext(
      { manifest, workspace, caller, action, operator, authority, dependencies: this.dependencies },
      async (context) => {
        const selected = await selectOpenClawTaskContext(
          this.dependencies.taskContext,
          manifest,
          workspace,
          {
            resolvePolicy: false,
          },
        );
        const journal = selected.dispatch(this.dependencies.root);
        const client = await this.dependencies.connect(
          { manifest, workspaceDir: workspace },
          authority.signal ?? AbortSignal.timeout(60000),
        );
        return issueLaunch<OpenClawDispatchRecord>({
          action,
          context,
          journal,
          scope: selected.store.location.scope,
          intakeStore: selected.store,
          ...(this.dependencies.claims
            ? { claim: (event, id) => this.dependencies.claims!.manual(event, client, id) }
            : {}),
          client,
          create: (record) => record,
          verifyExisting: async (record) => {
            await this.dependencies.credential.use(authority, (request) =>
              describeIssueSession(request, record, this.dependencies.config(), 'retained'),
            );
          },
        });
      },
    );
    if (action.operation === 'context' || admitted.status === 'clarification-needed')
      return admitted;
    if (!('id' in admitted)) throw new Error('launch-owner-unavailable');
    const selected = await this.context.scope(manifest, workspace);
    const record = (await selected.journal.read()).records.find(
      (entry) => entry.id === admitted.id,
    );
    if (
      !record?.manualIssue ||
      record.sourceThreadId !== caller.sessionKey ||
      (admitted.status === 'existing' &&
        (!launchPending(record) || action.operation !== 'reconcile'))
    )
      return admitted;
    if (action.operation === 'prepare') {
      if (
        !action.assessment ||
        !action.title ||
        !('digest' in admitted) ||
        typeof admitted.digest !== 'string'
      )
        throw new Error('launch-preparation-required');
      const prepared = await this.execute(
        manifest,
        workspace,
        caller,
        {
          action: 'prepare',
          id: admitted.id,
          assessment: action.assessment,
          ...(action.fallback ? { fallback: action.fallback } : {}),
          title: action.title,
          digest: admitted.digest,
        },
        true,
        authority,
      );
      if (!prepared || !('status' in prepared) || prepared.status !== 'session-created')
        return prepared;
    }
    if (!record.sessionCreation?.verified && action.operation === 'reconcile') {
      const recovered = await this.execute(
        manifest,
        workspace,
        caller,
        { action: 'reconcile', id: admitted.id },
        true,
        authority,
      );
      if (!recovered || !('status' in recovered) || recovered.status !== 'session-created')
        return recovered;
    }
    return this.execute(
      manifest,
      workspace,
      caller,
      { action: 'assess', id: admitted.id },
      true,
      authority,
    );
  }
  private async execute(
    manifest: AgentManifest,
    workspace: string,
    caller: DispatchCaller,
    input: Exclude<
      Static<typeof dispatchParameters>,
      {
        action: 'launch' | 'response';
      }
    >,
    operator = false,
    authority: DispatchAuthority = {},
  ) {
    if (input.action === 'review')
      return openClawReview(
        this.dependencies,
        manifest,
        workspace,
        caller,
        input,
        operator,
        authority,
      );
    if (input.action === 'implementation') {
      const context = await openClawImplementationEntry({
        manifest,
        workspace,
        caller,
        action: input,
        operator,
        authority,
        dependencies: this.dependencies,
      });
      let id: string;
      if (context.status === 'native' && 'id' in context) {
        if (input.operation !== 'delivery') return context;
        id = context.id;
      } else {
        if (context.status !== 'managed' || !('owner' in context) || !context.owner) return context;
        id = context.owner.id;
      }
      input =
        input.operation === 'delivery'
          ? {
              action: 'delivery',
              id,
              operation: input.deliveryOperation ?? 'prepare',
              title: input.title,
              body: input.body,
              base: input.base,
            }
          : input.operation === 'context'
            ? { action: 'implementation-context', id, scope: input.scope, material: input.material }
            : input.operation === 'result' && input.result
              ? { action: 'implementation-result', id, implementationResult: input.result }
              : { action: 'implementation-context', id };
    }
    if (input.action === 'assessment' && input.operation === 'render') {
      if (caller.sessionKey) {
        const current = await selectOpenClawTaskContext(
          this.dependencies.taskContext,
          manifest,
          workspace,
          {
            resolvePolicy: false,
          },
        );
        const journal = current.dispatch(this.dependencies.root);
        return renderBoundAssessment(input, {
          runtime: 'openclaw',
          records: (await journal.read()).records,
          admitted: (await current.store.read())?.records ?? [],
          session: caller.sessionKey,
          workspace,
          debug: manifest.debug,
          workflow: manifest.github?.notifications?.issueAssignment,
          repositoryDefault: async (admitted) => {
            const client = await this.dependencies.connect(
              { manifest, workspaceDir: workspace },
              authority.signal ?? new AbortController().signal,
            );
            return (
              await client.getRepository(admitted.repository.owner.login, admitted.repository.name)
            ).defaultBranch;
          },
        });
      }
      return renderNativeAssessment(input, 'openclaw');
    }
    if (input.action === 'assessment')
      return openClawAssessmentEntry({
        manifest,
        workspace,
        caller,
        action: input,
        operator,
        authority,
        dependencies: this.dependencies,
      });
    if (input.action === 'recover')
      return recoverOpenClawTask({
        service: this.context,
        manifest,
        workspace,
        caller,
        input,
        operator,
        authority,
      });
    if (input.action === 'retire' && input.native !== undefined)
      return retireOpenClawNative({
        dependencies: this.dependencies,
        manifest,
        workspace,
        caller,
        native: input.native,
        digest: input.digest,
        apply: input.apply,
        operator,
        authority,
      });
    if (input.action === 'retire')
      return retireOpenClawTask({
        service: this.context,
        manifest,
        workspace,
        caller,
        input,
        operator,
        authority,
      });
    if (input.action === 'reply')
      return openClawReply({
        manifest,
        workspace,
        caller,
        action: input,
        operator,
        authority,
        dependencies: this.dependencies,
      });
    if (input.action === 'check')
      return this.check(manifest, workspace, authority.signal, input.observation);
    if (input.action === 'report')
      return this.coordinator
        .report(manifest, workspace, caller, authority)
        .catch((error: unknown) => {
          if (openClawDispatchFailureCode(error) === privateStateFileLockBusyErrorCode)
            return {
              status: 'busy' as const,
              ...workflowFailure(error, privateStateFileLockBusyErrorCode),
            };
          throw error;
        });
    if (input.action === 'delivery' && input.operation === 'present') {
      const selected = await selectOpenClawTaskContext(
        this.dependencies.taskContext,
        manifest,
        workspace,
      );
      const admitted = (await this.context.scope(manifest, workspace)).admitted;
      if (!admitted) throw new Error('dispatch-intake-record-missing');
      const journal = selected.dispatch(this.dependencies.root);
      return this.issue.present(manifest, workspace, caller, input, authority, {
        admitted,
        journal,
      });
    }
    const workAction =
      input.action === 'handoff' ||
      input.action === 'implementation-context' ||
      input.action === 'implementation-result' ||
      input.action === 'delivery';
    const feedbackChild = input.action === 'feedback' && input.operation !== 'reconcile';
    const childAction = input.action === 'context' || workAction || feedbackChild;
    let current = await workflowFailureStep('dispatch-scope', () =>
      this.scope(manifest, workspace),
    );
    const retained =
      'id' in input && input.id
        ? (await current.journal.readOwnerSnapshot({ id: input.id })).records[0]
        : undefined;
    const sourceThreadId =
      (childAction || retained?.manualIssue ? retained?.sourceThreadId : undefined) ??
      (await this.dependencies.coordinator(manifest, current.workspace));
    let preparationStage: OpenClawDispatchRecord['failureStage'] = 'validation';
    let enteredTransaction = false;
    if (input.action === 'retry' && !operator) throw new Error('dispatch-operator-required');
    if (
      !childAction &&
      caller.sessionKey !== sourceThreadId &&
      !(operator && ['inspect', 'retry'].includes(input.action))
    )
      throw new Error('dispatch-intake-caller-required');
    if (!childAction && !operator) {
      const before = await current.journal.readHeader();
      if (!before.openclawOccurrence || !sameIntakeRun(before.openclawOccurrence, caller)) {
        const code = await this.dependencies.intake.readiness(manifest, current.workspace);
        if (code) throw new Error(code);
        await current.journal.registerOccurrence(
          before,
          {
            sessionKey: caller.sessionKey,
            sessionId: caller.sessionId,
            runId: caller.runId,
          },
          authority.assertCurrent,
        );
      }
    }
    if (input.action === 'next') {
      this.dependencies.discoveryTrace?.({
        runId: caller.runId,
        phase: 'entry',
        hasJobId: Boolean(caller.jobId),
      });
      await reconcileOpenClawLifecycle({ service: this, manifest, workspace, authority });
    }
    if (input.action === 'next' && caller.jobId) {
      const snapshot = await current.journal.read();
      if (!snapshot.discoveryRun || !sameIntakeRun(snapshot.discoveryRun, caller)) {
        const startedAt = await this.dependencies.occurrenceStartedAt?.(
          manifest,
          workspace,
          caller,
          authority,
        );
        // a recent scan from a previous run cannot stand in for this occurrence.
        const reuse =
          startedAt !== undefined &&
          snapshot.discoveryCheckedAt !== undefined &&
          !snapshot.discoveryProgress?.pending &&
          snapshot.discoveryCheckedAt >= startedAt;
        this.dependencies.discoveryTrace?.({
          runId: caller.runId,
          phase: 'reuse',
          reuse,
          pending: snapshot.discoveryProgress?.pending,
          checkedAt: snapshot.discoveryCheckedAt,
          startedAt,
        });
        if (!reuse) {
          const checked = await this.check(
            manifest,
            workspace,
            authority.signal,
            undefined,
            undefined,
            new DiscoveryBudget(openClawCoordinatorDiscoveryMs, authority.signal),
          ).catch((error: unknown) => {
            this.dependencies.discoveryTrace?.({
              runId: caller.runId,
              phase: 'check',
              outcome: 'threw',
              code: openClawDispatchFailureCode(error),
            });
            throw error;
          });
          this.dependencies.discoveryTrace?.({
            runId: caller.runId,
            phase: 'check',
            outcome: checked.outcome,
            code: checked.code,
            more: checked.more,
            checkPhase: checked.diagnostic?.phase,
            reason: checked.diagnostic?.reason,
            elapsedMs: checked.diagnostic?.elapsedMs,
          });
          if (checked.outcome === 'failed')
            throw new Error(checked.code ?? 'dispatch-check-failed');
          await authority.assertCurrent?.();
          current = await this.scope(manifest, workspace);
        }
        await current.journal.transaction(
          async (state, save) => {
            await authority.assertCurrent?.();
            state.discoveryRun = {
              sessionKey: caller.sessionKey,
              sessionId: caller.sessionId,
              runId: caller.runId,
            };
            await save();
          },
          {
            signal: authority.signal,
            reconcile: (_before, _proposed, latest) => {
              // Check the pre-discovery snapshot, not just the state at the start of save.
              if (latest.resetGeneration !== snapshot.resetGeneration)
                throw new Error('notification-reset-stale-operation');
              if (
                !isDeepStrictEqual(latest.openclawOccurrence, snapshot.openclawOccurrence) ||
                (!operator &&
                  (!latest.openclawOccurrence ||
                    !sameIntakeRun(latest.openclawOccurrence, caller))) ||
                (!isDeepStrictEqual(latest.discoveryRun, snapshot.discoveryRun) &&
                  !(latest.discoveryRun && sameIntakeRun(latest.discoveryRun, caller)))
              )
                throw new Error('dispatch-occurrence-mismatch');
            },
          },
        );
      }
    }
    const snapshot = await current.journal.read();
    const issueRecords = snapshot.records.filter(hasIssueTarget(current.admitted.records));
    const discoverFeedback =
      input.action === 'next' &&
      !caller.jobId &&
      (!snapshot.discoveryCheckedAt ||
        Date.now() - snapshot.discoveryCheckedAt > 120000 ||
        issueRecords.some(
          (record) =>
            !record.supersededBy &&
            !record.retirement &&
            !record.reset &&
            (record.feedback?.discoveryPending ||
              Object.keys(record.feedback?.discovery ?? {}).length > 0),
        )) &&
      (await current.journal.checkpointHeader(
        snapshot.resetGeneration,
        (state) => {
          if (state.discoveryRun && sameIntakeRun(state.discoveryRun, caller)) return false;
          if (!isDeepStrictEqual(state.discoveryRun, snapshot.discoveryRun))
            throw new Error('dispatch-occurrence-mismatch');
          state.discoveryRun = {
            sessionKey: caller.sessionKey,
            sessionId: caller.sessionId,
            runId: caller.runId,
          };
          return true;
        },
        authority.signal,
      ));
    if (input.action === 'next')
      this.dependencies.discoveryTrace?.({
        runId: caller.runId,
        phase: 'feedback',
        sameRun: Boolean(snapshot.discoveryRun && sameIntakeRun(snapshot.discoveryRun, caller)),
        scan: discoverFeedback,
        pending: snapshot.discoveryProgress?.pending,
      });
    const scans = discoverFeedback
      ? await scanOpenClawFeedback({
          service: this,
          state: { ...snapshot, records: issueRecords },
          manifest,
          workspace: current.workspace,
          sourceThreadId,
          authority,
          now: (this.dependencies.now ?? Date.now)(),
          checkpoint: (scan) =>
            saveFeedbackCheckpoint(
              current.journal,
              scan,
              authority.assertCurrent,
              authority.signal,
            ),
        })
      : [];
    const transactionOptions: Parameters<typeof current.journal.transaction>[1] = {
      signal: authority.signal,
      ...(childAction &&
      'id' in input &&
      !retained?.predecessorId &&
      input.action !== 'delivery' &&
      input.action !== 'feedback'
        ? { taskId: input.id }
        : {}),
      reconcile: preserveOpenClawProgress,
      validate: (before, after) => {
        const newlyReserved = after.records.some(
          (record) =>
            record.request &&
            !record.manualIssue &&
            !before.records.find((previous) => previous.id === record.id)?.request,
        );
        if (
          newlyReserved &&
          dispatchCapacity(after, current.policy.policy.maxConcurrentItems, after.issuePickup)
            .occupied > current.policy.policy.maxConcurrentItems
        )
          throw new Error('dispatch-at-capacity');
        assertUniqueActiveIssues(after.records);
      },
    };
    return current.journal
      .transaction(async (state, save, transactionSignal) => {
        enteredTransaction = true;
        if (input.action === 'next') {
          delete state.discoveryCheckedAt;
          const presentation = discoveryNotice(state.discoveryProgress);
          if (presentation) {
            state.discoveryProgress!.reported = state.discoveryProgress!.pending;
            state.discoveryCheckedAt = Date.now();
            await save();
            return {
              status: 'discovery-progress' as const,
              presentation,
              instruction:
                'Present this status card, then call next again to process available work.',
            };
          }
        }
        if (scans.length) {
          await authority.assertCurrent?.();
          if ((await this.dependencies.coordinator(manifest, current.workspace)) !== sourceThreadId)
            throw new Error('feedback-schedule-owner-changed');
          if (applyOpenClawFeedbackScans(state.records, scans)) await save();
        }
        if (input.action === 'inspect') {
          const { records, summary, ...page } = dispatchInspection(
            state.records,
            current.admitted.records,
            input,
          );
          return {
            status: 'ready' as const,
            discoveryCheckedAt: state.discoveryCheckedAt,
            discoveryTimings: state.discoveryTimings,
            ...page,
            records: summary
              ? records.map(dispatchInspectionSummary)
              : records.map((record) => ({
                  id: record.id,
                  intakeId: record.intakeId,
                  phase: dispatchCreationStatus(record),
                  workflowStatus: workflowStatus(record),
                  assignmentObservation: record.assignmentObservation,
                  assignmentWarning:
                    record.assignmentObservation &&
                    workflowRecovery(record.assignmentObservation.code),
                  threadId: record.threadId,
                  effective: record.effective,
                  sessionCreation: record.sessionCreation,
                  nativeTurns: record.nativeTurns?.map(({ role, turn }) => ({
                    role,
                    runId: turn.runId,
                    status: turn.status,
                    consumedByEventId: turn.consumedByEventId,
                    replyEventId: turn.replyEventId,
                    cancelled: turn.cancelled,
                    failed: turn.failed,
                  })),
                  blocker: record.blocker,
                  failureStage: record.failureStage,
                  retirement: record.retirement,
                  lifecycleCheckedAt: record.lifecycleCheckedAt,
                  lifecyclePending: record.lifecyclePending,
                  feedback: record.feedback,
                })),
          };
        }
        const now = (this.dependencies.now ?? Date.now)();
        const tx: OpenClawDispatchTransaction = {
          manifest,
          workspace,
          caller,
          authority,
          current,
          state,
          save,
          transactionSignal,
          sourceThreadId,
          now,
        };
        if (input.action === 'next') return this.coordinator.next(tx);
        const record = state.records.find((entry) => entry.id === input.id);
        if (!record) throw new Error('dispatch-receipt-missing');
        const feedback = await this.issue.routeFeedback(input, record, tx);
        if (feedback !== undefined) return feedback;
        if (input.action === 'retry') {
          if (record.retirement) throw new Error('dispatch-issue-inactive');
          if (record.request) throw new Error('dispatch-native-recovery-required');
          record.manifestDigest = current.manifestDigest;
          await this.validate(manifest, workspace, record);

          delete record.blocker;
          delete record.failureStage;
          delete record.context;
          await save();
          return {
            status: 'routing-required' as const,
            id: record.id,
            instruction: 'The owning coordinator must call next for a fresh evidence snapshot.',
          };
        }
        if (
          childAction &&
          (caller.sessionKey !== record.threadId ||
            caller.sessionId !== record.sessionCreation?.sessionId ||
            !nativeTurnFor(record, 'assessment'))
        )
          throw new Error('dispatch-assessment-caller-mismatch');
        const verified = await workflowFailureStep('task-validation', () =>
          this.validate(
            manifest,
            workspace,
            record,
            workAction,
            false,
            undefined,
            authority.signal
              ? AbortSignal.any([authority.signal, transactionSignal])
              : transactionSignal,
            !(
              input.action === 'delivery' &&
              ['link', 'compose', 'candidate', 'announce'].includes(input.operation)
            ),
          ),
        );
        if (childAction) return this.issue.run(input, record, tx, verified, operator);
        return this.admission.run(input, record, tx, verified, (stage) => {
          preparationStage = stage;
        });
      }, transactionOptions)
      .catch(async (error: unknown) => {
        if (
          !enteredTransaction &&
          !childAction &&
          openClawDispatchFailureCode(error) === privateStateFileLockBusyErrorCode
        ) {
          authority.signal?.throwIfAborted();
          return {
            status: 'busy' as const,
            ...workflowFailure(error, privateStateFileLockBusyErrorCode),
            ...('id' in input ? { id: input.id } : {}),
          };
        }
        if (openClawDispatchFailureCode(error) === stateSnapshotConflictCode)
          return {
            status: 'busy' as const,
            ...workflowFailure(error, stateSnapshotConflictCode),
            ...(input.action === 'delivery'
              ? {
                  instructions: openClawDeliveryRecovery({
                    operation: input.operation,
                    code: stateSnapshotConflictCode,
                    linked: false,
                  }),
                }
              : {}),
          };
        if (!enteredTransaction) throw error;
        if (error instanceof WorkflowPolicyHeld)
          return {
            status: 'policy-held' as const,
            ...('id' in input ? { id: input.id } : {}),
            reason: error.reason,
            nextAction: 'next' as const,
          };
        if (input.action === 'prepare' || input.action === 'reconcile' || input.action === 'assess')
          return this.block(
            current.journal,
            input.id,
            authority.signal?.aborted ? new Error('dispatch-operation-cancelled') : error,
            preparationStage,
          );
        throw error;
      });
  }
}
