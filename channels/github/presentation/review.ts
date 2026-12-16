import { githubFallbackCooldownMs } from '../../../core/github-request-cooldown.ts';
import type { ProviderDiagnostic } from '../../../utils/provider-diagnostic.ts';
import intakeFooter, { counted } from './intake-footer.ts';
import debugCard from './debug.ts';
import type { ReviewDeferral } from '../../../agent/tasks/review/discover-reviews.ts';
import workflowNotice from '../../../agent/workflow-notice.ts';
import { githubCommentCard } from './comment.ts';
import incomingBody from './incoming-body.ts';
import card, {
  githubNotificationQuote as quote,
  githubNotificationMarkdownCode as code,
  githubNotificationMarkdownText as text,
} from './card.ts';
import type {
  GitHubPullRequestReview,
  GitHubPullRequestReviewComment,
} from '../provider/review-types.ts';

import type { AssignmentClaimState } from '../../../agent/tasks/dispatch/assignment-claim-store.ts';
import { assignmentClaimKey } from '../../../agent/tasks/dispatch/assignment-claim.ts';
import reviewClaimSource from '../../../agent/tasks/review/review-claim-source.ts';
import type { ReviewAdmission } from '../../../agent/tasks/review/review-admission.ts';

export function publishedReview(
  review: GitHubPullRequestReview,
  findings: GitHubPullRequestReviewComment[],
) {
  const body = incomingBody(review.body).trimEnd();
  return [
    card({
      emoji: '🔎',
      title: review.state.replaceAll('_', ' '),
      summary: `[Review ↗](${review.url}) · reviewed commit ${code(review.commitId)}`,
    }),
    ...(body
      ? [
          githubCommentCard({
            body,
            label: 'Review',
            connector: 'by',
            publication: { url: review.url },
            author: review.author
              ? {
                  label: review.author.login,
                  url: 'https://github.com/' + encodeURIComponent(review.author.login),
                }
              : undefined,
          }),
        ]
      : []),
    ...findings.map((finding) =>
      githubCommentCard(
        {
          body:
            finding.body +
            '\n\n' +
            code(
              finding.path +
                ':' +
                (finding.originalStartLine ? finding.originalStartLine + '–' : '') +
                finding.originalLine,
            ),
          author: finding.author
            ? {
                label: finding.author.login,
                url: 'https://github.com/' + encodeURIComponent(finding.author.login),
              }
            : undefined,
          label: 'Finding',
          connector: 'by',
          publication: { url: finding.url },
        },
        { verbatim: true },
      ),
    ),
  ].join('\n\n');
}

export function reviewRequested(
  repository: string,
  number: number,
  title: string | undefined,
  url: string,
  requester?: string,
) {
  const sender = requester
    ? `[@${text(requester)}](https://github.com/${encodeURIComponent(requester)})`
    : 'You';
  const label = text(`${repository}#${number}${title ? ' · ' + title : ''}`);
  return card(
    {
      emoji: '⏳',
      title: 'Review requested',
      summary: `${sender} requested a review of [${label}](${url}).`,
    },
    { quoted: false },
  );
}

export type ReviewNoticeItem = {
  mismatchedField?: 'cwd';
  activity?: 'created' | 'resumed' | 'waiting' | 'obstacles';
  checkpoint?: string;
  readOperation?: string;
  target?: string;
  chat?: string;
  code?: string;
  providerDiagnostic?: ProviderDiagnostic;
};
/** A verified start replaces an earlier wait, never an unrelated diagnostic. */
export function mergeReviewActivity(previous: ReviewNoticeItem[], incoming: ReviewNoticeItem[]) {
  const entries = new Map<string, ReviewNoticeItem>();
  for (const item of [...previous, ...incoming]) {
    const key = JSON.stringify(
      item.activity === 'obstacles'
        ? ['obstacle', item.target, item.code, item.checkpoint, item.readOperation]
        : ['review', item.target],
    );
    const prior = entries.get(key);
    if (
      prior?.activity === 'created' ||
      (prior?.activity === 'resumed' && item.activity === 'waiting')
    )
      continue;
    entries.set(key, item);
  }
  return [...entries.values()];
}

type ReviewOutcome =
  'created' | 'resumed' | 'empty' | 'waiting' | 'obstacles' | 'failed' | 'partial';

/** Summarize local review custody and the shared slots from this scan's existing snapshot. */
export function reviewScanStatus(
  records: readonly {
    reviewAdmission?: ReviewAdmission;
    reset?: unknown;
    retirement?: { retiredAt?: number };
    supersededBy?: string;
    threadId?: string;
  }[],
  slots: number,
  capacity: { occupied: number; available: number },
  claims?: AssignmentClaimState,
) {
  const tracked = records.filter(
    (r) => r.reviewAdmission && !r.reset && !r.retirement && !r.supersededBy,
  );
  const active = tracked.filter((r) => r.threadId).length;
  const elsewhere = tracked.filter((r) => {
    if (r.threadId || !claims || r.reviewAdmission?.origin.kind !== 'request') return false;
    const claim = claims.claims[assignmentClaimKey(reviewClaimSource(r.reviewAdmission))];
    return (
      claim?.instanceId === claims.instanceId &&
      claim.winnerId &&
      (!claim.attempted || claim.cleaned || claim.cleanupPending)
    );
  }).length;
  const retiring = records.filter(
    (r) =>
      r.reviewAdmission &&
      !r.reset &&
      !r.supersededBy &&
      r.retirement &&
      r.retirement.retiredAt === undefined,
  ).length;
  return {
    active,
    pending: tracked.length - active - elsewhere,
    ownedElsewhere: elsewhere,
    retirementPending: retiring,
    slots,
    capacity,
  };
}

