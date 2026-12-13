import { createHash } from 'node:crypto';

import { GitHubWorkEventClientError } from './work-event-api-client.ts';
import { githubCommentCard } from '../presentation/comment.ts';
import incomingBody from '../presentation/incoming-body.ts';
import mentionLinks from '../presentation/mention-links.ts';
import { githubNotificationMarkdownCode as inlineCode } from '../presentation/card.ts';
import {
  admitGitHubComment,
  type GitHubCanonicalIssueComment,
  type GitHubCommentAdmission,
  type GitHubCommentRevision,
} from './comment-admission.ts';
import type {
  GitHubPullRequestReview,
  GitHubPullRequestReviewComment,
  GitHubPullRequestReviewClient,
} from './review-types.ts';

export interface GitHubReviewReceipt {
  kind: 'review' | 'review-comment';
  reviewId: number;
  summaryDigest: string;
  members: Record<string, { databaseId: number; digest: string }>;
  selected: string[];
  summarySelected: boolean;
}

export interface GitHubReviewFeedback extends GitHubCanonicalIssueComment {
  feedback: {
    review: GitHubPullRequestReview;
    comments: GitHubPullRequestReviewComment[];
    parent?: GitHubPullRequestReviewComment;
    receipt: GitHubReviewReceipt;
  };
}

export type GitHubCanonicalFeedback = GitHubCanonicalIssueComment | GitHubReviewFeedback;

