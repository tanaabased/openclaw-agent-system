import intakeFooter, { counted } from './intake-footer.ts';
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
  if (lines.at(-1)) lines.push('');
  lines.push(
    intakeFooter(
      input.blocker ? { ...input, pending: undefined, ownedElsewhere: undefined } : input,
      'issue',
    ),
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
  const activity = [
    input.started &&
      (input.delivered ? input.started : counted(input.started, 'issue')) + ' started',
    input.delivered && counted(input.delivered, 'feedback item'),
  ]
    .filter(Boolean)
    .join(' · ');
  const title = input.problems
    ? '⚠️ Issue assignments checked — some items need attention'
    : activity
      ? '📥 Issue assignments checked — ' + activity
      : input.recovered
        ? '📥 ' + input.recovered
        : input.retiring
          ? '📥 Issue assignments checked — retirement in progress'
          : input.pending
            ? `📥 Issue assignments checked — ${input.pending} issue${input.pending === 1 ? '' : 's'} pending locally`
            : '📥 Issue assignments checked';
  return quote(['## ' + title.toUpperCase(), '', ...lines].join('\n'));
}
