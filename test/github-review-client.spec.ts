import assert from 'node:assert/strict';
import {
  githubNotificationPublicationComment,
  githubNotificationPublicationMarker,
} from '../channels/github/publication/publication-contract.ts';
import GitHubWorkEventClient from '../channels/github/provider/work-event-client.ts';

function rawReview() {
  return {
    id: 81,
    node_id: 'PRR_review',
    user: { login: 'pirog', nodeId: 'U_pirog', type: 'User' },
    body: '@tanaabot fix this',
    bodyLength: 17,
    html_url: 'https://github.com/tanaabased/example/pull/45#pullrequestreview-81',
    pull_request_url: 'https://api.github.com/repos/tanaabased/example/pulls/45',
    commit_id: 'a'.repeat(40),
    state: 'COMMENTED',
    submitted_at: '2026-09-01T12:00:00Z',
  };
}
function rawComment(id = 82) {
  return {
    ...rawReview(),
    id,
    node_id: `PRRC_${id}`,
    html_url: `https://github.com/tanaabased/example/pull/45#discussion_r${id}`,
    pull_request_review_id: 81,
    in_reply_to_id: null,
    path: 'api/example.ts',
    diff_hunk: '@@ -1 +1 @@\n+x',
    original_commit_id: 'a'.repeat(40),
    created_at: '2026-09-01T12:00:00Z',
    updated_at: '2026-09-01T12:00:00Z',
    line: null,
    original_line: 1,
    side: 'RIGHT',
    start_line: null,
    original_start_line: null,
    start_side: null,
    position: 1,
    original_position: 1,
  };
}
function rawReviewMember(id = 82) {
  const value: Record<string, unknown> = { ...rawComment(id) };
  for (const key of [
    'line',
    'original_line',
    'start_line',
    'original_start_line',
    'side',
    'start_side',
    'in_reply_to_id',
  ])
    delete value[key];
  return value;
}
function fixture() {
  const requests: string[][] = [];
  const submissions: unknown[] = [];
  let body: unknown = [rawReview()];
  let more = false;
  let exact: unknown;
  const client = new GitHubWorkEventClient({
    identity: { login: 'tanaabot', nodeId: 'U_bot' },
    async execute(argv, stdin) {
      requests.push(argv);
      if (argv.includes('POST')) submissions.push(JSON.parse(stdin ?? 'null'));
      return {
        exitCode: 0,
        stderr: '',
        stdout: [
          'HTTP/2 200 OK',
          ...(more
            ? [
                'link: <https://api.github.com/repos/tanaabased/example/pulls/45/reviews?page=2>; rel="next"',
              ]
            : []),
          '',
          JSON.stringify(
            exact !== undefined && argv.some((value) => /\/pulls\/comments\/\d+$/u.test(value))
              ? exact
              : body,
          ),
        ].join('\n'),
        timedOut: false,
        truncated: false,
      };
    },
  });
  return {
    client: client.reviews,
    requests,
    submissions,
    setExact(value: unknown) {
      exact = value;
    },
    set(value: unknown, next = false) {
      body = value;
      more = next;
    },
  };
}