export function isReviewFeedback(value: GitHubCanonicalFeedback): value is GitHubReviewFeedback {
  return 'feedback' in value;
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function bodyDigest(comment: GitHubCanonicalIssueComment): string {
  return digest([
    comment.nodeId,
    comment.author?.nodeId,
    comment.author?.type,
    comment.body,
    comment.bodyTruncated,
  ]);
}

/** freeze the complete group identity separately from the changed findings sent to the model. */
export function reviewFeedback(
  review: GitHubPullRequestReview,
  comments: GitHubPullRequestReviewComment[],
  previous?: GitHubReviewReceipt,
): GitHubReviewFeedback {
  const findings = comments
    .filter(
      (comment) =>
        comment.replyToId === undefined || previous?.members[comment.nodeId] !== undefined,
    )
    .sort((a, b) => a.databaseId - b.databaseId);
  const members = Object.fromEntries(
    findings.map((comment) => [
      comment.nodeId,
      { databaseId: comment.databaseId, digest: bodyDigest(comment) },
    ]),
  );
  const summaryDigest = bodyDigest(review);
  return {
    ...review,
    feedback: {
      review,
      comments: findings,
      receipt: {
        kind: 'review',
        reviewId: review.databaseId,
        summaryDigest,
        members,
        selected: findings
          .filter(
            (comment) =>
              previous?.members[comment.nodeId]?.digest !== members[comment.nodeId]!.digest,
          )
          .map((comment) => comment.nodeId),
        summarySelected: previous?.summaryDigest !== summaryDigest,
      },
    },
  };
}

export function reviewReplyFeedback(
  review: GitHubPullRequestReview,
  comment: GitHubPullRequestReviewComment,
  parent?: GitHubPullRequestReviewComment,
): GitHubReviewFeedback {
  return {
    ...comment,
    feedback: {
      review,
      comments: [comment],
      ...(parent ? { parent } : {}),
      receipt: {
        kind: 'review-comment',
        reviewId: review.databaseId,
        summaryDigest: bodyDigest(comment),
        members: {
          [comment.nodeId]: { databaseId: comment.databaseId, digest: bodyDigest(comment) },
        },
        selected: [comment.nodeId],
        summarySelected: true,
      },
    },
  };
}

export function reviewFeedbackRevision(comment: GitHubReviewFeedback): GitHubCommentRevision {
  const { receipt, review } = comment.feedback;
  const hash = digest([
    receipt.kind,
    review.nodeId,
    review.submittedAt,
    receipt.summaryDigest,
    receipt.members,
  ]);
  return { bodyDigest: hash, revisionId: hash };
}

/** only current approved author prose can address a group; context never supplies a mention. */
export function admitReviewFeedback(
  input: Omit<Parameters<typeof admitGitHubComment>[0], 'comment'> & {
    comment: GitHubReviewFeedback;
  },
): GitHubCommentAdmission {
  const { review, comments, receipt } = input.comment.feedback;
  if (review.state === 'PENDING' || !review.submittedAt)
    return { disposition: 'rejected', code: 'comment-review-pending' };
  const pieces = receipt.kind === 'review' ? [review, ...comments] : [input.comment];
  let approved: GitHubCommentAdmission | undefined;
  for (const piece of pieces) {
    if (receipt.kind === 'review' && piece.author?.nodeId !== review.author?.nodeId)
      return { disposition: 'rejected', code: 'comment-actor-unapproved' };
    const admission = admitGitHubComment({ ...input, comment: piece });
    if (admission.disposition === 'approved') approved = admission;
    else if (
      admission.code !== 'comment-mention-missing' &&
      admission.code !== 'comment-mention-quote-only'
    )
      return admission;
  }
  return approved ?? { disposition: 'rejected', code: 'comment-mention-missing' };
}

/** re-read and bind the exact resource; preserved selection makes interrupted turns reproducible. */
export async function readReviewFeedback(
  client: GitHubPullRequestReviewClient,
  owner: string,
  name: string,
  number: number,
  id: number,
  receipt: GitHubReviewReceipt,
): Promise<GitHubReviewFeedback> {
  const review = await client.getReview(owner, name, number, receipt.reviewId);
  if (receipt.kind === 'review') {
    if (review.databaseId !== id) throw new Error('Review source changed.');
    const result = reviewFeedback(
      review,
      await client.getReviewComments(owner, name, number, receipt.reviewId),
      receipt,
    );
    result.feedback.receipt.selected = receipt.selected;
    result.feedback.receipt.summarySelected = receipt.summarySelected;
    return result;
  }
  const comment = await client.getComment(owner, name, number, id);
  if (comment.reviewId !== receipt.reviewId || !comment.replyToId)
    throw new Error('Review reply source changed.');
  let parent: GitHubPullRequestReviewComment | undefined;
  try {
    parent = await client.getComment(owner, name, number, comment.replyToId);
  } catch (error) {
    if (
      !(error instanceof GitHubWorkEventClientError) ||
      error.code !== 'github-notification-resource-missing'
    )
      throw error;
  }
  return reviewReplyFeedback(review, comment, parent);
}

export function reviewFeedbackContext(comment: GitHubReviewFeedback) {
  const { review, comments, parent, receipt } = comment.feedback;
  return {
    kind: receipt.kind,
    review: {
      nodeId: review.nodeId,
      databaseId: review.databaseId,
      url: review.url,
      author: review.author,
      state: review.state,
      submittedAt: review.submittedAt,
      commitId: review.commitId,
      body: review.body,
      changed: receipt.summarySelected,
    },
    findings: comments.filter((value) => receipt.selected.includes(value.nodeId)),
    ...(parent
      ? { parent: { ...parent, contextOnly: true } }
      : receipt.kind === 'review-comment'
        ? { parentUnavailable: true }
        : {}),
    locationNotice:
      'Locations and diff hunks describe the reviewed commits. Null current positions are unavailable or outdated; original positions are historical, not current code. A different commit alone does not prove a finding is outdated.',
  };
}

function reviewDiffPreview(finding: GitHubPullRequestReviewComment): string {
  if (!finding.diffHunk.trim()) return 'Reviewed diff unavailable; open the comment for context.';
  const lines = finding.diffHunk.replace(/(?:\r\n|\r|\n)+$/u, '').split(/\r\n|\r|\n/u);
  const selected = lines.slice(-20);
  const shortened =
    finding.diffTruncated ||
    lines.length > selected.length ||
    selected.some((line) => [...line].length > 400);
  const text = selected
    .map((line) => {
      const characters = [...line];
      return characters.length > 400 ? characters.slice(0, 400).join('') + '…' : line;
    })
    .join('\n');
  const fence = '`'.repeat(
    Math.max(3, ...[...text.matchAll(/`+/gu)].map(([run]) => run.length + 1)),
  );
  return [
    `**Reviewed diff${shortened ? ' excerpt' : ''}**`,
    `${fence}diff\n${text}\n${fence}`,
    ...(shortened
      ? [
          'Preview shortened (at most the last 20 available lines); open the comment for full context.',
        ]
      : []),
  ].join('\n\n');
}

export function reviewFeedbackPresentation(
  comment: GitHubReviewFeedback,
  workflow: 'issue-assignment' | 'review-request' = 'issue-assignment',
): string {
  const { review, receipt } = comment.feedback;
  const context = reviewFeedbackContext(comment);
  const sourceUrl = receipt.kind === 'review' ? review.url : context.findings[0]!.url;
  const lines: string[] = [];
  if (receipt.kind === 'review')
    lines.push(
      `Review summary${receipt.summarySelected ? '' : ' (unchanged context)'}:\n${mentionLinks(incomingBody(review.body)) || '(empty summary)'}`,
    );
  for (const finding of context.findings) {
    lines.push(
      `${mentionLinks(incomingBody(finding.body))}\n\n[${inlineCode(finding.path)} ↗](${finding.url}) · reviewed commit ${inlineCode(finding.originalCommitId.slice(0, 7))}\nCurrent line: ${finding.line ?? 'unavailable or outdated'}; original line: ${finding.originalLine ?? 'unavailable'}; side: ${finding.side ? inlineCode(finding.side) : 'unavailable'}\n\n${reviewDiffPreview(finding)}`,
    );
  }
  return githubCommentCard(
    {
      body: lines.join('\n\n'),
      author: {
        label: comment.author!.login,
        url: `https://github.com/${encodeURIComponent(comment.author!.login)}`,
      },
      label: 'Review comment',
      connector: 'from',
      publication: { url: sourceUrl },
    },
    {
      style:
        workflow === 'review-request' && receipt.kind === 'review-comment' ? 'quoted' : 'unquoted',
    },
  );
}