function cooldownDetail(item?: ReviewNoticeItem) {
  const d = item?.providerDiagnostic;
  if (d?.provider !== 'github' || d.classification !== 'rate-limit') return undefined;
  const read = item?.readOperation ? text(item.readOperation) : 'GitHub request';
  if (d.localBackoffMs != null)
    return (
      read +
      ': skipped locally; no request sent. Cooldown remaining: ' +
      Math.ceil(d.localBackoffMs / 1000) +
      's.'
    );
  const wait =
    d.retryAfterMs != null
      ? 'Retry-After: ' + Math.ceil(d.retryAfterMs / 1000) + 's'
      : 'fallback: ' + githubFallbackCooldownMs / 1000 + 's';
  return (
    read +
    ': GitHub throttled the request' +
    (d.httpStatus ? ' (HTTP ' + d.httpStatus + ')' : '') +
    '. ' +
    wait +
    (d.resetAt != null ? '; reported quota reset: ' + new Date(d.resetAt).toISOString() : '') +
    '.'
  );
}

export function reviewIntake(
  outcome: ReviewOutcome,
  items: ReviewNoticeItem[] = [],
  observation?: {
    deferred?: ReviewDeferral[];
    debug?: boolean;
    status?: ReturnType<typeof reviewScanStatus>;
  },
) {
  if (outcome === 'failed') {
    const cooldown = cooldownDetail(items[0]);
    return workflowNotice({
      event: 'failure',
      changed: true,
      scan: 'Review requests',
      code: items[0]?.code,
      providerDiagnostic: items[0]?.providerDiagnostic,
      ...(cooldown && { facts: [{ label: 'Cooldown', value: cooldown }] }),
    }).message;
  }
  const groups = { created: [], resumed: [], waiting: [], obstacles: [] } as Record<
    NonNullable<ReviewNoticeItem['activity']>,
    string[]
  >;
  for (const item of items) {
    const { target, chat, code: reason } = item;
    const activity =
      item.activity ??
      (outcome === 'created' || outcome === 'resumed' || outcome === 'waiting'
        ? outcome
        : 'obstacles');
    const pr = target ? new URL(target) : undefined;
    const label = pr?.pathname.replace(/^\//u, '').replace(/\/pull\/(\d+)$/u, '#$1');
    const details = [
      label && `[${text(label)}](${chat ?? target})`,
      reason &&
        (reason === 'waiting-ci'
          ? 'Waiting for CI'
          : reason === 'at-capacity'
            ? 'Waiting for a slot'
            : reason === 'pending'
              ? 'Reviewer delivery awaiting confirmation'
              : reason === 'busy'
                ? 'Reviewer chat busy'
                : code(reason)),
      item.mismatchedField === 'cwd' &&
        'Reviewer workspace changed. Operator: restore this chat’s original workspace, then retry without starting another review.',
      item.checkpoint && text(item.checkpoint),
      cooldownDetail(item),
    ]
      .filter(Boolean)
      .join(' · ');
    const kind = !pr
      ? 'Scan'
      : activity === 'resumed'
        ? 'Review resumed'
        : activity === 'waiting'
          ? 'Review pending'
          : 'Review';
    groups[activity].push(`- **${kind}:** ${details}`);
  }
  const counts = [
    [groups.created.length, 'started'],
    [groups.resumed.length, 'resumed'],
    [groups.waiting.length, 'waiting'],
  ] as const;
  const changes = counts.filter(([n]) => n);
  const warning = outcome === 'obstacles' || groups.obstacles.length > 0;
  const partial = outcome === 'partial' || observation?.deferred?.length;
  const summary = warning
    ? 'some items need attention'
    : partial
      ? 'partial scan'
      : changes
          .map(([n, label]) => (changes.length === 1 ? counted(n, 'review') : n) + ' ' + label)
          .join(' · ');
  const title = 'Review requests checked' + (summary ? ' — ' + summary : '');
  const lines = [
    `## ${warning ? '⚠️' : '🔎'} ${title.toUpperCase()}`,
    ...Object.values(groups).map((rows) => rows.join('\n')),
    observation?.status && intakeFooter(observation.status, 'review chat'),
    partial
      ? 'Some review checks will continue on the next scan.'
      : !items.length
        ? 'No review chat needs to start or resume.'
        : undefined,
  ];
  const diagnostic =
    observation?.deferred?.length &&
    debugCard({
      debug: observation.debug,
      context: 'Review discovery',
      facts: observation.deferred.slice(0, 8).map((read) => ({
        label: read.operation,
        value: [
          read.target,
          read.remainingMs + ' ms available',
          read.started ? 'read started' : 'read did not start',
        ]
          .filter(Boolean)
          .join(' · '),
      })),
    });
  return [quote(lines.filter(Boolean).join('\n\n')), diagnostic].filter(Boolean).join('\n\n');
}
