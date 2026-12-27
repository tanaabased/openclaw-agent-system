import githubNotificationCard from './card.ts';

interface MergeEvidence {
  url: string;
  current: boolean;
  state: string;
  isDraft: boolean;
  headRefOid: string;
  reviewDecision: string;
  reviewer: string;
  approvalHead: string;
  checksHead: string;
  passed: number;
  failed: number;
  total: number;
  unresolvedThreads: number;
  threadResolutionRequired?: boolean;
  mergeable: string;
  mergeStateStatus: string;
}

/** display only: github's aggregate status cannot establish merge permission. */
export default function mergeReadinessCard(pr: MergeEvidence) {
  const { headRefOid: head, reviewer, passed, total } = pr;
  const blockers: string[] = [];
  const current = pr.current && /^[0-9a-f]{40}$/u.test(head);
  const count = pr.unresolvedThreads;
  const threads = `${count} open review thread${count === 1 ? '' : 's'}`;
  const advisory = [];
  if (current) {
    if (pr.state === 'CLOSED' || pr.state === 'MERGED') blockers.push('PR is not open');
    if (pr.isDraft) blockers.push('Draft PR');
    if (pr.reviewDecision === 'CHANGES_REQUESTED') blockers.push('Changes requested');
    if (pr.reviewDecision === 'REVIEW_REQUIRED') blockers.push('Review required');
    if (count > 0) {
      if (pr.threadResolutionRequired)
        blockers.push(threads + '; resolution required by branch rule');
      else
        advisory.push({
          label: 'Discussion',
          value:
            threads +
            (pr.threadResolutionRequired === false
              ? '; resolution optional'
              : '; resolution requirement unverified'),
        });
    }
    if (pr.checksHead === head && pr.failed > 0) blockers.push('CI failed');
    if (pr.mergeable === 'CONFLICTING') blockers.push('Merge conflicts');
    if (pr.mergeStateStatus === 'BEHIND') blockers.push('Branch behind base');
  }
  const ready =
    current &&
    !blockers.length &&
    pr.state === 'OPEN' &&
    !pr.isDraft &&
    pr.reviewDecision === 'APPROVED' &&
    pr.approvalHead === head &&
    /^[a-zA-Z0-9-]+$/u.test(reviewer) &&
    pr.checksHead === head &&
    total > 0 &&
    passed === total &&
    pr.failed === 0 &&
    pr.mergeable === 'MERGEABLE' &&
    ['CLEAN', 'BLOCKED', 'HAS_HOOKS'].includes(pr.mergeStateStatus);
  const link = { label: 'PR', value: '[Open pull request](' + pr.url + ')' };
  if (!ready)
    return githubNotificationCard({
      emoji: blockers.length ? '⚠️' : '⏳',
      title: blockers.length ? 'Merge blocked' : 'Merge readiness unconfirmed',
      facts: [
        link,
        ...advisory,
        {
          label: blockers.length ? 'Reason' : 'Next',
          value: blockers.join('; ') || 'Verify current review, CI and mergeability',
        },
      ],
    });
  return githubNotificationCard({
    emoji: '✅',
    title: 'Ready for merge',
    facts: [
      link,
      { label: 'Review', value: 'Approved by `' + reviewer + '`' },
      { label: 'CI', value: `${passed}/${total} passed` },
      { label: 'Mergeable', value: 'Yes, no conflicts' },
      ...advisory,
      { label: 'Next', value: 'Awaiting maintainer merge' },
    ],
  });
}
