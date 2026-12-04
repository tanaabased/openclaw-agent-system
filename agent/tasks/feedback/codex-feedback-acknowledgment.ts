import { connectCodexThreads } from '../../codex-thread-client.ts';
import {
  selectCodexTaskContext,
  type CodexTaskContextDependencies,
} from '../context/codex-task-context.ts';
import codexContinuationNative from '../implementation/codex-continuation-native.ts';
import { taskAdmission } from '../task-admission.ts';
import { feedbackTarget, replyLocator } from './reply-target.ts';

/** account for one confirmed altered send without changing its original delivery receipt. */
export default async function acknowledgeCodexFeedback(
  pluginData: string,
  source: string,
  deps: CodexTaskContextDependencies & {
    connect?: typeof connectCodexThreads;
    signal?: AbortSignal;
  } = {},
) {
  if (!replyLocator(source).commentId) throw new Error('feedback-acknowledgment-source-required');
  const current = await selectCodexTaskContext(pluginData, deps, { resolvePolicy: false });
  const intake = await current.store.read();
  return current.journal.exclusive(
    async (state, save, signal) => {
      const selected = state.records.flatMap((record) => {
        const admission = taskAdmission(record, intake?.records ?? []);
        if (!admission || record.reset || record.supersededBy || !record.threadId) return [];
        const repo = admission.repository.owner.login + '/' + admission.repository.name;
        return (record.feedback?.events ?? []).flatMap((event) =>
          event.attempt && feedbackTarget(repo, event).toLowerCase() === source.toLowerCase()
            ? [{ record, event, attempt: event.attempt }]
            : [],
        );
      });
      if (selected.length > 1) throw new Error('feedback-acknowledgment-source-ambiguous');
      const match = selected[0];
      if (!match) throw new Error('feedback-acknowledgment-attempt-not-found');
      const { record, event, attempt } = match;
      if (attempt.request.threadId !== record.threadId)
        throw new Error('feedback-native-binding-mismatch');
      if (event.mismatchAcknowledgment)
        return { status: 'acknowledged-mismatch' as const, source, repeated: true };
      if (event.phase !== 'prepared' && event.phase !== 'running')
        throw new Error('feedback-acknowledgment-attempt-not-pending');
      // An altered call has no exact request match. A sole send to this chat
      // does not identify which retained attempt it belongs to.
      const sender = attempt.sourceThreadId ?? record.sourceThreadId;
      const competing = state.records.some((other) =>
        other.feedback?.events.some(
          ({ attempt: candidate }) =>
            candidate &&
            candidate !== attempt &&
            (candidate.sourceThreadId ?? other.sourceThreadId) === sender &&
            candidate.sourceTurnId === attempt.sourceTurnId &&
            candidate.request.threadId === attempt.request.threadId,
        ),
      );
      if (competing) throw new Error('feedback-acknowledgment-mismatch-unverified');
      const connection = await (deps.connect ?? connectCodexThreads)(
        current.workspace,
        current.codexHome,
        { signal },
      );
      try {
        const receipt = await codexContinuationNative(connection.request)(
          record.sourceThreadId,
          attempt,
        );
        if (receipt.status !== 'mismatch' || (attempt.turnId && attempt.turnId !== receipt.turnId))
          throw new Error('feedback-acknowledgment-mismatch-unverified');
        const { callId, requestDigest, turnId } = receipt;
        event.mismatchAcknowledgment = { callId, requestDigest, turnId };
        await save();
        return { status: 'acknowledged-mismatch' as const, source, repeated: false };
      } finally {
        await connection.close();
      }
    },
    true,
    'dispatch-commit',
    deps.signal,
  );
}
