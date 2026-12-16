import assert from 'node:assert/strict';

import {
  admitReviewFeedback,
  reviewFeedback,
} from '../channels/github/provider/review-feedback.ts';
import { parseReviewRequest } from '../tools/dispatch/review-schema.ts';
import { assertDispatchModelRequest } from '../tools/dispatch/tool-schema.ts';
import reviewPublisher from '../channels/github/publication/review-publisher.ts';
import { reviewEventState, type ReviewDraft } from '../channels/github/provider/review-draft.ts';
import type { GitHubPullRequestReview } from '../channels/github/provider/review-types.ts';
import type { ReviewCI } from '../channels/github/provider/review-ci.ts';
import { account, fixturePullRequest, intakeFixture } from './github-intake-fixture.ts';
import { reviewCommentFixture, reviewFixture } from './github-review-fixtures.ts';

function fixture(event: ReviewDraft['event'] = 'COMMENT') {
  const f = intakeFixture();
  const pr = fixturePullRequest(f);
  pr.draft = false;
  const reviewedBase = pr.baseRef;
  const draft: ReviewDraft = {
    event,
    body: 'Reviewed the current change.',
    comments: [
      { path: 'api/example.ts', line: 1, side: 'RIGHT', body: 'Handle the empty list.' },
      {
        path: 'api/other.ts',
        line: 7,
        side: 'RIGHT',
        body: 'Preserve `@literal` and @mentions.\nSecond paragraph.',
      },
    ],
  };
  const state = {
    ci: { head: pr.headSha, state: 'settled', passing: true } as ReviewCI,
    reviews: [] as GitHubPullRequestReview[],
    earlier: [] as GitHubPullRequestReview[],
    writes: 0,
    attempts: 0,
    allowed: true,
    drop: false,
    inlineChanged: false,
    readbackLimit: 8_000,
  };
  const publisher = (publicationId = 'first-review', head = '1'.repeat(40)) =>
    reviewPublisher(
      {
        item: {
          lifecycleId: 'pull-request-review',
          repositoryOwner: 'owner',
          repositoryName: 'repo',
          repositoryNodeId: f.repository.nodeId,
          number: 3,
        },
        publicationId,
        authorLogin: 'operator',
        head,
        baseRef: reviewedBase,
        draft,
      },
      {
        redactText: (text) => text,
        authorize: () => ({ authorized: state.allowed }),
        exclusive: async (_key, run) => run(),
        beforeCreate: async () => {
          state.attempts++;
        },
        connect: async () => ({
          identity: account,
          maximumCommentCharacters: state.readbackLimit,
          getItem: f.client.getItem,
          getReviewCI: async () => state.ci,
          reviews: {
            listReviews: async (_owner, _name, _number, page) =>
              page === 1 && state.earlier.length
                ? { values: state.earlier, nextPage: 2 }
                : { values: state.reviews, nextPage: 1 },
            getReviewComments: async (_owner, _name, _number, id) =>
              id === 90
                ? [reviewCommentFixture({ reviewId: 90 })]
                : draft.comments.map((finding, index) =>
                    reviewCommentFixture({
                      databaseId: 82 + index,
                      url: 'https://github.com/owner/repo/pull/3#discussion_r' + (82 + index),
                      author: account,
                      path: finding.path,
                      originalLine: finding.line,
                      side: finding.side,
                      originalCommitId: pr.headSha,
                      body: state.inlineChanged ? 'changed externally' : finding.body,
                    }),
                  ),
            submit: async (_owner, _name, _number, head, submitted) => {
              state.writes++;
              const result = reviewFixture({
                author: account,
                commitId: head,
                body: submitted.body,
                state: reviewEventState[submitted.event],
              });
              state.reviews.push(result);
              if (state.drop) throw new Error('transport interrupted after submission');
              return result;
            },
          },
        }),
      },
    );
  return { ...f, pr, draft, state, publisher };
}

