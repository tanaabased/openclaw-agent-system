import assert from 'node:assert/strict';

import { assignmentReport } from '../channels/github/presentation/assignment-report.ts';
import { mergeReviewActivity, reviewIntake } from '../channels/github/presentation/review.ts';

const status = {
  active: 3,
  pending: 1,
  ownedElsewhere: 0,
  retirementPending: 0,
  slots: 3,
  capacity: { occupied: 3, available: 0 },
};

describe('github intake presentation', () => {
  it('should separate assignment activity from nonempty counters and shared capacity', () => {
    const report = assignmentReport({
      ...status,
      started: 1,
      delivered: 2,
      problems: false,
      retiring: false,
      awaitingReassignment: 0,
      queuedFeedback: { items: 0, owners: 0 },
      lines: ['- **Issue:** new', '', '- **Feedback:** existing · 2 items'],
    });
    assert.match(report, /1 STARTED · 2 FEEDBACK ITEMS/u);
    assert.match(report, /Feedback:.*\n>\n> \*\*Active:\*\* 3 issues · \*\*Pending:\*\* 1/u);
    assert.match(report, /Slots:\*\* 3\/3 occupied/u);
    assert.doesNotMatch(
      report,
      /0 available|Owned elsewhere|Retirement pending|Awaiting reassignment|Queued feedback/u,
    );
  });

  it('should combine verified starts, resumptions and outstanding waits under one heading', () => {
    const target = 'https://github.com/example/project/pull/';
    const rows = mergeReviewActivity(
      [{ target: target + 1, activity: 'waiting', code: 'waiting-ci' }],
      [
        { target: target + 1, activity: 'created', chat: '/chat/one' },
        { target: target + 2, activity: 'resumed', chat: 'codex://threads/two' },
        { target: target + 3, activity: 'waiting', code: 'at-capacity' },
      ],
    );
    const report = reviewIntake('empty', rows, { status });
    assert.equal(report.match(/^> ## /gmu)?.length, 1);
    assert.match(report, /1 STARTED · 1 RESUMED · 1 WAITING/u);
    assert.ok(report.includes('**Review:** [example/project#1](/chat/one)'));
    assert.ok(report.includes('**Review resumed:** [example/project#2](codex://threads/two)'));
    assert.ok(
      report.includes(
        '**Review pending:** [example/project#3](' + target + '3) · Waiting for a slot',
      ),
    );
    assert.doesNotMatch(
      report,
      /Waiting for CI|Reviewer chat|Owned elsewhere|Retirement pending|0 available/u,
    );
    assert.match(report, /Active:\*\* 3 review chats · \*\*Pending:\*\* 1/u);
  });
});
