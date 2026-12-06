import type { ProviderDiagnostic } from '../../../utils/provider-diagnostic.ts';
import debugCard from './debug.ts';
import type { ReviewDeferral } from '../../../agent/tasks/review/discover-reviews.ts';
import workflowNotice from '../../../agent/workflow-notice.ts';
import { githubCommentCard } from './comment.ts';
import incomingBody from './incoming-body.ts';
import card, {
  githubNotificationMarkdownCode as code,
  githubNotificationMarkdownText as text,
  githubNotificationQuote as quote,
} from './card.ts';
import type {
  GitHubPullRequestReview,
  GitHubPullRequestReviewComment,
} from '../provider/review-types.ts';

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
    ...(body ? [quote(body)] : []),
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
  target?: string;
  chat?: string;
  code?: string;
  providerDiagnostic?: ProviderDiagnostic;
};
type ReviewOutcome =
  'created' | 'resumed' | 'empty' | 'waiting' | 'obstacles' | 'failed' | 'partial';

export function reviewIntake(
  outcome: ReviewOutcome,
  items: ReviewNoticeItem[] = [],
  observation?: { deferred: ReviewDeferral[]; debug?: boolean },
) {
  if (outcome === 'failed')
    return workflowNotice({
      event: 'failure',
      changed: true,
      scan: 'Review requests',
      code: items[0]?.code,
      providerDiagnostic: items[0]?.providerDiagnostic,
    }).message;
  const titles: Record<Exclude<ReviewOutcome, 'failed'>, string> = {
    partial: 'Review scan partial',
    created: 'Review chat started',
    resumed: 'Review resumed',
    empty: 'No eligible review requests',
    waiting: 'Review requests waiting',
    obstacles: 'Review requests need attention',
  };
  const facts = items.map(({ target, chat, code: reason }) => {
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
            : code(reason)),
    ]
      .filter(Boolean)
      .join(' · ');
    return { label: pr ? 'Review' : 'Scan', value: details };
  });
  if (observation?.deferred.length)
    facts.push({ label: 'Scan', value: 'Some review checks will continue on the next scan.' });
  const diagnostic =
    observation?.deferred.length &&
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
      emoji: outcome === 'obstacles' ? '⚠️' : '📥',
      title: titles[outcome],
      ...(facts.length ? { facts } : { summary: 'No review chat needs to start or resume.' }),
    }),
    diagnostic,
  ]
    .filter(Boolean)
    .join('\n\n');
}
