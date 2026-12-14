import type {
  PickupAllowance,
  PickupScanSummary,
  PickupSelectionGuidance,
} from './issue-pickup.ts';
import type { ProviderDiagnostic } from '../utils/provider-diagnostic.ts';
import { hasIssuePickupFilters } from './issue-pickup-filters.ts';
import { contradictoryLabels, issuePickupLabelPatterns } from './issue-pickup-labels.ts';
import type { PickupCandidateScope } from './issue-pickup-scope.ts';
import card, {
  githubNotificationMarkdownCode as code,
  githubNotificationMarkdownText as text,
} from '../channels/github/presentation/card.ts';
import workflowNotice from './workflow-notice.ts';
import debugCard from '../channels/github/presentation/debug.ts';
import { storageMigrationNotice } from './storage/storage-lifecycle.ts';

/** One outcome per native scan. The chat owns history; reports never govern admission. */
export default function issuePickupReport(input: {
  outcome: {
    status: string;
    repository?: string;
    issue?: number;
    pickupScope?: PickupCandidateScope;
    code?: string;
    summary?: PickupScanSummary;
    allowances?: PickupAllowance[];
    providerDiagnostic?: ProviderDiagnostic;
    selectionGuidance?: PickupSelectionGuidance;
  };
  scan?: boolean;
  debug?: boolean;
  capacity?: { occupied: number; limit: number };
}) {
  const { outcome } = input;
  const blocked = input.scan && outcome.status === 'failed';
  if (blocked || storageMigrationNotice(outcome.code)) {
    const notice = workflowNotice({
      event: 'failure',
      changed: true,
      ...(blocked && { scan: 'Issue pickup' }),
      code: outcome.code,
      providerDiagnostic: outcome.providerDiagnostic,
    });
    return { response: notice.message, notify: notice.notify };
  }
  if (['material', 'discovering', 'selection-required'].includes(outcome.status))
    return { response: '', notify: false };
  const repository = outcome.repository;
  const allowances = outcome.allowances ?? [];
  const summary = outcome.summary;
  const pickupScope = outcome.pickupScope ?? summary?.pickupScope;
  const uncertain = outcome.status === 'attempted';
  const failed = outcome.status === 'failed';
  const warning =
    uncertain ||
    (outcome.status === 'empty' && !summary?.eligible) ||
    Boolean(outcome.code) ||
    allowances.some((entry) => entry.code || entry.providerDiagnostic);
  const selected = outcome.status === 'assigned';
  const exhausted = outcome.status === 'allowance-reached';
  const titles: Record<string, string> = {
    assigned: 'Issue pickup assigned an issue',
    'allowance-reached': 'Issue pickup finished for this window',
    'scan-complete': 'Issue pickup already assigned an issue in this scan',
    empty: summary?.eligible
      ? 'Issue pickup selected no issue'
      : allowances.some((entry) => entry.code)
        ? 'Issue pickup could not fully check eligible work'
        : 'Issue pickup found no eligible issues',
    'at-capacity': 'Issue pickup is at capacity',
    paused: 'Issue pickup is paused',
    idle: 'Issue pickup is outside its window',
    cancelled: 'Issue pickup scan cancelled',
    expired: 'Issue pickup window closed',
    attempted: 'Issue pickup assignment needs confirmation',
    failed: 'Issue pickup could not finish',
    pending: 'Issue pickup could not assign an issue',
  };
  const issueLink = (repo: string, number: number) =>
    `[${text(repo)}#${number}](https://github.com/${repo}/issues/${number})`;
  const skipReasons: Record<string, string> = {
    'issue-pickup-repository-archived': 'Skipped: repository is archived.',
    'issue-pickup-repository-disabled': 'Skipped: repository is disabled.',
    'issue-pickup-repository-excluded': 'Skipped: repository is outside pickup scope.',
    'claim-route-denied': 'Skipped: repository routing excludes this selection.',
    'claim-route-instance-ineligible': 'Skipped: repository routing selects another installation.',
  };
  const message = card({
    emoji: failed ? '❌' : warning ? '⚠️' : '📥',
    title: titles[outcome.status] ?? 'Issue pickup checked',
    facts: [
      ...allowances.map((entry) => ({
        label: 'Window allowance',
        value: [
          `[${text(entry.repository)}](https://github.com/${entry.repository.endsWith('/*') ? entry.repository.slice(0, -2) : entry.repository + (typeof entry.milestone === 'number' ? `/milestone/${entry.milestone}` : '/issues')})`,
          Array.isArray(entry.milestone) ? `milestones ${entry.milestone.join(', ')}` : '',
          typeof entry.milestone === 'string' ? `milestone ${text(entry.milestone)}` : '',
          entry.scope === 'repo'
            ? 'per repository'
            : entry.selection?.endsWith('/*')
              ? `selection ${text(entry.selection)} total`
              : '',
          entry.used === undefined
            ? `limit ${entry.limit}`
            : `${entry.used} of ${entry.limit} assigned`,
          entry.eligible === undefined
            ? 'eligible count unavailable'
            : `${entry.eligible} eligible`,
          entry.code ? [skipReasons[entry.code], code(entry.code)].filter(Boolean).join(' ') : '',
          entry.providerDiagnostic
            ? text(entry.providerDiagnostic.providerMessage ?? entry.providerDiagnostic.explanation)
            : '',
        ]
          .filter(Boolean)
          .join(' · '),
      })),
      ...allowances.flatMap((entry) => {
        const types = entry.filters?.types;
        return types?.length
          ? [
              {
                label: 'Issue type filters',
                value: `${text(entry.repository)} · match any: ${types.map(code).join(', ')}`,
              },
            ]
          : [];
      }),
      ...allowances.flatMap((entry) => {
        const patterns = issuePickupLabelPatterns(entry.filters);
        const { any, all, none } = patterns;
        if (!any.length && !all.length && !none.length) return [];
        return [
          {
            label: 'Label filters',
            value: [
              text(entry.repository),
              any.length ? `match any: ${any.map(code).join(', ')}` : '',
              all.length ? `require all: ${all.map(code).join(', ')}` : '',
              none.length ? `exclude any: ${none.map(code).join(', ')}` : '',
              contradictoryLabels(patterns)
                ? 'Contradictory criteria: exclusions prevent any issue from matching.'
                : '',
            ]
              .filter(Boolean)
              .join(' · '),
          },
        ];
      }),
      ...(outcome.status === 'empty' &&
      summary?.eligible === 0 &&
      allowances.some((entry) => hasIssuePickupFilters(entry.filters))
        ? [
            {
              label: 'Filters',
              value:
                'No eligible issues matched within the configured scope. Review the filter criteria for a later scan; the search was not widened. Unreadable issues or scopes remain reported separately.',
            },
          ]
        : []),
      ...(summary
        ? [
            {
              label: 'Considered',
              value: `${summary.eligible} eligible issue${summary.eligible === 1 ? '' : 's'}`,
            },
            ...(summary.shortlist.length
              ? [
                  {
                    label: 'Shortlist',
                    value: summary.shortlist
                      .map((issue) => issueLink(issue.repository, issue.number))
                      .join(', '),
                  },
                ]
              : []),
            ...(summary.rationale ? [{ label: 'Why', value: text(summary.rationale) }] : []),
            { label: 'Remaining', value: `${summary.remaining} eligible at the time of this scan` },
            ...(summary.skipped
              ? [{ label: 'Skipped', value: `${summary.skipped} issues could not be read` }]
              : []),
          ]
        : []),
      ...(repository && (outcome.issue ?? summary?.selected?.number)
        ? [
            {
              label: selected ? 'Assigned' : 'Selected',
              value: issueLink(repository, outcome.issue ?? summary!.selected!.number),
            },
          ]
        : []),
      ...(pickupScope === 'preferred' || pickupScope === 'fallback'
        ? [
            {
              label: 'Milestone choice',
              value:
                pickupScope === 'preferred'
                  ? 'Preferred milestone'
                  : allowances.some(
                        (entry) =>
                          entry.repository === repository && entry.selection?.endsWith('/*'),
                      )
                    ? 'Fallback within the selected scope'
                    : 'Fallback within the selected repository',
            },
          ]
        : []),
      ...(exhausted
        ? [
            {
              label: 'Result',
              value:
                'No further issues will be selected in this window. Ordinary issue intake owns the assigned work.',
            },
          ]
        : []),
      ...(input.capacity && outcome.status === 'at-capacity'
        ? [
            {
              label: 'Active work',
              value: `${input.capacity.occupied} of ${input.capacity.limit} slots occupied. A later scan can check again.`,
            },
          ]
        : []),
      ...(outcome.code ? [{ label: 'Diagnostic', value: code(outcome.code) }] : []),
      ...(outcome.providerDiagnostic
        ? [
            {
              label: 'GitHub',
              value: text(
                outcome.providerDiagnostic.providerMessage ??
                  outcome.providerDiagnostic.explanation,
              ),
            },
          ]
        : []),
      ...(uncertain
        ? [
            {
              label: 'Next',
              value:
                'Confirm the existing assignment attempt on the next scan; do not repeat the assignment request.',
            },
          ]
        : []),
      ...(failed
        ? [
            {
              label: 'Next',
              value: [
                outcome.providerDiagnostic?.explanation ??
                  (outcome.code?.startsWith('dispatch-assessment-guidance-')
                    ? 'Check the configured selection guidance and restore a readable, valid source.'
                    : 'Inspect the diagnostic and resolve the pickup setup or state problem.'),
                'Reconcile any existing assignment attempt before trying again.',
              ].join(' '),
            },
          ]
        : []),
    ],
  });
  const debug = debugCard({
    debug: input.debug,
    context: 'Issue pickup',
    facts: [
      { label: 'Outcome', value: code(outcome.status) },
      ...(outcome.selectionGuidance?.source
        ? [{ label: 'Guidance source', value: code(outcome.selectionGuidance.source) }]
        : []),
      ...(outcome.selectionGuidance?.path
        ? [{ label: 'Guidance file', value: code(outcome.selectionGuidance.path) }]
        : []),
    ],
    ...(input.debug && outcome.selectionGuidance
      ? {
          detail: (() => {
            const content = outcome.selectionGuidance.content.replace(/\r\n?/gu, '\n');
            const fence = '`'.repeat(
              (content.match(/`+/gu) ?? []).reduce(
                (size, run) => Math.max(size, run.length + 1),
                3,
              ),
            );
            return [fence + 'text', content, fence].join('\n');
          })(),
        }
      : {}),
  });
  return { response: [message, debug].filter(Boolean).join('\n\n'), notify: true };
}
