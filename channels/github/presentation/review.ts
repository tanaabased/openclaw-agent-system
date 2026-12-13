import { githubFallbackCooldownMs } from '../../../core/github-request-cooldown.ts';
import type { ProviderDiagnostic } from '../../../utils/provider-diagnostic.ts';
import debugCard from './debug.ts';
import type { ReviewDeferral } from '../../../agent/tasks/review/discover-reviews.ts';
import workflowNotice from '../../../agent/workflow-notice.ts';
import { githubCommentCard } from './comment.ts';
import incomingBody from './incoming-body.ts';
import card, {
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
  checkpoint?: string;
  readOperation?: string;
  target?: string;
  chat?: string;
  code?: string;
  providerDiagnostic?: ProviderDiagnostic;
};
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
  return [
    { label: 'Active', value: active + (active === 1 ? ' review chat' : ' review chats') },
    { label: 'Pending locally', value: String(tracked.length - active - elsewhere) },
    { label: 'Owned elsewhere', value: String(elsewhere) },
    { label: 'Retirement pending', value: String(retiring) },
    {
      label: 'Slots',
      value: capacity.occupied + '/' + slots + ' occupied · ' + capacity.available + ' available',
    },
  ];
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
  const titles: Record<Exclude<ReviewOutcome, 'failed'>, string> = {
    partial: 'Review requests checked — partial scan',
    created: 'Review requests complete — 1 review chat started',
    resumed: 'Review requests complete — 1 review chat resumed',
    empty: 'Review requests checked',
    waiting: 'Review requests checked — waiting',
    obstacles: 'Review requests checked — some items need attention',
  };
  const facts = items.map((item) => {
    const { target, chat, code: reason } = item;
    const pr = target ? new URL(target) : undefined;
    const label = pr?.pathname.replace(/^\//u, '').replace(/\/pull\/(\d+)$/u, '#$1');
    const details = [
      pr && `[${text(label!)}](${target})`,
      chat && `[Reviewer chat](${chat})`,
      reason &&
        (reason === 'waiting-ci'
          ? 'Waiting for CI'
          : reason === 'at-capacity'
            ? 'Waiting for a review slot'
            : reason === 'pending'
              ? 'Reviewer delivery awaiting confirmation'
              : code(reason)),
      item.checkpoint && text(item.checkpoint),
      cooldownDetail(item),
    ]
      .filter(Boolean)
      .join(' · ');
    return { label: pr ? 'Review' : 'Scan', value: details };
  });
  if (observation?.deferred?.length)
    facts.push({ label: 'Scan', value: 'Some review checks will continue on the next scan.' });
  if (observation?.status) facts.push(...observation.status);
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
  return [
    card({
      emoji: outcome === 'obstacles' ? '⚠️' : '⏳',
      title: titles[outcome],
      ...(facts.length ? { facts } : { summary: 'No review chat needs to start or resume.' }),
    }),
    diagnostic,
  ]
    .filter(Boolean)
    .join('\n\n');
}