describe('channels/github/provider/review-client', () => {
  it('should find new reviews after revalidating an unchanged full first page', async () => {
    let added = false;
    const client = new GitHubWorkEventClient({
      identity: { login: 'tanaabot', nodeId: 'U_bot' },
      observationScope: {},
      credentialFingerprint: 'fixture',
      async execute(argv) {
        const size = Number(argv.find((arg) => arg.startsWith('per_page='))!.split('=')[1]);
        const first = argv.includes('page=1');
        const cached = argv.includes('If-None-Match: "first"');
        if (first && added) assert.ok(cached);
        const rows = Array.from({ length: first ? size : added ? 1 : 0 }, (_, i) => {
          const id = first ? i + 1 : size + 1;
          return {
            ...rawReview(),
            id,
            node_id: `PRR_${id}`,
            html_url: `https://github.com/tanaabased/example/pull/45#pullrequestreview-${id}`,
          };
        });
        return {
          exitCode: cached ? 1 : 0,
          stderr: '',
          timedOut: false,
          truncated: false,
          stdout: cached
            ? 'HTTP/2 304 Not Modified\n\n'
            : ['HTTP/2 200 OK', ...(first ? ['etag: "first"'] : []), '', JSON.stringify(rows)].join(
                '\n',
              ),
        };
      },
    });
    const list = async () => {
      const ids = [];
      for (let page = 1; page <= 2; page++) {
        const result = await client.reviews.listReviews('tanaabased', 'example', 45, page);
        ids.push(...result.values.map((review) => review.databaseId));
        if (result.nextPage === 1) return ids;
      }
      throw new Error('unexpected third page');
    };
    const original = await list();
    added = true;
    assert.deepEqual(await list(), [...original, original.length + 1]);
  });

  it('should preserve long review text and the hidden marker in the POST and readback', async () => {
    const h = fixture();
    const marker = githubNotificationPublicationMarker(
      'github:pull-request-review:synthetic:45:publication:formal-review:' + 'a'.repeat(32),
    );
    const body = githubNotificationPublicationComment('s'.repeat(900), marker);
    const head = 'a'.repeat(40);
    const comments = [
      { path: 'example.ts', side: 'RIGHT' as const, line: 1, body: 'a'.repeat(807) },
      { path: 'fixture.ts', side: 'RIGHT' as const, line: 2, body: 'b'.repeat(572) },
    ];
    h.set({
      ...rawReview(),
      user: { login: 'tanaabot', nodeId: 'U_bot', type: 'Bot' },
      state: 'CHANGES_REQUESTED',
      body,
      bodyLength: body.length,
    });
    const draft = { event: 'REQUEST_CHANGES' as const, body, comments };
    const receipt = await h.client.submit('tanaabased', 'example', 45, head, draft);
    assert.equal(receipt.body, body);
    assert.deepEqual(h.submissions, [{ commit_id: head, event: draft.event, body, comments }]);
    await assert.rejects(
      h.client.submit('tanaabased', 'example', 45, head, {
        ...draft,
        body: githubNotificationPublicationComment('s'.repeat(8_000), marker),
      }),
      /draft\.body.*readback.*8000 characters/u,
    );
    assert.equal(h.submissions.length, 1);
  });

  it('should normalize bot authors on reviews and inline review comments', async () => {
    const h = fixture();
    const author = { login: 'netlify[bot]', nodeId: 'BOT_netlify', type: 'Bot' };
    h.set([{ ...rawReview(), user: author }]);
    assert.deepEqual(
      (await h.client.listReviews('tanaabased', 'example', 45, 1)).values[0]?.author,
      author,
    );
    h.set([{ ...rawComment(), user: author }]);
    assert.deepEqual(
      (await h.client.listComments('tanaabased', 'example', 45, 1)).values[0]?.author,
      author,
    );
  });

  it('should use fixed review endpoints and preserve the next page for durable discovery', async () => {
    const h = fixture();
    h.set([rawReview()], true);
    const page = await h.client.listReviews('tanaabased', 'example', 45, 1);
    assert.equal(page.nextPage, 2);
    assert.equal(page.values[0]?.commitId, 'a'.repeat(40));
    assert.ok(h.requests[0]?.includes('/repos/tanaabased/example/pulls/45/reviews'));
    assert.ok(h.requests[0]?.includes('page=1'));
    assert.ok(h.requests[0]?.some((value) => value.includes('submitted_at')));
    h.set(rawReview());
    assert.equal((await h.client.getReview('tanaabased', 'example', 45, 81)).databaseId, 81);
  });

  it('should retain original locations and reply relationships from exact review-comment reads', async () => {
    const h = fixture();
    h.set({ ...rawComment(), in_reply_to_id: 70 });
    const comment = await h.client.getComment('tanaabased', 'example', 45, 82);
    assert.equal(comment.replyToId, 70);
    assert.equal(comment.line, null);
    assert.equal(comment.originalLine, 1);
    assert.equal(comment.side, 'RIGHT');
    assert.equal(comment.diffTruncated, false);
    assert.ok(h.requests[0]?.includes('/repos/tanaabased/example/pulls/comments/82'));
  });

  it('should reject foreign resources and incorrect exact identifiers', async () => {
    const h = fixture();
    h.set({
      ...rawReview(),
      pull_request_url: 'https://api.github.com/repos/tanaabased/other/pulls/45',
    });
    await assert.rejects(
      h.client.getReview('tanaabased', 'example', 45, 81),
      /another pull request/u,
    );
    h.set(rawComment(83));
    await assert.rejects(
      h.client.getComment('tanaabased', 'example', 45, 82),
      /another review comment/u,
    );
    h.set({ ...rawComment(), html_url: 'https://elsewhere.example/forged' });
    await assert.rejects(h.client.getComment('tanaabased', 'example', 45, 82), /permalink/u);
  });

  it('should complete sparse review pages with exact locations and reply relationships', async () => {
    const requests: string[][] = [];
    const client = new GitHubWorkEventClient({
      identity: { login: 'tanaabot', nodeId: 'U_bot' },
      async execute(argv) {
        requests.push(argv);
        const first = argv.includes('page=1');
        const exactId = argv
          .find((value) => /\/pulls\/comments\/\d+$/u.test(value))
          ?.split('/')
          .at(-1);
        return {
          exitCode: 0,
          stderr: '',
          stdout: [
            'HTTP/2 200 OK',
            ...(first ? ['link: <https://api.github.com/next>; rel="next"'] : []),
            '',
            JSON.stringify(
              exactId
                ? { ...rawComment(Number(exactId)), in_reply_to_id: exactId === '83' ? 82 : null }
                : first
                  ? [rawReviewMember(82)]
                  : [rawReviewMember(82), rawReviewMember(83)],
            ),
          ].join('\n'),
          timedOut: false,
          truncated: false,
        };
      },
    });
    const comments = await client.reviews.getReviewComments('tanaabased', 'example', 45, 81);
    assert.deepEqual(
      comments.map((value) => value.databaseId),
      [82, 83],
    );
    assert.deepEqual(
      requests.map((args) => args.find((value) => value.startsWith('/repos/'))),
      [
        '/repos/tanaabased/example/pulls/45/reviews/81/comments',
        '/repos/tanaabased/example/pulls/45/reviews/81/comments',
        '/repos/tanaabased/example/pulls/comments/82',
        '/repos/tanaabased/example/pulls/comments/83',
      ],
    );
    assert.equal(comments[0]?.line, null);
    assert.equal(comments[0]?.originalLine, 1);
    assert.equal(comments[0]?.side, 'RIGHT');
    assert.equal(comments[0]?.position, 1);
    assert.equal(comments[1]?.replyToId, 82);
  });

  it('should reject a group when an exact member no longer matches its listed identity', async () => {
    const h = fixture();
    h.set([rawReviewMember()]);
    for (const changed of [
      { pull_request_review_id: 99 },
      { node_id: 'PRRC_other' },
      { id: 83 },
      { pull_request_url: 'https://api.github.com/repos/tanaabased/example/pulls/46' },
    ]) {
      h.setExact({ ...rawComment(), ...changed });
      await assert.rejects(h.client.getReviewComments('tanaabased', 'example', 45, 81), /another/u);
    }
  });

  it('should mark bounded bodies and diffs and fail explicitly at the group pagination boundary', async () => {
    const h = fixture();
    h.set({
      ...rawComment(),
      body: 'x'.repeat(8_001),
      bodyLength: 8_001,
      diff_hunk: 'y'.repeat(8_001),
    });
    const comment = await h.client.getComment('tanaabased', 'example', 45, 82);
    assert.equal(comment.bodyTruncated, true);
    assert.equal(comment.diffTruncated, true);
    h.set([rawComment()], true);
    await assert.rejects(h.client.getReviewComments('tanaabased', 'example', 45, 81), {
      code: 'github-notification-review-truncated',
    });
    assert.equal(
      h.requests.slice(1).some((args) => args.some((value) => /\/pulls\/comments\//u.test(value))),
      false,
    );
  });
});
