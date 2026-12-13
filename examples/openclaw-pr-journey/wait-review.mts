import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { callGatewayFromCli } from 'openclaw/plugin-sdk/gateway-runtime';
import { notificationCli } from '../../scripts/refresh-notifications.ts';

assert.equal(process.env.GITHUB_ACTIONS, 'true', 'GitHub Actions only.');
const [number, state] = process.argv.slice(2);
assert.match(number ?? '', /^[1-9]\d*$/u);
assert.ok(state === 'CHANGES_REQUESTED' || state === 'APPROVED');
const job = 'github-review-request';
const route = 'repos/tanaabased/big-test-bucket/pulls/' + number;
const deadline = Date.now() + 600_000;
const remaining = () => Math.max(1, deadline - Date.now());
const gh = (...args: string[]) =>
  notificationCli(['agent-system', 'tool', 'gh', '--', ...args], remaining());
const head = gh('api', route).head.sha;
while (Date.now() < deadline) {
  const reviews = gh('api', route + '/reviews').filter(
    (review: { user: { login: string }; commit_id: string; state: string }) =>
      review.user.login === 'emoriwan' && review.commit_id === head && review.state === state,
  );
  if (reviews.length) {
    assert.equal(reviews.length, 1, 'one formal review per head');
    const review = reviews[0];
    const journals = execFileSync(
      process.execPath,
      [
        '--import',
        'tsx',
        fileURLToPath(new URL('../../scripts/review-journey-state.ts', import.meta.url)),
        'dispatch',
      ],
      { encoding: 'utf8', timeout: remaining() },
    )
      .trim()
      .split('\n');
    const [record] = journals
      .flatMap((line) => JSON.parse(line).records)
      .filter(
        (record) =>
          record.reviewAdmission?.issue.number === Number(number) &&
          record.reviewPublication?.head === head &&
          record.reviewPublication?.draft.event ===
            (state === 'APPROVED' ? 'APPROVE' : 'REQUEST_CHANGES'),
      );
    assert.ok(record?.threadId && record.reviewPublication.turnId);
    const turn = record.reviewPublication.turnId;
    execFileSync(
      process.execPath,
      [
        '--import',
        'tsx',
        fileURLToPath(new URL('../../scripts/wait-for-agent-run.ts', import.meta.url)),
        turn,
        String(remaining()),
      ],
      { timeout: remaining(), stdio: ['ignore', 2, 2] },
    );
    const history = (await callGatewayFromCli(
      'chat.history',
      { json: true },
      { sessionKey: record.threadId, inputRunIds: [turn], limit: 200, maxChars: 100000 },
      { scopes: ['operator.admin'], progress: false, sharedStateMode: 'read-only' },
    )) as {
      messages: Array<{
        role: string;
        stopReason?: string;
        __openclaw?: { runId: string };
        content: string | Array<{ text?: string }>;
      }>;
    };
    const answers = history.messages.filter(
      (m) => m.role === 'assistant' && m.stopReason === 'stop' && m.__openclaw?.runId === turn,
    );
    assert.equal(answers.length, 1);
    const content = answers[0]!.content;
    const visible =
      typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
    const findings = gh('api', route + '/comments').filter(
      (comment: { pull_request_review_id: number; in_reply_to_id?: number }) =>
        comment.pull_request_review_id === review.id && comment.in_reply_to_id == null,
    );
    assert.equal(findings.length, state === 'APPROVED' ? 0 : 2);
    const summary = review.body.split('\n\n<!-- agent-system-github-publication:')[0];
    assert.match(summary, /^@tanaabot\s+\S/u, 'published review must address the PR author');
    const cardText = visible.replace(/^> ?/gmu, '');
    assert.ok(
      cardText.includes(summary.replace('@tanaabot', '[@tanaabot](https://github.com/tanaabot)')),
      'review card must link the author and preserve the published summary',
    );
    for (const value of [review.html_url, head, review.state.replaceAll('_', ' ')])
      assert.ok(visible.includes(value), value);
    for (const finding of findings) {
      assert.ok(
        Number.isInteger(finding.original_line),
        `missing reviewed line for ${finding.html_url}`,
      );
      for (const value of [
        finding.body,
        finding.html_url,
        finding.user.login,
        finding.path + ':' + finding.original_line,
      ])
        assert.ok(visible.includes(value), value);
    }
    process.stdout.write(JSON.stringify(reviews[0]) + '\n');
    break;
  }
  const run = notificationCli(['agent-system', 'automations', 'run', job, '--json'], remaining());
  assert.equal(run.status, 'queued');
  execFileSync(
    process.execPath,
    [
      fileURLToPath(new URL('../../scripts/wait-for-automation-run.mjs', import.meta.url)),
      job,
      run.runId,
      'quiet-review',
    ],
    { timeout: remaining(), stdio: ['ignore', 2, 2] },
  );
  await setTimeout(Math.min(5000, remaining()));
}
assert.ok(Date.now() < deadline, 'timed out waiting for the reviewer on ' + head);
