import { isIssueTask, missingIssueRecoveryTargets } from '../task-admission.ts';
import dispatchCreationStatus from './dispatch-creation-status.ts';
import {
  githubNotificationQuote,
  githubNotificationMarkdownCode as inlineCode,
  githubNotificationMarkdownText as text,
} from '../../../channels/github/presentation/card.ts';
import intakeAutomationNotice from '../../../channels/github/presentation/intake-automation-notice.ts';
import providerErrorMessage from '../../../utils/provider-error-message.ts';
import { awaitingReassignment } from '../retirement/assignment-retirement.ts';
import { automationHash } from '../../automation-hash.ts';
import { assignmentClaimKey } from './assignment-claim.ts';
import assignmentClaimSource from './assignment-claim-source.ts';
import type { AssignmentClaimState } from './assignment-claim-store.ts';
import codexCapacity from './codex-capacity.ts';
import { denialRecovery } from './codex-dispatch-denial.ts';
import type { DispatchState } from './codex-dispatch-state.ts';
import codexFeedbackProblem from '../feedback/codex-feedback-problem.ts';
import codexHeartbeat, { codexHeartbeatEnvelope } from '../../codex-heartbeat.ts';
import codexIssueNotice from '../../codex-issue-notice.ts';
import discoveryNotice from '../../discovery-notice.ts';
import pendingDispatchAssignments from './dispatch-pending.ts';
import { dispatchStorageNotice } from './dispatch-storage.ts';
import { dispatchAdmission, type ManagedIssueState as IntakeState } from '../managed-issue.ts';
import retirementNotice, { retainedCheckoutSummary } from '../retirement/retirement-notice.ts';
import workflowStatus from '../workflow-status.ts';
/** summarize intake facts only; assessment results never become intake announcements. */
export default function prepareDispatchReport(input: {
  state: DispatchState;
  intake: IntakeState;
  claims?: AssignmentClaimState;
  slots: number;
  debug?: boolean;
  automationId: string;
  currentTimeIso: string;
}) {
  const { state, intake } = input;
  const storage = dispatchStorageNotice(state);
  const discovery = discoveryNotice(state.discoveryProgress);
  const issues = state.records.filter(isIssueTask);
  const active = issues.filter((record) => !record.retirement && !record.reset);
  const retiring = issues.filter((record) => record.retirement && !awaitingReassignment(record));
  const retained = issues.filter(awaitingReassignment);
  const retainedCheckouts = retiring
    .filter(
      (record) =>
        record.worktree &&
        record.retirement?.retiredAt !== undefined &&
        record.retirement.code &&
        record.retirement.worktreeRemovedAt === undefined &&
        record.retirement.cleanupReportedAt === undefined &&
        !['retirement-native-inventory-required', 'retirement-native-archive-pending'].includes(
          record.retirement.code,
        ),
    )
    .slice(0, 12);
  const retirementProblems = issues.filter(
    (record) =>
      !awaitingReassignment(record) &&
      record.retirement?.retiredAt === undefined &&
      record.retirement?.code &&
      (record.retirement.eligibleAt ?? 0) <= Date.parse(input.currentTimeIso) &&
      ![
        'retirement-awaiting-reactivation',
        'retirement-native-inventory-required',
        'retirement-native-archive-pending',
      ].includes(record.retirement.code),
  );
  const managing = active.filter((record) => record.effective && record.threadId);
  const occupied = codexCapacity(state, input.slots, state.issuePickup).occupied;
  const waiting = pendingDispatchAssignments(state, intake).filter(
    ({ record, intake: item }) => !record?.creationFailure?.terminal || record.intakeId !== item.id,
  );
  const ownedElsewhere = waiting.filter(({ intake: item, record }) => {
    if (!input.claims || record?.blocker) return false;
    const claim = input.claims.claims[assignmentClaimKey(assignmentClaimSource(item))];
    return (
      claim?.instanceId === input.claims.instanceId &&
      claim.winnerId &&
      (!claim.attempted || claim.cleaned || claim.cleanupPending)
    );
  }).length;
  const pending = waiting.length - ownedElsewhere;
  const feedbackOwners = active.filter((record) => !record.supersededBy);
  const feedback = feedbackOwners.flatMap((record) =>
    (record.feedback?.events ?? []).flatMap((event) =>
      event.mismatchAcknowledgment || event.code === 'feedback-source-inactive'
        ? []
        : [{ record, event }],
    ),
  );
  const delivered = feedback.filter(
    ({ record, event }) =>
      record.threadId && event.phase === 'delivered' && event.intakeReportedAt === undefined,
  );
  const queuedFeedback = feedback.filter(({ event }) =>
    ['queued', 'prepared', 'running'].includes(event.phase),
  );
  const feedbackProblems = feedbackOwners.filter(codexFeedbackProblem);
  const started = managing
    .filter((record) => record.dispatchedAt !== undefined && record.intakeReportedAt === undefined)
    .slice(0, 12);
  const problems = active.filter(
    (record) =>
      !record.effective &&
      ['blocked', 'waiting', 'retrying'].includes(dispatchCreationStatus(record)) &&
      Boolean(record.blocker),
  );
  const observations = [
    ...missingIssueRecoveryTargets(active, intake.records).map((item) => ({
      ...item,
      operation: 'recovery of ' + inlineCode(item.id),
    })),
    ...(state.isolatedRecords ?? []).map((record) => ({
      id: record.id,
      code: record.code,
      operation: 'task record',
    })),
    ...(intake.blocker
      ? [
          {
            id: 'scan',
            code: intake.blocker.code,
            operation: 'assignment scan',
            providerDiagnostic: intake.blocker.providerDiagnostic,
          },
        ]
      : []),
    ...(intake.deferred ?? []).map((entry) => {
      const candidate = JSON.parse(entry.candidate) as {
        repositoryPath: string;
        number: number;
      };
      return {
        id: 'deferred-' + entry.key,
        code: entry.code,
        providerDiagnostic: entry.providerDiagnostic,
        operation:
          'assignment scan for ' +
          text(candidate.repositoryPath.replace('/repos/', '') + '#' + candidate.number),
      };
    }),
    ...feedbackProblems.map((record) => ({
      id: record.id,
      code: record.feedback!.code!,
      operation: 'feedback',
    })),
    ...feedback
      .filter(({ event }) => event.code && event.phase !== 'delivered')
      .map(({ record, event }) => ({
        id: record.id + ':' + event.id,
        code: event.code!,
        operation: 'feedback delivery',
      })),
    ...retirementProblems.map((record) => ({
      id: record.id,
      code: record.retirement!.code!,
      operation: 'retirement cleanup',
      diagnostic: record.retirement?.diagnostic,
    })),
    ...problems.map((record) => ({
      id: record.id,
      operation:
        record.denial?.operation === 'create' ? 'native chat creation' : 'assignment preparation',
      denial: record.denial,
      code: record.blocker ?? '',
    })),
  ];
  const notices = observations.map((failure) => ({
    ...failure,
    ...codexIssueNotice({
      event: 'failure',
      code: failure.code,
      providerDiagnostic: 'providerDiagnostic' in failure ? failure.providerDiagnostic : undefined,
      changed: false,
    }),
    ...(failure.code.startsWith('retirement-')
      ? retirementNotice(
          failure.code,
          'diagnostic' in failure && typeof failure.diagnostic === 'string'
            ? failure.diagnostic
            : undefined,
        )
      : {}),
    ...(failure.id.startsWith('deferred-')
      ? {
          severity: 'warning' as const,
          summary: 'This assignment could not be checked. Unrelated intake continues.',
          next: 'A later scan will retry this assignment. Preserve the retained issue and check its diagnostic if the problem persists.',
        }
      : {}),
  }));
  // Pending native cleanup is progress, not an intake failure or later recovery.
  const failures = observations.filter(
    (entry, index) => !entry.code.startsWith('retirement-') || notices[index]!.severity !== 'info',
  );
  const health =
    failures.length || storage.level !== 'normal'
      ? automationHash({
          failures,
          ...(storage.level !== 'normal' ? { storage: storage.key } : {}),
        })
      : '';
  const recovered = !health && Boolean(state.intakeHealth);
  const severity = notices.some((notice) => notice.severity === 'error')
    ? 'error'
    : notices.some((notice) => notice.severity === 'warning')
      ? 'warning'
      : 'info';
  const issueLabel = (intakeId: string | undefined) => {
    const item =
      intake.records.find((entry) => entry.id === intakeId) ??
      (intakeId
        ? issues.find((entry) => entry.manualIssue?.id === intakeId)?.manualIssue
        : undefined);
    return item
      ? text(item.repository.owner.login + '/' + item.repository.name + '#' + item.issue.number)
      : 'Issue';
  };
  const quiet = codexHeartbeat({
    automationId: input.automationId,
    currentTimeIso: input.currentTimeIso,
    intake: { status: 'ready', changed: false },
    dispatch: [{ status: 'idle', changed: false }],
  });
  if (quiet.status !== 'quiet') throw new Error('heartbeat-request-invalid');
  const automationNotice = intakeAutomationNotice(intake.blocker?.code ?? '');
  const title =
    automationNotice && notices.length === 1
      ? `${automationNotice.emoji} ${automationNotice.title}`
      : notices.length && severity !== 'info'
        ? !intake.blocker
          ? '⚠️ Intake checked — some items need attention'
          : severity === 'error'
            ? '❌ Intake could not finish'
            : '⚠️ Intake needs attention'
        : started.length
          ? `📥 Intake complete — ${started.length} issue${started.length === 1 ? '' : 's'} started`
          : delivered.length
            ? `📥 Intake complete — ${delivered.length} feedback item${delivered.length === 1 ? '' : 's'} delivered to chats`
            : recovered
              ? '📥 Intake resumed'
              : notices.length
                ? '📥 Intake checked — retirement in progress'
                : pending
                  ? `📥 Intake checked — ${pending} issue${pending === 1 ? '' : 's'} pending locally`
                  : '📥 Intake checked';
  const lines = ['## ' + title.toUpperCase(), ''];
  if (storage.level !== 'normal' || recovered)
    lines.push(
      storage.message,
      storage.level === 'normal'
        ? 'Journal pressure is clear.'
        : 'Complete pending native cleanup. New admissions pause at 32 MiB; existing tasks can continue within the emergency budget.',
      '',
    );
  if (recovered) lines.push('The earlier intake problem has cleared.', '');
  for (const record of started)
    lines.push(
      `- **Issue:** [${issueLabel(record.intakeId ?? record.manualIssue?.id)}](codex://threads/${encodeURIComponent(record.threadId!)})`,
    );
  if (started.length) lines.push('');
  for (const record of active) {
    const count = delivered.filter((entry) => entry.record === record).length;
    if (count)
      lines.push(
        `- **Feedback delivered to chat:** [${issueLabel(record.intakeId ?? record.manualIssue?.id)}](codex://threads/${encodeURIComponent(record.threadId!)}) · ${count} item${count === 1 ? '' : 's'}`,
      );
  }
  if (delivered.length) lines.push('');
  for (const notice of notices.slice(0, 12)) {
    const record = issues.find((entry) => entry.id === notice.id);
    if (notice.id === 'scan' && intakeAutomationNotice(notice.code)) {
      lines.push(
        `- **What happened:** ${notice.summary}`,
        `- **Next step:** ${notice.next}`,
        `- **Technical detail:** ${inlineCode(notice.code)}`,
      );
      continue;
    }
    lines.push(
      `- **${record ? 'Issue: ' + issueLabel(record.intakeId ?? record.manualIssue?.id) : 'Intake'}:** ${notice.summary}`,
      `  **Operation:** ${notice.operation}`,
      `  **${notice.severity === 'info' ? 'Next step' : 'Action'}:** ${record?.denial ? 'This action remains held; unrelated eligible intake can continue.' : notice.next}`,
      ...(record ? [`  **Status:** ${workflowStatus(record)}`] : []),
      ...(record?.creationFailure?.terminal
        ? [
            `  **Creation attempts:** ${record.creationFailure.count}`,
            `  **Desktop error:** ${text(record.creationFailure.message)}`,
          ]
        : []),
      ...(record?.denial
        ? [
            `  **Denied action:** ${inlineCode(record.denial.operation === 'prepare' ? 'dispatch:prepare' : 'create_thread')}`,
            `  **Reason:** ${text(providerErrorMessage(record.denial.reason) ?? 'Unavailable in native evidence.')}`,
            `  **Recovery:** ${denialRecovery} Retained id: ${inlineCode(notice.id)}; denied call: ${inlineCode(record.denial.callId)}.`,
          ]
        : []),
      `  **Diagnostic:** ${inlineCode(notice.code)}`,
    );
    if (
      notice.code === 'dispatch-project-registration-unavailable' &&
      record?.repositoryPreparation?.checkout
    ) {
      const item = dispatchAdmission(record, intake.records ?? []);
      lines.push(
        `  **Project name:** ${item ? inlineCode(item.repository.name) : 'Repository'}`,
        `  **Folder path:** ${inlineCode(record.repositoryPreparation.checkout)}`,
      );
    }
  }
  for (const record of retainedCheckouts) {
    const code = record.retirement!.code!;
    const notice = retirementNotice(code, record.retirement!.diagnostic);
    lines.push(
      `- **Issue: ${issueLabel(record.intakeId ?? record.manualIssue?.id)}:** ${retainedCheckoutSummary}`,
      `  **Diagnostic:** ${inlineCode(code)}`,
      ...(notice ? [`  **Next step:** ${notice.next}`] : []),
    );
  }
  if (notices.length || retainedCheckouts.length) lines.push('');
  if (!started.length && !delivered.length && !notices.length && !recovered)
    lines.push(
      pending
        ? 'Accepted assignments are waiting to start.'
        : ownedElsewhere
          ? 'No assignments are waiting to start here.'
          : quiet.message,
      '',
    );
  const queuedOwners = new Set(queuedFeedback.map(({ record }) => record.id)).size;
  lines.push(
    `**Active:** ${managing.length} issues · **Pending locally:** ${pending} · **Owned elsewhere:** ${ownedElsewhere}`,
    `**Queued feedback:** ${queuedFeedback.length} item${queuedFeedback.length === 1 ? '' : 's'} across ${queuedOwners} issue${queuedOwners === 1 ? '' : 's'}`,
    `**Retirement pending:** ${retiring.filter((record) => record.retirement?.retiredAt === undefined).length}`,
    `**Awaiting reassignment:** ${retained.length}`,
    `**Slots:** ${occupied}/${input.slots} occupied`,
  );
  if (pending && !notices.length)
    lines.push(
      occupied >= input.slots
        ? 'Pending issues will start when a slot becomes available.'
        : 'Intake will continue pending assignments on the next check.',
    );
  const operational = [githubNotificationQuote(lines.join('\n')), discovery]
    .filter(Boolean)
    .join('\n\n');
  const notify =
    Boolean(discovery) ||
    retainedCheckouts.length > 0 ||
    started.length > 0 ||
    delivered.length > 0 ||
    recovered ||
    (Boolean(health) && health !== state.intakeHealth);
  return {
    response: codexHeartbeatEnvelope(input.automationId, operational, notify),
    health,
    delivered: delivered.map(({ record, event }) => ({ id: record.id, eventId: event.id })),
    started: started.map((record) => record.id),
    cleanupReported: retainedCheckouts.map((record) => record.id),
  };
}
