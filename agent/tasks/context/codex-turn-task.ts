import { withDispatchTask } from '../dispatch/dispatch-task-scope.ts';
import reviewContext from '../review/review-context.ts';
import { omit } from 'lodash-es';
import resolveGitProtocol from '../../../tools/git/protocol.ts';
import {
  codexSkillResolver,
  type default as codexAssessmentSkill,
} from '../assessment/codex-assessment-skill.ts';
import codexContinuationNative from '../implementation/codex-continuation-native.ts';
import {
  codexDispatchNative,
  type DispatchNativeThread,
} from '../dispatch/codex-dispatch-native.ts';
import { type DispatchRecord } from '../dispatch/codex-dispatch-state.ts';
import connectCodexFeedback from '../feedback/codex-feedback-client.ts';
import { selectCodexTaskContext } from './codex-task-context.ts';
import { connectCodexThreads } from '../../codex-thread-client.ts';
import { feedbackConversationMode } from '../feedback/feedback-conversation-mode.ts';
import { feedbackInputContext } from '../feedback/feedback-input.ts';
import authorizeFeedback from '../feedback/feedback-source-context.ts';
import { retainedIssueProgression } from '../issue-progression.ts';
import { managedTargetUrl } from '../managed-issue.ts';
import { taskAdmission } from '../task-admission.ts';
import taskPullRequest from '../delivery/task-pull-request.ts';
import taskTurnContext from './task-turn-context.ts';
import workflowFailure from '../workflow-failure.ts';
type Turn = {
  threadId: string;
  turnId?: string;
};
type Lookup = {
  find: ReturnType<typeof codexDispatchNative>['find'];
  receipt: ReturnType<typeof codexContinuationNative>;
};
export function codexTaskOwnerCandidates(records: readonly DispatchRecord[], threadId: string) {
  const active = records.filter((record) => !record.reset && !record.supersededBy);
  const owners = active.filter((record) => record.threadId === threadId);
  if (owners.length > 1) throw new Error('turn-context-owner-ambiguous');
  return owners.length ? owners : active.filter((record) => !record.threadId && record.request);
}
/** verify native creation custody, including a child that starts before coordinator readback. */
export async function selectCodexTaskOwner(
  records: readonly DispatchRecord[],
  threadId: string,
  find: Lookup['find'],
) {
  const candidates = codexTaskOwnerCandidates(records, threadId);
  const matches: {
    record: DispatchRecord;
    native: DispatchNativeThread;
  }[] = [];
  for (const record of candidates) {
    if (!record.request) continue;
    let native;
    try {
      native = await find({
        sourceThreadId: record.sourceThreadId,
        prompt: record.request.prompt,
        createdAfter: record.createdAt,
        threadId: threadId,
      });
    } catch (error) {
      if (error instanceof Error && error.message === 'dispatch-native-readback-diverged') continue;
      throw error;
    }
    if (!native || native.id !== threadId) continue;
    matches.push({ record, native });
  }
  if (matches.length > 1) throw new Error('turn-context-owner-ambiguous');
  if (!matches.length) {
    if (candidates[0]?.threadId) throw new Error('turn-context-owner-unverified');
    return;
  }
  return matches[0];
}
/** resolve hints through native creation and send receipts, never provider text. */
export async function selectCodexTurnTask(
  records: readonly DispatchRecord[],
  turn: Turn,
  lookup: Lookup,
) {
  const owner = await selectCodexTaskOwner(records, turn.threadId, lookup.find);
  if (!owner) return;
  const { record, native } = owner;
  const turnId = turn.turnId ?? native.turnId;
  if (!turnId) throw new Error('turn-context-native-turn-unavailable');
  const feedback = [];
  let unresolvedFeedback = false;
  let currentFeedbackUnresolved = false;
  let feedbackLimitation:
    | {
        code: string;
      }
    | undefined;
  for (const event of record.feedback?.events ?? []) {
    if (event.mismatchAcknowledgment) {
      if (event.mismatchAcknowledgment.turnId === turnId) {
        unresolvedFeedback = currentFeedbackUnresolved = true;
        feedbackLimitation = { code: 'continuation-send-mismatch' };
      }
      continue;
    }
    if (
      !event.attempt ||
      event.attempt.request.threadId !== turn.threadId ||
      (event.attempt.turnId && event.attempt.turnId !== turnId)
    )
      continue;
    try {
      const receipt = await lookup.receipt(
        event.attempt.sourceThreadId ?? record.sourceThreadId,
        event.attempt,
      );
      if (receipt.status === 'verified' && receipt.turnId === turnId) {
        if (event.code === 'feedback-source-inactive') {
          unresolvedFeedback = currentFeedbackUnresolved = true;
          feedbackLimitation = { code: event.code };
        } else feedback.push(event);
      } else if (receipt.status !== 'verified') {
        if ('turnId' in receipt && receipt.turnId && receipt.turnId !== turnId) continue;
        unresolvedFeedback = true;
        currentFeedbackUnresolved ||=
          event.attempt.turnId === turnId || ('turnId' in receipt && receipt.turnId === turnId);
        if ('code' in receipt && receipt.code) feedbackLimitation = { code: receipt.code };
      }
    } catch (error) {
      unresolvedFeedback = true;
      currentFeedbackUnresolved ||= event.attempt.turnId === turnId;
      feedbackLimitation = {
        code: workflowFailure(error, 'feedback-native-input-unavailable').code,
      };
    }
  }
  const source = !currentFeedbackUnresolved && feedback.length === 1 ? feedback[0] : undefined;
  if (source) feedbackLimitation = undefined;
  else if (feedback.length > 1) feedbackLimitation = { code: 'feedback-native-input-ambiguous' };
  const implementation = Boolean(retainedIssueProgression(record));
  return {
    currentTurn: { threadId: turn.threadId, turnId },
    receipt: record.id,
    stage: record.reviewAdmission
      ? 'review'
      : feedback.length || unresolvedFeedback
        ? 'feedback'
        : implementation
          ? 'implementation'
          : 'assessment',
    contextRequest:
      !feedback.length && !unresolvedFeedback
        ? record.reviewAdmission
          ? { action: 'review', operation: 'context' }
          : { action: 'context' }
        : undefined,
    contextRuntime: implementation ? 'continuationRuntime' : 'dispatchRuntime',
    feedbackContextRequest: source && { action: 'context', id: record.id, eventId: source.id },
    ...(feedbackLimitation ? { feedbackLimitation } : {}),
    worktree:
      record.reviewAdmission && !record.project && !record.worktree
        ? undefined
        : (record.worktree ?? native.cwd),
    nativeCwd: native.cwd,
    pullRequest: taskPullRequest(record),
    branch: record.issueBranch?.name,
  };
}
/** read the bound journal and native receipts without discovery, reconciliation, or writes. */
export function readCodexTaskOwner(pluginData: string, turn: Turn) {
  return withDispatchTask('codex', turn.threadId, () => readScopedTaskOwner(pluginData, turn));
}
async function readScopedTaskOwner(pluginData: string, turn: Turn) {
  const current = await selectCodexTaskContext(
    pluginData,
    {},
    { resolvePolicy: false, inspectionOnly: true },
  );
  const journal = current.journal;
  const records = (await journal.read()).records;
  if (
    !records.some(
      (record) => record.threadId === turn.threadId || (!record.threadId && record.request),
    )
  )
    return;
  const connection = await connectCodexThreads(current.workspace, current.codexHome);
  try {
    const selected = await selectCodexTurnTask(records, turn, {
      find: codexDispatchNative(connection.request).find,
      receipt: codexContinuationNative(connection.request),
    });
    const record = selected && records.find((record) => record.id === selected.receipt);
    return (
      selected &&
      record && {
        ...selected,
        record,
        manifest: current.manifest,
        workspace: current.workspace,
        codexHome: current.codexHome,
        admission: taskAdmission(record, (await current.store.read())?.records ?? []),
        git: { protocol: resolveGitProtocol(current.manifest) },
      }
    );
  } finally {
    await connection.close();
  }
}
/** hooks and explicit recovery share one read-only native context owner. */
export default async function readCodexTurnTask(
  pluginData: string,
  turn: Turn,
  deps: {
    owner?: typeof readCodexTaskOwner;
    connect?: typeof connectCodexThreads;
    feedbackConnect?: typeof connectCodexFeedback;
    skill?: typeof codexAssessmentSkill;
  } = {},
) {
  const readOwner = deps.owner ?? readCodexTaskOwner;
  const owner = await readOwner(pluginData, turn);
  if (!owner) return;
  if (owner.record.reviewAdmission) {
    const connection = await (deps.connect ?? connectCodexThreads)(
      owner.workspace,
      owner.codexHome,
    );
    try {
      const selected =
        owner.feedbackContextRequest &&
        owner.record.feedback?.events.find(
          (event) => event.id === owner.feedbackContextRequest!.eventId,
        );
      let feedback;
      let feedbackLimitation = owner.feedbackLimitation;
      if (selected) {
        try {
          const provider = await (deps.feedbackConnect ?? connectCodexFeedback)(
            owner.workspace,
            new AbortController().signal,
          );
          await authorizeFeedback({
            conversation: true,
            record: owner.record,
            event: selected,
            intake: owner.record.reviewAdmission,
            policy: owner.manifest.github!.notifications!,
            provider: {
              identity: provider.comments.identity,
              reviews: provider.comments.reviews,
              getItem: provider.client.getItem.bind(provider.client),
              getIssueComment: provider.comments.getIssueComment.bind(provider.comments),
            },
            assertCurrent: async () => {
              const live = await readOwner(pluginData, turn);
              if (
                live?.receipt !== owner.receipt ||
                live.currentTurn.turnId !== owner.currentTurn.turnId
              )
                throw new Error('turn-context-native-caller-changed');
            },
          });
          feedback = feedbackInputContext({
            event: selected,
            repository:
              owner.record.reviewAdmission.repository.owner.login +
              '/' +
              owner.record.reviewAdmission.repository.name,
            mode: 'work',
            issueStage: 'review',
            runtime: 'codex',
            self: JSON.parse(selected.source).author?.nodeId === provider.comments.identity.nodeId,
          });
        } catch (error) {
          feedbackLimitation = {
            code: workflowFailure(error, 'review-feedback-context-unavailable').code,
          };
        }
      }
      return {
        currentTurn: owner.currentTurn,
        runtime: 'codex',
        ...(await reviewContext({
          record: { ...owner.record, worktree: owner.worktree },
          manifest: owner.manifest,
          workspace: owner.workspace,
          resolveSkill: codexSkillResolver(connection.request, owner.worktree ?? owner.workspace),
        })),
        feedback,
        feedbackLimitation,
      };
    } finally {
      await connection.close();
    }
  }
  if (!owner.admission || 'origin' in owner.admission)
    throw new Error('turn-context-admission-unavailable');
  const { record, admission, manifest, workspace } = owner;
  const facts = omit(owner, [
    'record',
    'admission',
    'manifest',
    'workspace',
    'codexHome',
    'contextRequest',
    'contextRuntime',
    'feedbackContextRequest',
  ]);
  const assertCurrent = async () => {
    const next = await readOwner(pluginData, turn);
    if (next?.receipt !== owner.receipt || next.currentTurn.turnId !== owner.currentTurn.turnId)
      throw new Error('turn-context-native-caller-changed');
  };
  let connection: ReturnType<typeof connectCodexThreads> | undefined;
  const connect = () =>
    (connection ??= (deps.connect ?? connectCodexThreads)(workspace, owner.codexHome));
  try {
    const selected =
      owner.feedbackContextRequest &&
      record.feedback?.events.find((event) => event.id === owner.feedbackContextRequest!.eventId);
    let feedback;
    let feedbackLimitation = owner.feedbackLimitation;
    try {
      if (owner.stage === 'feedback' && !selected)
        feedbackLimitation ??= { code: 'feedback-native-input-unverified' };
      if (selected) {
        const provider = await (deps.feedbackConnect ?? connectCodexFeedback)(
          workspace,
          new AbortController().signal,
        );
        await authorizeFeedback({
          conversation: true,
          record: {},
          event: selected,
          intake: admission,
          policy: manifest.github!.notifications!,
          provider: {
            identity: provider.comments.identity,
            reviews: provider.comments.reviews,
            getItem: provider.client.getItem.bind(provider.client),
            getIssueComment: provider.comments.getIssueComment.bind(provider.comments),
          },
          assertCurrent,
        });
        feedback = feedbackInputContext({
          event: selected,
          repository: `${admission.repository.owner.login}/${admission.repository.name}`,
          mode: feedbackConversationMode(record, manifest.github!.notifications!),
          issueStage: retainedIssueProgression(record)?.stage ?? 'planning',
          self: JSON.parse(selected.source).author?.nodeId === provider.comments.identity.nodeId,
        });
      }
    } catch (error) {
      feedbackLimitation = { code: workflowFailure(error, 'feedback-context-unavailable').code };
    }
    const context = await taskTurnContext({
      runtime: 'codex',
      manifest,
      workspace,
      record: { ...record, worktree: facts.worktree },
      target: managedTargetUrl(admission),
      stage: owner.stage,
      feedback,
      feedbackLimitation,
      resolveSkill: deps.skill
        ? async (id) => deps.skill!((await connect()).request, facts.worktree ?? workspace, id)
        : codexSkillResolver(
            async (method, params) => (await connect()).request(method, params),
            facts.worktree ?? workspace,
          ),
    });
    await assertCurrent();
    return { ...facts, ...context };
  } finally {
    if (connection)
      await connection.then(
        (value) => value.close(),
        () => {},
      );
  }
}
