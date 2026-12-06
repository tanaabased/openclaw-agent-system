import { isDeepStrictEqual } from 'node:util';
import { stateSnapshotConflictCode } from '../../../core/merge-state-snapshot.ts';
import { withDispatchTask } from '../dispatch/dispatch-task-scope.ts';
import { resolve } from 'node:path';
import { Type } from 'typebox';
import { Value } from 'typebox/value';
import {
  isReviewFeedback,
  type GitHubCanonicalFeedback,
} from '../../../channels/github/provider/review-feedback.ts';
import { implementationMaterialSchema } from '../../../tools/dispatch/implementation-material-schema.ts';
import { automationHash } from '../../automation-hash.ts';
import {
  type inspectCodexDispatchActivation,
  inspectCodexFeedbackActivation,
} from '../../automations/codex-automation-activation.ts';
import codexContinuationNative from '../implementation/codex-continuation-native.ts';
import type { CodexDispatchDependencies } from '../dispatch/codex-dispatch-context.ts';
import { codexDispatchNative } from '../dispatch/codex-dispatch-native.ts';
import unsubmittedNativeRequest from '../dispatch/codex-dispatch-unsubmitted.ts';
import { codexNativeHandoff } from '../dispatch/codex-dispatch-handoff.ts';
import { type DispatchState, type DispatchRecord } from '../dispatch/codex-dispatch-state.ts';
import type { FeedbackEvent } from './codex-feedback-state.ts';
import authorizeCodexFeedback from './codex-feedback-authority.ts';
import connectCodexFeedback from './codex-feedback-client.ts';
import { applyFeedbackScans, scanCodexFeedback } from './codex-feedback-scan.ts';
import codexHostAccess from '../../codex-host-access.ts';
import { selectCodexTaskContext } from '../context/codex-task-context.ts';
import codexReply from './codex-reply.ts';
import codexSessionSettings from '../../models/codex-session-settings.ts';
import { connectCodexThreads } from '../../codex-thread-client.ts';
import DiscoveryBudget from '../../discovery-budget.ts';
import discoveryCheckpoint from '../../discovery-checkpoint.ts';
import {
  dispatchFailurePhase,
  dispatchRetryDue,
  scheduleDispatchRetry,
} from '../dispatch/dispatch-retry.ts';
import feedbackContextMaterial from './feedback-context-material.ts';
import { feedbackConversationMode } from './feedback-conversation-mode.ts';
import { feedbackInputContext } from './feedback-input.ts';
import feedbackPresentation from './feedback-presentation.ts';
import { feedbackTarget } from './reply-target.ts';
import { observeFeedbackPolicy } from './feedback-source.ts';
import { retainedIssueProgression } from '../issue-progression.ts';
import { WorkflowPolicyHeld } from '../live-workflow-policy.ts';
import { taskAdmission } from '../task-admission.ts';
import taskPullRequest from '../delivery/task-pull-request.ts';
import reviewPolicy from '../review/review-policy.ts';
import type { FeedbackProvider } from './feedback-provider.ts';
import retainedIntakePolicy from '../retained-intake-policy.ts';
import deliverTaskInput, { type TaskInputReceipt } from '../context/task-input-delivery.ts';
import workflowFailure from '../workflow-failure.ts';
import { requireWorkflowSchedule } from '../workflow-schedule.ts';
const requestSchema = Type.Object(
  {
    action: Type.Union([Type.Literal('next'), Type.Literal('context'), Type.Literal('reconcile')]),
    id: Type.Optional(Type.String()),
    material: Type.Optional(implementationMaterialSchema),
    eventId: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);
export interface CodexFeedbackDependencies extends CodexDispatchDependencies {
  replyConnection?: typeof connectCodexThreads;
  replyProvider?: (workspace: string, signal: AbortSignal) => Promise<FeedbackProvider>;
  feedbackConnect?: typeof connectCodexFeedback;
  continuationNative?: ReturnType<typeof codexContinuationNative>;
  nativeRequest?: Parameters<typeof unsubmittedNativeRequest>[0];
}
/** the existing intake owns sends; feedback has no independent scheduler or work authority. */
export default function runCodexFeedback(...args: Parameters<typeof runCodexFeedbackScoped>) {
  const deps = args[2] ?? {};
  return withDispatchTask('codex', deps.threadId ?? process.env.CODEX_THREAD_ID, () =>
    runCodexFeedbackScoped(...args),
  );
}
async function runCodexFeedbackScoped(
  pluginData: string,
  input: unknown,
  deps: CodexFeedbackDependencies = {},
) {
  if (input && typeof input === 'object' && 'action' in input && input.action === 'reply')
    return codexReply(pluginData, input, deps);
  if (
    !Value.Check(requestSchema, input) ||
    (input.action !== 'next' && (!input.id || !input.eventId)) ||
    (input.material !== undefined && input.action !== 'context')
  )
    throw new Error('feedback-request-invalid');
  const current = await selectCodexTaskContext(pluginData, deps);
  const admittedState = await current.store.read();
  const selected =
    current.policy ??
    reviewPolicy(current.manifest, 'codex') ??
    (admittedState ? retainedIntakePolicy(current.manifest, admittedState, 'codex') : undefined);
  const policy = selected?.policy;
  const store = current.journal;
  if (!policy || !selected) return { status: 'disabled' };
  current.policy = selected;
  const caller = deps.threadId ?? process.env.CODEX_THREAD_ID;
  if (!caller) throw new Error('feedback-caller-required');
  const activationFor =
    deps.activation ??
    ((data: string, dependencies: Parameters<typeof inspectCodexDispatchActivation>[1]) =>
      inspectCodexFeedbackActivation(data, dependencies ?? {}, caller));
  const nativeContext =
    input.action !== 'next' &&
    (await store.read()).records.some(
      (record) =>
        record.id === input.id &&
        record.threadId === caller &&
        record.feedback?.events.some((event) => event.id === input.eventId),
    );
  const activation = nativeContext
    ? undefined
    : await activationFor(pluginData, current.automationBinding, false, true, 'feedback');
  const schedule = activation?.schedule;
  const workflow =
    schedule?.current.workflow ??
    ((await store.read()).records.some(
      (record) => record.threadId === caller && record.reviewAdmission,
    )
      ? 'review-request'
      : 'issue-assignment');
  if (
    !nativeContext &&
    ['next', 'reconcile'].includes(input.action) &&
    caller !== activation!.sourceThreadId
  )
    throw new Error('feedback-schedule-caller-required');
  const nativeConnection = deps.native
    ? undefined
    : await connectCodexThreads(current.workspace, current.codexHome);
  const native = deps.native ?? codexDispatchNative(nativeConnection!.request);
  const receiptFor: ReturnType<typeof codexContinuationNative> =
    deps.continuationNative ??
    (async (...args) => {
      const host =
        nativeConnection ?? (await connectCodexThreads(current.workspace, current.codexHome));
      try {
        return await codexContinuationNative(host.request)(...args);
      } finally {
        if (!nativeConnection) await host.close();
      }
    });
  try {
    const occurrence =
      !nativeContext && ['next', 'reconcile'].includes(input.action)
        ? await native.occurrence(caller)
        : undefined;
    if (occurrence && schedule && occurrence.automationId !== schedule.current.automationId)
      throw new Error('feedback-occurrence-mismatch');
    const snapshot = input.action === 'next' ? await store.read() : undefined;
    const ownsFeedback = (record: DispatchRecord) =>
      Boolean(record.reviewAdmission) === (workflow === 'review-request');
    const budget = new DiscoveryBudget();
    const scanTime = (deps.now ?? Date.now)();
    let discoveryFailure: ReturnType<typeof workflowFailure> | undefined;
    const scans =
      snapshot &&
      occurrence &&
      snapshot.records.some((record) => ownsFeedback(record) && record.threadId)
        ? await (async () =>
            scanCodexFeedback({
              state: snapshot,
              budget,
              checkpoint: (scan) => discoveryCheckpoint(store, scan),
              current,
              occurrence: occurrence.id,
              workflow,
              now: scanTime,
              provider: await (deps.feedbackConnect ?? connectCodexFeedback)(
                current.workspace,
                budget.signal,
              ),
            }))().catch((error: unknown) => {
            discoveryFailure = workflowFailure(error, 'feedback-discovery-unavailable');
            return [];
          })
        : [];
    if (scans.length) {
      const fresh = await activationFor(
        pluginData,
        current.automationBinding,
        false,
        true,
        'feedback',
      );
      if (fresh.sourceThreadId !== activation!.sourceThreadId)
        throw new Error('feedback-schedule-owner-changed');
    }
    if (input.action === 'next')
      await store.exclusive(async (state, save) => {
        if (applyFeedbackScans(state.records, scans)) await save();
        let policyObserved = false;
        for (const record of state.records) {
          if (!ownsFeedback(record) || record.supersededBy || record.reset || !record.feedback)
            continue;
          const enabled = record.feedback.admission?.enabled;
          const observedAt = record.feedback.admission?.observedAt;
          observeFeedbackPolicy(
            record.feedback,
            current.manifest.github?.notifications,
            scanTime,
            workflow,
          );
          policyObserved ||=
            enabled !== record.feedback.admission?.enabled ||
            observedAt !== record.feedback.admission?.observedAt;
        }
        if (policyObserved) await save();
        if (snapshot && occurrence && workflow === 'issue-assignment') {
          const cycleAt = state.discoveryCycleAt ?? scanTime;
          const owners = state.records.filter(
            (r) => ownsFeedback(r) && !r.supersededBy && !r.retirement && !r.reset && r.threadId,
          );
          if (
            owners.some(
              (r) =>
                (r.feedback?.scannedTime ?? 0) < cycleAt ||
                r.feedback?.discoveryPending ||
                Object.keys(r.feedback?.discovery ?? {}).length,
            )
          )
            state.discoveryCycleAt = cycleAt;
          else delete state.discoveryCycleAt;
          await save();
        }
      }, false);
    let selectedOwner: string | undefined;
    let selectedEvent: string | undefined;
    const ownerSnapshot = (state: DispatchState) => {
      const owner = state.records.find((record) => record.id === selectedOwner);
      if (!owner) return;
      const event = owner.feedback?.events.find((event) => event.id === selectedEvent);
      const activity = owner.capacityObservation;
      return [
        owner.intakeId,
        owner.manualIssue,
        owner.reviewAdmission,
        taskPullRequest(owner),
        owner.sourceThreadId,
        owner.threadId,
        owner.createdAt,
        owner.request,
        owner.worktree,
        owner.reset,
        owner.supersededBy,
        owner.cleanupPending,
        owner.retirement,
        owner.nativeInactive,
        activity && [activity.threadId, activity.turnId, activity.code],
        event && { ...event, intakeReportedAt: undefined },
      ];
    };
    const peerChecks: Array<(records: DispatchRecord[]) => boolean> = [];
    const processFeedback = async (
      state: DispatchState,
      save: () => Promise<void>,
      signal: AbortSignal,
    ) => {
      const intake = await current.store.read();
      if (!intake && workflow !== 'review-request') throw new Error('feedback-intake-missing');
      const now = (deps.now ?? Date.now)();
      if (!state.records.some((record) => record.threadId)) return { status: 'idle' };
      let connection: Awaited<ReturnType<typeof connectCodexFeedback>> | undefined;
      const providerFor = async () => {
        if (!connection) {
          connection = await (deps.feedbackConnect ?? connectCodexFeedback)(
            current.workspace,
            signal,
          );
          await current.store.identities.resolve(
            current.manifest.github?.notifications,
            connection.client,
            workflow === 'review-request' ? 'review-feedback' : 'feedback',
          );
        }
        return connection;
      };
      const records = state.records.filter(
        (record) =>
          ownsFeedback(record) &&
          !record.supersededBy &&
          !record.reset &&
          (input.action !== 'next' || !record.retirement) &&
          record.threadId,
      );
      const reconcileInput = async (
        record: DispatchRecord,
        event: FeedbackEvent,
      ): Promise<TaskInputReceipt> => {
        const attempt = event.attempt!;
        if (attempt.request.threadId !== record.threadId)
          throw new Error('feedback-native-binding-mismatch');
        const receipt = await receiptFor(record.sourceThreadId, attempt);
        if (receipt.status === 'uncertain') return { status: 'pending' };
        if (receipt.status === 'verified' && attempt.turnId && attempt.turnId !== receipt.turnId)
          throw new Error('feedback-turn-changed');
        if (receipt.status === 'mismatch') {
          const sender = attempt.sourceThreadId ?? record.sourceThreadId;
          const competing = (records: DispatchRecord[]) =>
            records.some((other) =>
              other.feedback?.events.some(
                ({ id, attempt: candidate }) =>
                  candidate &&
                  (other.id !== record.id || id !== event.id) &&
                  (candidate.sourceThreadId ?? other.sourceThreadId) === sender &&
                  candidate.sourceTurnId === attempt.sourceTurnId &&
                  candidate.request.threadId === attempt.request.threadId,
              ),
            );
          peerChecks.push(competing);
          if (competing(state.records) || (attempt.turnId && attempt.turnId !== receipt.turnId))
            return { status: 'pending' };
          if (input.action === 'next' || input.action === 'reconcile') {
            const { callId, requestDigest, turnId } = receipt;
            event.mismatchAcknowledgment = { callId, requestDigest, turnId };
            event.code = receipt.code;
            await save();
          }
          return { status: 'held', code: receipt.code };
        }
        if (!input.material) {
          if ('turnId' in receipt) attempt.turnId = receipt.turnId;
          if (receipt.status === 'blocked') {
            event.phase = 'blocked';
            event.code = receipt.code;
          } else {
            event.phase = 'delivered';
            record.feedback!.lastServedAt = now;
            delete record.nativeInactive;
            delete event.code;
            delete event.retry;
            delete event.retryAfter;
          }
          await save();
        }
        return receipt.status === 'blocked'
          ? { status: 'held', code: receipt.code }
          : { status: 'delivered' };
      };
      if (
        input.action === 'next' &&
        !records.some((record) =>
          record.feedback?.events.some(
            (event) =>
              !event.mismatchAcknowledgment &&
              ((event.attempt && !['delivered', 'blocked'].includes(event.phase)) ||
                (!event.policyHeld && ['queued', 'prepared', 'running'].includes(event.phase))),
          ),
        )
      )
        return { status: 'idle' };
      const queuedEvent = (record: (typeof records)[number]) =>
        record.feedback?.events
          .filter((event) => event.phase === 'queued' && !event.policyHeld)
          .sort((a, b) => a.createdAt - b.createdAt)[0];
      const readyAt = (record: (typeof records)[number]) =>
        Math.max(queuedEvent(record)?.createdAt ?? Infinity, record.feedback?.lastServedAt ?? 0);
      records.sort((a, b) => readyAt(a) - readyAt(b));
      for (const record of records) {
        if (input.action !== 'next' && record.id !== input.id) continue;
        const feedback = (record.feedback ??= { startedAt: now, baseline: {}, events: [] });
        const events =
          input.action === 'next'
            ? feedback.events
                .filter(
                  (event) =>
                    !event.mismatchAcknowledgment &&
                    ((event.attempt && !['delivered', 'blocked'].includes(event.phase)) ||
                      (event.phase === 'queued' && !event.policyHeld)),
                )
                .sort((a, b) => a.createdAt - b.createdAt)
            : [feedback.events.find((event) => event.id === input.eventId)];
        // An uncertain receipt belongs to that input; it cannot hold a different comment.
        for (const event of events) {
          if (!state.records.includes(record) || record.reset || record.supersededBy) continue;
          selectedOwner = record.id;
          selectedEvent = event?.id;
          peerChecks.length = 0;
          let sourcePresentation: string | undefined;
          try {
            if (event?.mismatchAcknowledgment)
              return { status: 'confirmed-mismatch', id: record.id, eventId: event.id };
            if (event?.phase === 'blocked')
              return { status: 'blocked', id: record.id, eventId: event.id, code: event.code };
            if (event?.attempt && ['next', 'reconcile'].includes(input.action)) {
              const receipt = await reconcileInput(record, event);
              if (event.mismatchAcknowledgment && input.action === 'reconcile')
                return { status: 'confirmed-mismatch', id: record.id, eventId: event.id };
              if (receipt.status !== 'pending') continue;
              // Recover only a completed sender turn with complete native proof that no
              // send was invoked. Missing acknowledgments and actual refusals never replay.
              const sender = event.attempt.sourceThreadId ?? record.sourceThreadId;
              const historyRequest = nativeConnection?.request ?? deps.nativeRequest;
              const unsubmitted =
                input.action === 'next' &&
                historyRequest &&
                (await unsubmittedNativeRequest(
                  historyRequest,
                  sender,
                  {
                    turnId: event.attempt.sourceTurnId,
                    threadId: event.attempt.request.threadId,
                  },
                  sender === caller ? occurrence?.id : undefined,
                  'send_message_to_thread',
                ));
              if (!unsubmitted) {
                event.code = 'feedback-send-unresolved';
                await save();
                if (input.action === 'reconcile')
                  return {
                    status: 'uncertain',
                    code: event.code,
                    id: record.id,
                    eventId: event.id,
                  };
                continue;
              }
              delete event.attempt;
              delete event.code;
              event.phase = 'queued';
              await save();
            }
            if (!event || record.retirement) continue;
            if (event.phase === 'delivered' && ['next', 'reconcile'].includes(input.action)) {
              if (input.action === 'next') continue;
              return { status: event.phase, id: record.id, eventId: event.id, code: event.code };
            }
            if (
              !record.request ||
              (!record.worktree && record.request.target.type !== 'projectless')
            )
              throw new Error('feedback-native-binding-mismatch');
            const provider = await providerFor();
            const admitted = taskAdmission(record, intake?.records ?? []);
            if (!admitted) throw new Error('feedback-admission-missing');
            const owner = admitted.repository.owner.login,
              name = admitted.repository.name;
            if (!nativeContext) {
              if (!schedule) throw new Error('workflow-schedule-reconciliation-required');
              requireWorkflowSchedule(schedule.saved, schedule.current, 'feedback');
            }
            if (input.action === 'next' && event.retry && !dispatchRetryDue(event, now)) continue;
            if (input.action === 'context' && caller !== record.threadId)
              throw new Error('feedback-owner-caller-required');
            const source = JSON.parse(event.source) as GitHubCanonicalFeedback;
            if (!event.attempt && event.itemType === 'pull-request') {
              const competingRole = (records: DispatchRecord[]) =>
                records.some((other) => {
                  if (
                    other.reset ||
                    other.retirement ||
                    other.supersededBy ||
                    !other.threadId ||
                    Boolean(other.reviewAdmission) === Boolean(record.reviewAdmission)
                  )
                    return false;
                  return (
                    other.reviewAdmission?.issue.nodeId === event.nodeId ||
                    taskPullRequest(other)?.pullRequestNodeId === event.nodeId ||
                    taskAdmission(other, intake?.records ?? [])?.issue.nodeId === event.nodeId
                  );
                });
              peerChecks.push(competingRole);
              if (competingRole(state.records)) {
                // A reply to our inline finding belongs to the reviewer. An external formal
                // review belongs to the author. A shared top-level mention selects neither.
                const role = isReviewFeedback(source)
                  ? source.feedback.parent?.author?.nodeId === provider.comments.identity.nodeId
                    ? 'review-request'
                    : source.feedback.receipt.kind === 'review' &&
                        source.author?.nodeId !== provider.comments.identity.nodeId
                      ? 'issue-assignment'
                      : undefined
                  : undefined;
                if (role !== workflow) throw new Error('feedback-source-owner-changed');
              }
            }
            sourcePresentation = feedbackPresentation(event, owner + '/' + name, workflow);
            const selfFeedback = source.author?.nodeId === provider.comments.identity.nodeId;
            const authorize = async () => {
              if (!nativeContext) {
                const fresh = await activationFor(
                  pluginData,
                  current.automationBinding,
                  false,
                  true,
                  'feedback',
                );
                if (fresh.sourceThreadId !== activation!.sourceThreadId)
                  throw new Error('feedback-schedule-owner-changed');
              }
              const live = await selectCodexTaskContext(pluginData, deps);
              await authorizeCodexFeedback({
                conversation: true,
                current: live,
                record,
                event,
                intake: admitted,
                provider,
              });
            };
            await authorize();
            if (!input.material) delete event.policyHeld;
            const found = await native.find({
              sourceThreadId: record.sourceThreadId,
              prompt: record.request!.prompt,
              createdAfter: record.createdAt,
              threadId: record.threadId,
            });
            if (
              !found?.turnId ||
              found.id !== record.threadId ||
              (record.worktree && resolve(found.cwd) !== resolve(record.worktree))
            )
              throw new Error('feedback-native-binding-mismatch');
            if (!input.material) {
              record.effective = codexSessionSettings(record, found);
              await save();
            }
            if (event.attempt) {
              const receipt = await reconcileInput(record, event);
              if (receipt.status === 'held') throw new Error(receipt.code);
              if (receipt.status === 'pending') {
                return { status: 'uncertain', id: record.id, eventId: event.id };
              }
            } else {
              if (input.action !== 'next') throw new Error('feedback-send-unverified');
              if (!['idle', 'notLoaded'].includes(found.status) || found.turnEnded !== true)
                continue;
              const id = automationHash([event.id, occurrence!.id, found.turnId]);
              const attempt: NonNullable<FeedbackEvent['attempt']> = {
                id,
                sourceThreadId: activation!.sourceThreadId,
                sourceTurnId: occurrence!.id,
                beforeTurnId: found.turnId,
                request: {
                  threadId: record.threadId!,
                  prompt: sourcePresentation,
                },
              };
              await deliverTaskInput({
                attempt: event.attempt,
                prepare: async () => attempt,
                retain(prepared) {
                  event.attempt = prepared;
                  delete record.nativeInactive;
                  event.phase = 'prepared';
                },
                reconcile: () => reconcileInput(record, event),
                assertCurrent: authorize,
                save,
              });
              // Authorization may await provider I/O after the attempt was saved. Recheck custody before handing it off.
              await save();
              return {
                status: 'feedback-prepared',
                source: feedbackTarget(owner + '/' + name, event),
                id: record.id,
                eventId: event.id,
                request: attempt.request,
                nativeHandoff: codexNativeHandoff('send_message_to_thread', attempt.request),
              };
            }
            {
              const response = {
                ...feedbackInputContext({
                  runtime: 'codex',
                  event,
                  repository: owner + '/' + name,
                  mode: feedbackConversationMode(
                    record,
                    (await selectCodexTaskContext(pluginData, deps)).manifest.github!
                      .notifications!,
                  ),
                  issueStage: record.reviewAdmission
                    ? 'review'
                    : (retainedIssueProgression(record)?.stage ?? 'planning'),
                  self: selfFeedback,
                }),
                id: record.id,
                eventId: event.id,
                presentation: sourcePresentation,
                continuationRequest: { action: 'context' as const, id: record.id },
                ...(record.worktree ? { project: { path: record.worktree } } : {}),
              };
              await save();
              return response;
            }
          } catch (error) {
            // A failed context read cannot undo confirmed native delivery.
            const failedEvent = event?.phase === 'delivered' ? { ...event } : event;
            if (error instanceof WorkflowPolicyHeld && failedEvent) {
              failedEvent.policyHeld = error.reason;
              if (failedEvent === event) await save();
              if (input.action === 'next') continue;
              return {
                status: 'policy-held',
                id: record.id,
                eventId: failedEvent.id,
                reason: error.reason,
              };
            }
            if (
              codexHostAccess(error) ||
              (error instanceof Error &&
                [stateSnapshotConflictCode, 'notification-reset-stale-operation'].includes(
                  error.message,
                ))
            )
              throw error;
            const failure = workflowFailure(error, 'feedback-operation-failed');
            const { code } = failure;
            if (!failedEvent) feedback.code = code;
            if (failedEvent) {
              failedEvent.code = code;
              scheduleDispatchRetry(failedEvent, code, error, now);
            }
            if (
              failedEvent &&
              !failedEvent.retry &&
              /^(?:feedback-(?:source-changed|source-identity-changed|source-author-changed|source-no-longer-eligible|source-owner-changed|authority-changed|turn-changed|native-binding-mismatch|self-publication-denied)|github-notification-publication-(?:text|secret|commenter|output|reconciliation)|continuation-native|dispatch-.*(?:revoked|diverged))/.test(
                code,
              )
            ) {
              failedEvent.phase = 'blocked';
              failedEvent.code = code;
            }
            if (failedEvent && dispatchFailurePhase(failedEvent, code, error) === 'blocked')
              failedEvent.phase = 'blocked';
            if (failedEvent === event) await save();
            if (input.action !== 'next')
              return {
                status:
                  failedEvent?.phase === 'blocked'
                    ? 'blocked'
                    : dispatchFailurePhase(failedEvent ?? {}, code, error),
                id: record.id,
                eventId: input.eventId,
                ...failure,
              };
          }
        }
      }
      return { status: 'idle' };
    };
    const response = await store.transaction(processFeedback, {
      reconcile(before, _proposed, current) {
        if (
          !isDeepStrictEqual(ownerSnapshot(before), ownerSnapshot(current)) ||
          peerChecks.some((check) => check(before.records) !== check(current.records))
        )
          throw new Error(stateSnapshotConflictCode);
      },
    });
    if (input.action === 'context' && response.status === 'verified')
      return feedbackContextMaterial(
        response,
        { action: input.action, id: input.id, eventId: input.eventId },
        input.material,
      );
    return discoveryFailure ? { ...response, discoveryFailure } : response;
  } catch (error) {
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'private-state-file-lock-busy'
    )
      return {
        status: 'busy',
        instruction:
          'Retry this exact request after two seconds, at most three times. Do not repeat a native send.',
      };
    throw error;
  } finally {
    await nativeConnection?.close();
  }
}