describe('channels/github/publication/formal review', () => {
  it('requires findings across pages and authors even after a comment and a green retry', async () => {
    const f = fixture('APPROVE');
    f.draft.comments = [];
    const summary = reviewFixture({ state: 'CHANGES_REQUESTED' });
    const inline = reviewFixture({
      author: account,
      databaseId: 90,
      url: 'https://github.com/owner/repo/pull/3#pullrequestreview-90',
      state: 'CHANGES_REQUESTED',
      body: '',
    });
    f.state.earlier.push(summary, inline);
    f.state.reviews.push(
      reviewFixture({ state: 'COMMENTED', databaseId: 91, body: 'Looks good.' }),
    );
    await assert.rejects(f.publisher().publish(), /pullrequestreview-81/u);
    f.draft.resolutions = [
      {
        source: summary.url,
        disposition: 'withdrawn',
        evidence: 'Original reviewer withdrew the summary request in the verified discussion.',
      },
    ];
    await assert.rejects(f.publisher().publish(), /discussion_r82/u);
    assert.equal(f.state.attempts, 0);
    f.draft.resolutions.push({
      source: reviewCommentFixture().url,
      disposition: 'addressed',
      evidence: 'The published empty-list guard returns before indexing.',
    });
    assert.equal((await f.publisher().publish()).status, 'published');
    assert.equal(f.state.writes, 1);
  });

  it('allows advisory threads but does not extend approval to a later push', async () => {
    const f = fixture('APPROVE');
    f.state.reviews.push(reviewFixture(), reviewFixture({ state: 'PENDING' }));
    assert.equal((await f.publisher().publish()).status, 'published');
    f.pr.headSha = '2'.repeat(40);
    assert.notEqual(f.state.reviews.at(-1)?.commitId, f.pr.headSha);
    await assert.rejects(f.publisher('stale-review').publish(), /revision-changed/u);
    assert.equal(f.state.writes, 1);
    f.state.ci.head = f.pr.headSha;
    assert.equal((await f.publisher('fresh-review', f.pr.headSha).publish()).status, 'published');
    assert.equal(f.state.reviews.at(-1)?.commitId, f.pr.headSha);
    assert.equal(f.state.writes, 2);
  });

  it('requires evidence for a dismissal and rejects an unsupported waiver of a live request', async () => {
    const f = fixture('APPROVE');
    f.draft.comments = [];
    const request = reviewFixture({ state: 'CHANGES_REQUESTED' });
    f.state.reviews.push(request);
    f.draft.resolutions = [
      {
        source: request.url,
        disposition: 'not-required',
        evidence: 'Timeline shows a stale approval.',
      },
    ];
    await assert.rejects(f.publisher().publish(), /pullrequestreview-81/u);
    request.state = 'DISMISSED';
    delete f.draft.resolutions;
    await assert.rejects(f.publisher().publish(), /pullrequestreview-81/u);
    f.draft.resolutions = [
      {
        source: request.url,
        disposition: 'not-required',
        evidence: 'Timeline shows a stale approval.',
      },
    ];
    assert.equal((await f.publisher().publish()).status, 'published');
  });

  it('addresses a summary-only review to the author for feedback admission', async () => {
    for (const body of [
      'Add line five.',
      '> @operator add line five.',
      '@somebody Add line five.',
      '@operator Add line five.',
    ]) {
      const f = fixture();
      f.draft.comments = [];
      f.draft.body = body;
      await f.publisher().publish();
      const review = f.state.reviews[0]!;
      assert.ok(
        review.body.startsWith(body.startsWith('@operator ') ? body : '@operator\n\n' + body),
      );
      const admission = admitReviewFeedback({
        account: f.pr.author!,
        configuration: { approvedFeedbackAuthors: [account] },
        comment: reviewFeedback(review, []),
      });
      assert.equal(admission.disposition, 'approved');
    }
  });

  it('should accept long review bodies at both runtime ingresses and the publisher', async () => {
    const f = fixture('REQUEST_CHANGES');
    f.draft.body = 's'.repeat(900);
    f.draft.comments[0]!.body = 'a'.repeat(807);
    f.draft.comments[1]!.body = 'b'.repeat(572);
    const request = { action: 'review', operation: 'publish', draft: f.draft };
    assertDispatchModelRequest(request);
    parseReviewRequest(request);
    assert.equal((await f.publisher().publish()).status, 'published');
    assert.equal(f.state.writes, 1);
  });

  it('should name the affected field before attempting a review that would truncate readback', async () => {
    const f = fixture();
    f.state.readbackLimit = 1_000;
    f.draft.body = 's'.repeat(1_000);
    await assert.rejects(f.publisher().publish(), /draft\.body.*readback.*1000 characters/u);
    f.draft.body = 'Synthetic summary.';
    f.draft.comments[0]!.body = 'a'.repeat(1_001);
    await assert.rejects(f.publisher().publish(), /draft\.comments\.0\.body.*readback/u);
    assert.equal(f.state.attempts, 0);
    assert.equal(f.state.writes, 0);
  });

  it('should identify an invalid inline anchor at both runtime ingresses', () => {
    const f = fixture();
    f.draft.comments[0]!.path = 'first.ts\nsecond.ts';
    const request = { action: 'review', operation: 'publish', draft: f.draft };
    for (const validate of [
      () => assertDispatchModelRequest(request),
      () => parseReviewRequest(request),
    ])
      assert.throws(validate, /draft\.comments\.0\.path.*single-line path/u);
  });

  it('should publish first-pass approval with grouped inline findings and verify the readback', async () => {
    const f = fixture('APPROVE');
    const published = await f.publisher().publish();
    assert.equal(published.status, 'published');
    assert.ok(
      'presentation' in published.receipt && typeof published.receipt.presentation === 'string',
    );
    assert.match(f.state.reviews[0]!.body, /^@operator\n\n/u);
    assert.ok(published.receipt.presentation.includes('[@operator](https://github.com/operator)'));
    for (const [index, finding] of f.draft.comments.entries()) {
      for (const line of finding.body.split('\n'))
        assert.ok(published.receipt.presentation.includes('> ' + line));
      assert.ok(published.receipt.presentation.includes(finding.path + ':' + finding.line));
      assert.ok(published.receipt.presentation.includes('#discussion_r' + (82 + index)));
    }
    const reconciled = await f.publisher().reconcile();
    assert.equal(reconciled?.status, 'reconciled');
    assert.ok(
      reconciled &&
        'presentation' in reconciled.receipt &&
        reconciled.receipt.presentation === published.receipt.presentation,
    );
    assert.equal(f.state.writes, 1);
  });

  it('should reconcile an uncertain submitted review without creating another', async () => {
    const f = fixture();
    f.state.drop = true;
    await assert.rejects(f.publisher().publish(), /transport interrupted/);
    assert.equal((await f.publisher().reconcile())?.status, 'reconciled');
    assert.equal(f.state.writes, 1);
  });

  it('blocks verdicts when reviewed work returns to draft without changing head', async () => {
    const f = fixture('APPROVE');
    const publisher = f.publisher();
    f.pr.draft = true;
    await assert.rejects(publisher.publish(), /review-publication-revision-changed/);
    assert.equal(f.state.attempts, 0);
    assert.equal(f.state.writes, 0);
  });

  it('should reject approval of failed ci but permit a changes-requested review', async () => {
    const f = fixture('APPROVE');
    f.state.ci.passing = false;
    await assert.rejects(f.publisher().publish(), /review-publication-ci-not-ready/);
    assert.equal(f.state.writes, 0);
    assert.equal(f.state.attempts, 0);
    f.draft.event = 'REQUEST_CHANGES';
    assert.equal((await f.publisher().publish()).status, 'published');
  });

  it('should reject running ci, changed revisions, self-review and revoked authority before submission', async () => {
    for (const change of [
      (f: ReturnType<typeof fixture>) => {
        f.state.ci.state = 'running';
      },
      (f: ReturnType<typeof fixture>) => {
        f.pr.headSha = '2'.repeat(40);
      },
      (f: ReturnType<typeof fixture>) => {
        f.pr.baseRef = 'main';
      },
      (f: ReturnType<typeof fixture>) => {
        f.pr.author = account;
      },
      (f: ReturnType<typeof fixture>) => {
        f.state.allowed = false;
      },
    ]) {
      const f = fixture();
      change(f);
      await assert.rejects(f.publisher().publish());
      assert.equal(f.state.writes, 0);
    }
  });

  it('should preserve conflicts in inline contents and disposition instead of accepting a matching marker alone', async () => {
    const f = fixture();
    await f.publisher().publish();
    f.state.inlineChanged = true;
    await assert.rejects(f.publisher().reconcile(), /review-reconciliation-conflict/);
    f.state.inlineChanged = false;
    f.state.reviews[0]!.state = 'APPROVED';
    await assert.rejects(f.publisher().reconcile(), /review-reconciliation-conflict/);
    assert.equal(f.state.writes, 1);
  });
});
