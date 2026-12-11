import workflowNotice from '../../../agent/workflow-notice.ts';
import type { ProviderDiagnostic } from '../../../utils/provider-diagnostic.ts';
import { githubNotificationQuote as quote } from './card.ts';

/** Both coordinators supply their own observed facts and native chat links. */
export function assignmentReport(input: {
  blocker?: { code: string; providerDiagnostic?: ProviderDiagnostic };
  problems: boolean;
  started: number;
  delivered: number;
  recovered?: string;
  retiring: boolean;
  pending?: number;
  ownedElsewhere?: number;
  active: number;
  retirementPending: number;
  awaitingReassignment: number;
  slots: number;
  capacity: { occupied: number; available: number };
  queuedFeedback?: { items: number; owners: number };
  lines: string[];
}) {
  const lines = [...input.lines];
  const active = `**Active:** ${input.active} issues`;
  lines.push(
    input.blocker || input.pending === undefined
      ? active
      : `${active} · **Pending locally:** ${input.pending} · **Owned elsewhere:** ${input.ownedElsewhere ?? 0}`,
  );
  if (input.queuedFeedback) {
    const { items, owners } = input.queuedFeedback;
    lines.push(
      `**Queued feedback:** ${items} item${items === 1 ? '' : 's'} across ${owners} issue${owners === 1 ? '' : 's'}`,
    );
  }
  lines.push(
    `**Retirement pending:** ${input.retirementPending}`,
    `**Awaiting reassignment:** ${input.awaitingReassignment}`,
    `**Slots:** ${input.capacity.occupied}/${input.slots} occupied · ${input.capacity.available} available`,
  );
  if (input.blocker) {
    const notice = workflowNotice({
      event: 'failure',
      changed: true,
      scan: 'Issue assignments',
      ...input.blocker,
    });
    lines.push('The check is incomplete; pending assignments are unknown.');
    return notice.message + '\n>\n' + quote(lines.join('\n'));
  }
  if (input.pending && !input.problems)
    lines.push(
      input.capacity.available
        ? 'The coordinator will continue pending assignments on the next check.'
        : 'Pending issues will start when a slot becomes available.',
    );
  const title = input.problems
    ? '⚠️ Issue assignments checked — some items need attention'
    : input.started
      ? `📥 Issue assignments checked — ${input.started} issue${input.started === 1 ? '' : 's'} started`
      : input.delivered
        ? `📥 Issue assignments checked — ${input.delivered} feedback item${input.delivered === 1 ? '' : 's'} delivered to chats`
        : input.recovered
          ? '📥 ' + input.recovered
          : input.retiring
            ? '📥 Issue assignments checked — retirement in progress'
            : input.pending
              ? `📥 Issue assignments checked — ${input.pending} issue${input.pending === 1 ? '' : 's'} pending locally`
              : '📥 Issue assignments checked';
  return quote(['## ' + title.toUpperCase(), '', ...lines].join('\n'));
}
