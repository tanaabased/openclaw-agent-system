import { isIssueTask, missingIssueRecoveryTargets } from './tasks/task-admission.ts';
import { buildControlUiSessionPath } from 'openclaw/plugin-sdk/session-discussion';

import { intakeRemediation, type IntakeState } from '../channels/github/intake/record-store.ts';
import {
  githubNotificationQuote,
  githubNotificationMarkdownCode as inlineCode,
  githubNotificationMarkdownText as text,
} from '../channels/github/presentation/card.ts';
import intakeAutomationNotice from '../channels/github/presentation/intake-automation-notice.ts';
import { awaitingReassignment } from './tasks/retirement/assignment-retirement.ts';
import { automationHash } from './automation-hash.ts';
import pendingAssignments from './tasks/dispatch/dispatch-pending.ts';
import { dispatchStorageNotice } from './tasks/dispatch/dispatch-storage.ts';
import dispatchCapacity from './tasks/dispatch/openclaw-capacity.ts';
import type {
  OpenClawDispatchRecord,
  OpenClawDispatchState,
} from './tasks/dispatch/openclaw-dispatch-state.ts';
import retirementNotice, { retainedCheckoutSummary } from './tasks/retirement/retirement-notice.ts';
import taskPullRequest from './tasks/delivery/task-pull-request.ts';
import workflowRecovery from './tasks/workflow-recovery.ts';
import workflowStatus from './tasks/workflow-status.ts';
export interface IntakeObservation {
  status: 'ready' | 'blocked';
  changed: boolean;
  code?: string;
  diagnostic?: {
    phase: string;
    elapsedMs: number;
    reason: string;
  };
}
/** presentation metadata never selects work, releases capacity, or proves delivery. */
export default function openclawIntakeReport(input: {
  state: OpenClawDispatchState;
  intake?: IntakeState;
  observation: IntakeObservation;
  slots: number;
  debug?: boolean;
}) {
  const { state, intake, observation } = input;
  const storage = dispatchStorageNotice(state);
  const issues = state.records.filter(isIssueTask);
  const active = issues.filter((record) => !record.retirement && !record.reset);
  const retiring = issues.filter(
    (record) => record.retirement && !record.reset && !awaitingReassignment(record),
  );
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
  const retirementPending = retiring.filter(
    (record) => record.retirement?.retiredAt === undefined,
  ).length;
  const retirementNotices = issues
    .filter(
      (record) =>
        !record.reset &&
        record.retirement?.retiredAt === undefined &&
        record.retirement?.code &&
        !awaitingReassignment(record),
    )
    .map((record) => {
      const code = record.retirement!.code!;
      return {
        record,
        code,
        notice:
          retirementNotice(code, record.retirement?.diagnostic) ??
          retirementNotice('retirement-check-unavailable')!,
      };
    });
  const managing = active.filter((record) => record.sessionCreation?.verified && record.threadId);
  const delivered = active.flatMap((record) =>
    record.threadId
      ? (record.feedback?.events ?? [])
          .filter((event) => event.phase === 'delivered' && event.intakeReportedAt === undefined)
          .map((event) => ({ record, event }))
      : [],
  );
  const capacity = dispatchCapacity(state, input.slots, state.issuePickup);
  const started = managing.filter((record) => record.intakeReportedAt === undefined).slice(0, 12);
  const pending =
    intake && observation.status === 'ready' ? pendingAssignments(state, intake).length : undefined;
  const missingTargets = intake ? missingIssueRecoveryTargets(active, intake.records) : [];
  const failures = [
    ...missingTargets,
    ...(state.isolatedRecords ?? []).map(({ id, code }) => ({ id, code })),
    ...(storage.level !== 'normal' ? [{ id: 'storage', code: storage.key }] : []),
    ...retirementNotices
      .filter(({ notice }) => notice.severity !== 'info')
      .map(({ record, code }) => ({ id: record.id, code })),
    ...(observation.status === 'blocked'
      ? [{ id: 'intake', code: observation.code ?? 'intake-check-incomplete' }]
      : []),
    ...(intake?.deferred ?? []).map((entry) => ({ id: 'deferred-' + entry.key, code: entry.code })),
    ...managing
      .filter((record) => record.feedback?.code)
      .map((record) => ({
        id: 'feedback-' + record.id,
        code: record.feedback!.code!,
      })),
    ...active
      .filter(
        (record) =>
          record.blocker &&
          !record.handoff &&
          (!record.sessionCreation?.verified ||
            (record.failureStage === 'assessment-turn' &&
              record.blocker.startsWith('dispatch-turn-'))),
      )
      .map((record) => ({ id: record.id, code: record.blocker! })),
  ].sort((a, b) => (a.id + a.code).localeCompare(b.id + b.code));
  const problems = failures.map(({ id, code }) => id + ':' + code);
  const visibleFailures = failures.filter(
    ({ id, code }) =>
      code !== 'dispatch-recovery-target-missing' ||
      !state.intakeReport?.problems.includes(id + ':' + code),
  );
  const recovered = (state.intakeReport?.problems ?? []).filter((problem) => {
    if (problems.includes(problem)) return false;
    const id = problem.slice(0, problem.indexOf(':'));
    if (id === 'storage') return storage.level === 'normal';
    if (id === 'intake') return observation.status === 'ready';
    if (id.startsWith('deferred-')) return true;
    if (id.startsWith('feedback-'))
      return Boolean(active.find((record) => record.id === id.slice(9) && !record.feedback?.code));
    const retired = issues.find((entry) => entry.id === id && entry.retirement);
    if (retired)
      return (
        !retired.retirement?.code || retirementNotice(retired.retirement.code)?.severity === 'info'
      );
    const record = active.find((entry) => entry.id === id);
    return Boolean(record && !record.blocker);
  });
  const fingerprintFacts = {
    problems,
    managing: managing.length,
    pending: pending ?? null,
    capacity,
  };
  const fingerprint = automationHash(fingerprintFacts);
  const changed =
    retainedCheckouts.length > 0 ||
    started.length > 0 ||
    delivered.length > 0 ||
    (fingerprint !== state.intakeReport?.fingerprint &&
      (Boolean(state.intakeReport) || problems.length > 0 || Boolean(pending)));
  const automationNotice = intakeAutomationNotice(observation.code ?? '');
  const title =
    automationNotice && visibleFailures.length === 1
      ? `${automationNotice.emoji} ${automationNotice.title}`
      : visibleFailures.length
        ? observation.status === 'blocked'
          ? '⚠️ Intake needs attention'
          : '⚠️ Intake checked — some items need attention'
        : started.length
          ? `📥 Intake complete — ${started.length} issue${started.length === 1 ? '' : 's'} started`
          : delivered.length
            ? `📥 Intake complete — ${delivered.length} feedback item${delivered.length === 1 ? '' : 's'} delivered to chats`
            : recovered.length
              ? recovered.some((problem) =>
                  issues.some((record) => problem.startsWith(record.id + ':') && record.retirement),
                )
                ? '📥 Retirement blocker cleared'
                : '📥 Intake resumed'
              : retirementNotices.length
                ? '📥 Intake checked — retirement in progress'
                : '📥 Intake checked';
  const lines = ['## ' + title.toUpperCase(), ''];
  if (storage.level !== 'normal' || recovered.some((entry) => entry.startsWith('storage:')))
    lines.push(
      storage.message,
      storage.level === 'normal'
        ? 'Journal pressure is clear.'
        : 'Complete pending native cleanup. New admissions pause at 32 MiB; existing tasks can continue within the emergency budget.',
      '',
    );
  const label = (record: OpenClawDispatchRecord) => {
    const item = intake?.records.find((entry) => entry.id === record.intakeId);
    return item
      ? `${item.repository.owner.login}/${item.repository.name}#${item.issue.number}`
      : 'Issue';
  };
  const chatLink = (record: OpenClawDispatchRecord) => {
    const title = text(label(record));
    const path = buildControlUiSessionPath({
      namespace: 'chat',
      sessionKey: record.threadId!,
      exactKey: true,
    });
    return path ? `[${title}](${path})` : title;
  };
  for (const record of started) lines.push(`- **Issue:** ${chatLink(record)}`);
  if (started.length) lines.push('');
  for (const record of active) {
    const count = delivered.filter((entry) => entry.record === record).length;
    if (count)
      lines.push(
        `- **Feedback delivered to chat:** ${chatLink(record)} · ${count} item${count === 1 ? '' : 's'}`,
      );
  }
  if (delivered.length) lines.push('');
  for (const failure of visibleFailures.slice(0, 12)) {
    if (failure.id === 'storage') continue;
    if (failure.code === 'dispatch-recovery-target-missing') {
      const warning = workflowRecovery(failure.code)!;
      lines.push(
        `- **Recovery item:** ${inlineCode(failure.id)}`,
        `  **What happened:** ${warning.summary}`,
        `  **Action:** ${warning.next}`,
      );
      continue;
    }
    const notice = intakeAutomationNotice(failure.code);
    if (failure.id === 'intake' && notice) {
      lines.push(
        `- **What happened:** ${notice.summary}`,
        `- **Next step:** ${notice.next}`,
        `- **Technical detail:** ${inlineCode(failure.code)}`,
      );
      continue;
    }
    const retiring = retirementNotices.find(({ record }) => record.id === failure.id);
    if (retiring) {
      lines.push(
        `- **Issue:** ${text(label(retiring.record))}`,
        `  **Operation:** retirement cleanup`,
        `  **What happened:** ${retiring.notice.summary}`,
        `  **Action:** ${retiring.notice.next}`,
        `  **Diagnostic:** ${inlineCode(failure.code)}`,
      );
      continue;
    }
    const provider =
      failure.id === 'intake'
        ? intake?.blocker?.providerDiagnostic
        : intake?.deferred?.find((entry) => 'deferred-' + entry.key === failure.id)
            ?.providerDiagnostic;
    if (provider)
      lines.push(
        `- **Provider:** ${text(provider.provider)} · ${inlineCode(provider.operation)}${provider.httpStatus ? ' · HTTP ' + provider.httpStatus : ''}`,
        `  **Detail:** ${text(provider.providerMessage ?? provider.explanation)}`,
      );
    const deferred = intake?.deferred?.find((entry) => 'deferred-' + entry.key === failure.id);
    if (deferred) {
      const candidate = JSON.parse(deferred.candidate) as {
        repositoryPath: string;
        number: number;
      };
      lines.push(
        `- **Issue:** ${text(candidate.repositoryPath.replace('/repos/', '') + '#' + candidate.number)}`,
        `  **Diagnostic:** ${inlineCode(deferred.code)}`,
        '  **Action:** This assignment will be checked again on a later scan. Unrelated intake continues.',
      );
      continue;
    }
    const automation = failure.code.startsWith('automation-');
    if (failure.id.startsWith('feedback-')) {
      const record = managing.find((record) => record.id === failure.id.slice(9))!;
      const item = intake?.records.find((entry) => entry.id === record.intakeId);
      const pr = taskPullRequest(record);
      const stalls = Object.entries(record.feedback?.discoveryStalls ?? {}).filter(
        ([, stall]) => stall.attempts >= 3,
      );
      lines.push(`- **Issue:** ${text(label(record))}`);
      for (const [nodeId, stall] of stalls) {
        const number = nodeId === pr?.pullRequestNodeId ? pr.pullRequestNumber : item?.issue.number;
        const kind = nodeId === pr?.pullRequestNodeId ? 'pull' : 'issues';
        const url =
          item && number
            ? `https://github.com/${item.repository.owner.login}/${item.repository.name}/${kind}/${number}`
            : undefined;
        lines.push(
          `  **Source:** ${url ? `[${kind === 'pull' ? 'PR' : 'Issue'} #${number}](${url})` : text(label(record))}`,
          `  **Operation:** ${inlineCode(stall.operation)}`,
        );
      }
      lines.push(
        `  **Diagnostic:** ${inlineCode(failure.code)}`,
        '  **Action:** Later bounded checks retry automatically. If this persists, inspect the named operation and provider access or latency. Preserve the saved checkpoint; do not reset or replay.',
      );
      continue;
    }
    const record = active.find((record) => record.id === failure.id);
    const retry = record?.retry ? record.retryAfter : undefined;
    lines.push(
      ...(record
        ? [
            `- **Issue:** ${text(label(record))}`,
            `  **Operation:** ${text(record.failureStage ?? 'assignment preparation')}`,
            `  **Status:** ${workflowStatus(record)}`,
          ]
        : ['- **Operation:** assignment scan']),
      `- **Diagnostic:** ${inlineCode(failure.code)}`,
      '  **Action:** ' +
        (retry
          ? 'Automatic recovery will retry at or after ' +
            new Date(retry).toISOString() +
            '. Preserve the retained request; no new stage approval is needed.'
          : automation
            ? /sync|required|disabled|ownership/.test(failure.code)
              ? 'Run Agent System Install to reconcile the owned intake automation. Nothing was repaired automatically.'
              : 'Inspect the intake automation execution and delivery health with supported Agent System Doctor. Preserve its receipts; retry observation when service access is available.'
            : (workflowRecovery(failure.code)?.next ?? intakeRemediation(failure.code))),
    );
  }
  for (const { record, notice } of retirementNotices
    .filter(({ notice }) => notice.severity === 'info')
    .slice(0, 12))
    lines.push(
      `- **Issue:** ${text(label(record))}`,
      `  **What happened:** ${notice.summary}`,
      `  **Next step:** ${notice.next}`,
    );
  for (const record of retainedCheckouts) {
    const code = record.retirement!.code!;
    const notice = retirementNotice(code, record.retirement!.diagnostic);
    lines.push(
      `- **Issue: ${text(label(record))}:** ${retainedCheckoutSummary}`,
      `  **Diagnostic:** ${inlineCode(code)}`,
      ...(notice ? [`  **Next step:** ${notice.next}`] : []),
    );
  }
  if (visibleFailures.length) lines.push('');
  if (recovered.length)
    lines.push(
      'The earlier intake condition has cleared: ' +
        recovered.map((p) => '`' + text(p.slice(p.indexOf(':') + 1)) + '`').join(', ') +
        '.',
      '',
    );
  lines.push(
    `**Active:** ${managing.length} issues${pending === undefined ? '' : ` · **Pending:** ${pending}`}`,
    `**Retirement pending:** ${retirementPending}`,
    `**Awaiting reassignment:** ${retained.length}`,
    `**Slots:** ${capacity.occupied}/${input.slots} occupied · ${capacity.available} available`,
  );
  if (pending && !capacity.available)
    lines.push('Pending issues will start when a slot becomes available.');
  if (observation.status === 'blocked')
    lines.push('The check is incomplete; pending assignments are unknown.');
  return {
    changed,
    fingerprint,
    problems,
    delivered: delivered.map(({ record, event }) => ({ id: record.id, eventId: event.id })),
    started: started.map((record) => record.id),
    cleanupReported: retainedCheckouts.map((record) => record.id),
    response: githubNotificationQuote(lines.join('\n')),
  };
}
