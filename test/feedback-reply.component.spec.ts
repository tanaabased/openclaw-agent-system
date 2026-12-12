import GitHubWorkEventApiClient from '../channels/github/provider/work-event-api-client.ts';
import GitHubIssueCommentClient from '../channels/github/provider/issue-comment-client.ts';
import sqliteAgentFixture from './sqlite-agent-fixture.ts';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  bindNativeMaterial,
  nativeMaterialResponse,
} from '../agent/tasks/context/native-material.ts';
import { feedbackRevision } from '../agent/tasks/feedback/feedback-source.ts';
import replyOwnPublications from '../agent/tasks/feedback/reply-own-publications.ts';

import { bindCodexWorkspace } from '../agent/identity/codex-workspace-binding.ts';
import OpenClawIntake from '../agent/openclaw-intake.ts';
import assessmentSkillSource from '../agent/tasks/assessment/assessment-skill-source.ts';
import { selectCodexTaskContext } from '../agent/tasks/context/codex-task-context.ts';
import type CodexDispatchStore from '../agent/tasks/dispatch/codex-dispatch-state.ts';
import { issueKey } from '../agent/tasks/dispatch/dispatch-pending.ts';
import type OpenClawDispatchStore from '../agent/tasks/dispatch/openclaw-dispatch-state.ts';
import OpenClawDispatch from '../agent/tasks/dispatch/openclaw-dispatch.ts';
import runCodexFeedback from '../agent/tasks/feedback/codex-feedback.ts';
import type { FeedbackProvider } from '../agent/tasks/feedback/feedback-provider.ts';
import feedbackReply, {
  type FeedbackReplyDependencies,
} from '../agent/tasks/feedback/feedback-reply.ts';
import replyOwner, { type ReplyOwner } from '../agent/tasks/feedback/reply-owner.ts';
import ReplyStore from '../agent/tasks/feedback/reply-store.ts';
import { taskResponse, taskResponseOutput } from '../agent/tasks/response/task-response.ts';
import type { AgentManifest } from '../manifest/types.ts';
import { account, intakeFixture } from './github-intake-fixture.ts';
import {
  reviewClientFixture,
  reviewCommentFixture,
  reviewFixture,
} from './github-review-fixtures.ts';

import hydrateImplementation from './implementation-material-fixture.ts';
import workflowFailure from '../agent/tasks/workflow-failure.ts';
import { openClawDispatchFailureCode } from '../agent/tasks/dispatch/openclaw-dispatch-context.ts';
import WorkflowRequestError from '../agent/tasks/workflow-request-error.ts';
const url = 'https://github.com/owner/repo/issues/3';
describe('agent/feedback-reply', () => {
  let root: string, deps: FeedbackReplyDependencies, provider: FeedbackProvider;
  let selections: number, writes: number, lost: boolean, hidden: boolean;
  let postedNumber: number | undefined;
  let posted: { nodeId: string; databaseId: number; body: string } | undefined;
  let owners: ReplyOwner[];
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'direct-reply-')));
    await writeFile(join(root, 'SKILL.md'), '# ordinary reply composer');
    selections = writes = 0;
    lost = hidden = false;
    posted = undefined;
    postedNumber = undefined;
    owners = [];
    const fixture = intakeFixture();
    provider = {
      ...fixture.client,
      getItemContext: async () => {
        throw new Error('reply publication must not load planning context');
      },
      listIssueComments: async () => ({ comments: [], truncated: false }),
      getIssueComment: async (_o, _n, _number, id) => ({
        nodeId: `C_${id}`,
        databaseId: id,
        author: { ...account, login: 'author', nodeId: 'U_author' },
        body: 'A question.',
        bodyTruncated: false,
        createdAt: '2026-10-01T00:00:00Z',
        updatedAt: '2026-10-01T00:00:00Z',
      }),
      findOwnIssueComment: async (_o, _n, _number, marker) =>
        hidden || !posted?.body.includes(marker) ? undefined : posted,
      createIssueComment: async (_o, _n, number, body) => {
        writes++;
        postedNumber = number;
        posted = { nodeId: 'C_published', databaseId: 9, body };
        if (lost) throw new Error('transport lost');
        return posted;
      },
      replies: {
        create: async () => {
          throw new Error('unexpected inline write');
        },
        find: async () => undefined,
      },
    };
    deps = {
      sessionStorage: (await sqliteAgentFixture(root, 'receiver')).agent,
      binding: {
        runtime: 'openclaw',
        agentId: 'receiver',
        workspace: root,
        namespace: 'test',
        session: 'chat',
        incarnation: 'session',
      },
      turnId: 'turn',
      inputId: 'input',
      manifest: { agent: { id: 'receiver' } } as AgentManifest,
      now: 1,
      provider,
      assertCurrent: async () => {},
      resolveSkill: async (name) => {
        selections++;
        return assessmentSkillSource({ name, path: join(root, 'SKILL.md'), scope: 'user' });
      },
      managed: async (target, purpose) =>
        replyOwner(owners, deps.binding.session, deps.binding.incarnation, target, purpose),
    };
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const call = async (operation: string, extra: object = {}) =>
    feedbackReply({ action: 'reply', operation, ...extra }, deps);
  it('reads interleaved reply material by authored content without selecting the latest draft', async () => {
    const first = {
      action: 'reply',
      operation: 'compose',
      target: url,
      privateText: 'first response '.repeat(1000),
    };
    const second = { ...first, privateText: 'second response '.repeat(1000) };
    const outputs = [];
    for (const input of [first, second])
      outputs.unshift(nativeMaterialResponse(await feedbackReply(input, deps), 'dispatch', input));
    const initial = outputs[1]!;
    assert.ok('contextMaterials' in initial && initial.contextMaterials);
    const field = initial.contextMaterials.fields.find(
      (entry) => entry.path[0] === 'privateResponse',
    )!;
    const page = { ...field.request, privateText: first.privateText };
    const bound = await bindNativeMaterial(
      'dispatch',
      page,
      (async function* () {
        yield* outputs;
      })(),
    );
    const result = await feedbackReply(bound, deps);
    assert.ok('materialPage' in result && result.materialPage);
    assert.ok(result.materialPage.text.includes('first response'));
    assert.ok(!result.materialPage.text.includes('second response'));
    assert.equal((await new ReplyStore(deps.binding, deps.sessionStorage).read()).length, 2);
    assert.equal(writes, 0);
  });

  for (const runtime of ['codex', 'openclaw'] as const) {
    it(`should show status publication without echoing its composition input in ${runtime}`, async () => {
      deps.binding.runtime = runtime;
      await call('context', { purpose: 'status-update', target: url });
      const privateText = 'Compose a concise question about the form and subject. No comments yet.';
      const composed = await call('compose', {
        purpose: 'status-update',
        target: url,
        privateText,
        update: { facts: [progressFact] },
      });
      assert.equal(composed.status, 'composition-ready');
      assert.ok('privateResponse' in composed && composed.privateResponse === privateText);
      const choice = selection(composed);
      const candidate = await call('candidate', {
        ...choice,
        publicText: 'Which form and subject?',
      });
      const reused = await call('compose', {
        purpose: 'status-update',
        target: url,
        privateText,
        update: { facts: [progressFact] },
      });
      const published = await call('publish', choice);
      const reconciled = await call('reconcile', choice);
      for (const result of [candidate, reused, published, reconciled]) {
        assert.ok('presentation' in result && typeof result.presentation === 'string');
        assert.ok(!result.presentation.includes(privateText));
        assert.ok(result.presentation.includes('> Which form and subject?'));
        assert.ok(result.presentation.includes('Reply'));
      }
      assert.equal(published.status, 'published');
      assert.equal(reconciled.status, 'published');
      assert.equal(writes, 1);
    });

    it(`should compose a status update from the returned request in ${runtime}`, async () => {
      deps.binding.runtime = runtime;
      const context = await call('context', { purpose: 'status-update', target: url });
      assert.ok('composeRequest' in context && context.composeRequest);
      const request = context.composeRequest;
      assert.equal(request.target, url);
      assert.equal('observation' in request.update, false);
      assert.equal((await feedbackReply(request, deps)).status, 'already-current');
      const compose = {
        ...request,
        privateText: 'Verified progress with caveats.',
        update: { ...request.update, facts: [progressFact] },
      };
      await assert.rejects(
        feedbackReply({ ...compose, observation: context.observation }, deps),
        /reply-request-invalid/,
      );
      await assert.rejects(
        feedbackReply(
          { ...compose, update: { ...compose.update, observation: '0'.repeat(64) } },
          deps,
        ),
        /reply-request-invalid/,
      );
      assert.deepEqual(await new ReplyStore(deps.binding, deps.sessionStorage).read(), []);
      const result = await feedbackReply(compose, deps);
      assert.equal(result.status, 'composition-ready');
      assert.ok('source' in result && result.source && 'facts' in result.source);
      assert.deepEqual(
        result.source.facts.map(({ reference, text }) => ({ reference, text })),
        [progressFact],
      );
      assert.equal(writes, 0);
    });

    it(`should deliver a complete reply source in ${runtime} without recreating or publishing a draft`, async () => {
      deps.binding.runtime = runtime;
      const privateText = 'Verified progress: preserve the complete response.\n'.repeat(250);
      const request = { action: 'reply', operation: 'compose', target: url, privateText };
      const run = (read: Record<string, unknown>) => feedbackReply(read, deps);
      const verify = (complete: Record<string, unknown>) =>
        assert.equal(complete.privateResponse, privateText);
      verify(await hydrateImplementation(await run(request), run));
      const drafts = await new ReplyStore(deps.binding, deps.sessionStorage).read();
      assert.equal(drafts.length, 1);
      assert.equal(drafts[0]!.privateText, privateText);
      assert.equal(drafts[0]!.publicText, undefined);
      const composed = await run(request);
      assert.ok('contextMaterials' in composed && composed.contextMaterials);
      assert.equal(composed.status, 'composition-ready');
      const page = { ...composed.contextMaterials.fields[0]!.request, privateText };
      await assert.rejects(run({ ...page, operation: 'publish' }), /reply-request-invalid/);
      await assert.rejects(run({ ...page, digest: '0'.repeat(64) }), /reply-request-invalid/);
      await call('candidate', { target: url, privateText, publicText: 'Verified progress.' });
      const saved = await new ReplyStore(deps.binding, deps.sessionStorage).read();
      assert.equal((await run(page)).status, 'material');
      assert.deepEqual(await new ReplyStore(deps.binding, deps.sessionStorage).read(), saved);
      assert.equal(writes, 0);
    });

    it(`should deliver status discussion references in ${runtime} without prefetching comments`, async () => {
      deps.binding.runtime = runtime;
      provider.listIssueComments = async () => {
        throw new Error('unexpected discussion prefetch');
      };
      const request = {
        action: 'reply',
        operation: 'context',
        purpose: 'status-update',
        target: url,
      };
      const run = (read: Record<string, unknown>) => feedbackReply(read, deps);
      const verify = (complete: Record<string, unknown>) => {
        assert.deepEqual((complete.publicContext as { discussion: unknown }).discussion, {
          source: url,
        });
        assert.equal('contextMaterials' in complete, false);
      };
      verify(await run(request));
      assert.deepEqual(await new ReplyStore(deps.binding, deps.sessionStorage).read(), []);
      assert.equal(writes, 0);
    });
  }

  function selection(value: object) {
    assert.ok('target' in value && typeof value.target === 'string');
    assert.ok('privateResponse' in value && typeof value.privateResponse === 'string');
    return { target: value.target, privateText: value.privateResponse };
  }
  type Selection = ReturnType<typeof selection>;
  function matches(draft: { target: string; privateText: string }, choice: Selection) {
    return (
      JSON.parse(draft.target).url === choice.target && draft.privateText === choice.privateText
    );
  }
  async function stored(choice: Selection) {
    const draft = (await new ReplyStore(deps.binding, deps.sessionStorage).read()).find((entry) =>
      matches(entry, choice),
    );
    assert.ok(draft);
    return draft;
  }
  async function candidate(target = url) {
    const composed = await call('compose', {
      target,
      privateText: 'Detailed supplied response.',
      outcome: 'No checks were run.',
    });
    assert.equal(composed.status, 'composition-ready');
    await call('candidate', {
      ...selection(composed),
      publicText: 'Here is the answer. No checks were run.',
    });
    return selection(composed);
  }
  for (const runtime of ['codex', 'openclaw'] as const) {
    it(`should identify candidate failures without changing the thrown error in ${runtime}`, async () => {
      deps.binding.runtime = runtime;
      const choice = await candidate();
      const error = new TypeError('SECRET token /private/path');
      deps.assertCurrent = async () => {
        throw error;
      };
      await assert.rejects(
        call('candidate', { ...choice, publicText: 'Replacement answer.' }),
        (caught) => {
          assert.equal(caught, error);
          assert.deepEqual(workflowFailure(caught, 'dispatch-operation-failed'), {
            code: 'dispatch-operation-failed',
            failureDiagnostic: { step: 'reply-candidate', category: 'type-error' },
          });
          return true;
        },
      );
      assert.equal(writes, 0);
    });
    it(`should select exact semantic reply drafts and reconcile uncertain publication in ${runtime}`, async () => {
      deps.binding.runtime = runtime;
      deps.defaultTarget = url;
      await call('compose', { privateText: 'First answer.' });
      await call('compose', { privateText: 'Second answer.' });
      await assert.rejects(
        call('candidate', { publicText: 'Ambiguous.' }),
        /draft-selection-required/,
      );
      await call('candidate', { privateText: 'Second answer.', publicText: 'Selected answer.' });
      await assert.rejects(call('publish', { target: url }), /draft-selection-required/);
      lost = hidden = true;
      await assert.rejects(call('publish', { publicText: 'Selected answer.' }), /transport lost/);
      assert.equal(writes, 1);
      deps.turnId = 'resumed-turn';
      deps.inputId = 'resumed-input';
      assert.equal(
        (await call('reconcile', { target: url, publicText: 'Selected answer.' })).status,
        'uncertain',
      );
      hidden = false;
      assert.equal(
        (await call('reconcile', { target: url, publicText: 'Selected answer.' })).status,
        'published',
      );
      assert.equal(writes, 1);
    });
  }
  it('allows unrelated reply drafts during selection but rejects a newly ambiguous input', async () => {
    const store = new ReplyStore(deps.binding, deps.sessionStorage);
    await call('compose', { target: url, privateText: 'First answer.' });
    const edit = () =>
      store.edit(
        async (drafts, save) => {
          const selected = drafts[0]!;
          await feedbackReply(
            {
              action: 'reply',
              operation: 'compose',
              target: url,
              privateText: 'Different answer.',
            },
            { ...deps, turnId: 'other', inputId: 'other' },
          );
          selected.publicText = 'First candidate.';
          await save();
        },
        { turnId: deps.turnId, inputId: deps.inputId },
      );
    await edit();
    await assert.rejects(
      store.edit(
        async (drafts, save) => {
          assert.equal(drafts.length, 1);
          await call('compose', { target: url, privateText: 'Ambiguous answer.' });
          drafts[0]!.publicText = 'Changed candidate.';
          await save();
        },
        { turnId: deps.turnId, inputId: deps.inputId },
      ),
      /reply-draft-conflict/,
    );
  });
  it('should reject a stale draft edit while a second connection publishes and records the receipt', async () => {
    const first = await sqliteAgentFixture(root, deps.binding.agentId);
    const second = await sqliteAgentFixture(root, deps.binding.agentId);
    deps.sessionStorage = first.agent;
    const draft = new ReplyStore(deps.binding, first.agent);
    await call('compose', { target: url, privateText: 'Original draft.' });
    const peer = (operation: string, extra: object) =>
      feedbackReply(
        { action: 'reply', operation, target: url, ...extra },
        { ...deps, sessionStorage: second.agent },
      );
    const create = provider.createIssueComment.bind(provider);
    provider.createIssueComment = async (...args) => {
      // A different draft can commit while the send is in progress.
      await peer('compose', { privateText: 'Other draft.' });
      return create(...args);
    };
    await draft.edit(async (drafts, save) => {
      const selected = drafts[0]!;
      await peer('candidate', { privateText: selected.privateText, publicText: 'Winning text.' });
      selected.publicText = 'Stale text.';
      await assert.rejects(save(), /reply-draft-conflict/);
      assert.equal((await peer('publish', { publicText: 'Winning text.' })).status, 'published');
      await assert.rejects(save(), /reply-draft-conflict/);
    });
    const current = await draft.read();
    assert.equal(current.length, 2);
    const winner = current.find((entry) => entry.privateText === 'Original draft.')!;
    assert.equal(winner.publicText, 'Winning text.');
    assert.equal(winner.receipt?.nodeId, 'C_published');
    assert.equal((await peer('reconcile', { publicText: 'Winning text.' })).status, 'published');
    assert.equal(writes, 1);
  });

  for (const runtime of ['codex', 'openclaw'] as const) {
    it(`should reserve one reply across competing sqlite chats and recover an uncertain send in ${runtime}`, async () => {
      const target = url + '#issuecomment-42';
      const args = { target, privateText: 'Detailed answer.' };
      const publicText = 'Answer to the question.';
      const peers: FeedbackReplyDependencies[] = [];
      for (const [i, agentId] of ['receiver', 'receiver', 'other', 'other'].entries()) {
        const { agent } = await sqliteAgentFixture(root, agentId);
        peers.push({
          ...deps,
          sessionStorage: agent,
          binding: { ...deps.binding, runtime, agentId, session: 'chat-' + i },
        });
      }
      const run = (peer: FeedbackReplyDependencies, operation: string, extra = {}) =>
        feedbackReply({ action: 'reply', operation, ...args, ...extra }, peer);
      for (const peer of peers) {
        await run(peer, 'compose');
        await run(peer, 'candidate', { publicText });
      }
      const find = provider.findOwnIssueComment;
      const start = Promise.withResolvers<void>();
      let arrived = 0;
      provider.findOwnIssueComment = async () => {
        if (++arrived === peers.length) start.resolve();
        await start.promise;
        return undefined;
      };
      lost = hidden = true;
      const results = await Promise.allSettled(peers.map((peer) => run(peer, 'publish')));
      assert.equal(writes, 1);
      assert.equal(
        results.filter(
          (result) => result.status === 'fulfilled' && result.value.status === 'uncertain',
        ).length,
        peers.length - 1,
      );
      assert.equal(
        results.filter(
          (result) => result.status === 'rejected' && /transport lost/.test(String(result.reason)),
        ).length,
        1,
      );
      provider.findOwnIssueComment = find;
      lost = false;
      // Reopen both databases. Every candidate can observe the original attempt, even
      // after its originating chat retires the local draft.
      for (const peer of peers) {
        peer.sessionStorage = (await sqliteAgentFixture(root, peer.binding.agentId)).agent;
        assert.equal((await run(peer, 'reconcile')).status, 'uncertain');
      }
      const winner = peers[results.findIndex((result) => result.status === 'rejected')]!;
      await new ReplyStore(winner.binding, winner.sessionStorage).edit(async (drafts, save) => {
        drafts.splice(0);
        await save();
      });
      const remaining = peers.filter((peer) => peer !== winner);
      for (const peer of remaining) assert.equal((await run(peer, 'publish')).status, 'uncertain');
      provider.getIssueComment = async () => {
        throw new Error('source deleted after the original send');
      };
      hidden = false;
      assert.ok(posted);
      const originalBody = posted.body;
      posted.body += 'edited after publication';
      await assert.rejects(run(remaining[0]!, 'reconcile'), {
        code: 'github-notification-publication-reconciliation-conflict',
      });
      posted.body = originalBody;
      for (const peer of remaining)
        assert.equal((await run(peer, 'reconcile')).status, 'published');
      assert.equal(writes, 1);
    });
  }

  it('should reconcile a sent reply after its source comment disappears', async () => {
    const reply = await candidate(`${url}#issuecomment-4`);
    lost = hidden = true;
    await assert.rejects(call('publish', { ...reply }), /transport lost/);
    provider.getIssueComment = async () => {
      throw new Error('source deleted');
    };
    hidden = false;
    assert.equal((await call('reconcile', { ...reply })).status, 'published');
    assert.equal(writes, 1);
  });

  const progressFact = {
    reference: 'commit:abc',
    text: 'The unit checks passed.',
  };
  async function updateContext(target = url) {
    const result = await call('context', { purpose: 'status-update', target });
    assert.ok('observation' in result && typeof result.observation === 'string');
    return result.observation;
  }
  async function updateCandidate(target = url) {
    const result = await call('compose', {
      purpose: 'status-update',
      target,
      privateText: 'Complete private answer.\nPreserve the caveats.',
      update: { facts: [progressFact] },
    });
    assert.ok('source' in result);
    assert.ok('kind' in result.source && result.source.kind === 'status-update');
    assert.ok('facts' in result.source);
    assert.deepEqual(
      result.source.facts.map(({ reference, text }) => ({ reference, text })),
      [progressFact],
    );
    assert.equal(result.source.destination, target.split('#')[0]);
    await call('candidate', {
      ...selection(result),
      publicText: 'Unit checks passed.\n\nNo installed checks ran.',
    });
    return selection(result);
  }

  for (const httpStatus of [401, 503]) {
    it(`should preserve the provider response and attempted write state after http ${httpStatus}`, async () => {
      const { agent } = await sqliteAgentFixture(root, deps.binding.agentId);
      deps.sessionStorage = agent;
      const reply = await updateCandidate();
      const api = new GitHubWorkEventApiClient({
        identity: provider.identity,
        async execute(argv) {
          assert.ok(argv.includes('POST') && argv.includes('/repos/owner/repo/issues/3/comments'));
          writes++;
          return {
            exitCode: 1,
            stdout: `HTTP/2 ${httpStatus}\n\n{}`,
            stderr: `gh: fixture failure (HTTP ${httpStatus})`,
            timedOut: false,
            truncated: false,
          };
        },
      });
      const comments = new GitHubIssueCommentClient(api, 1024);
      provider.createIssueComment = comments.createIssueComment.bind(comments);
      const result = await call('publish', reply);
      const expectedStatus = httpStatus === 401 ? 'failed' : 'uncertain';
      assert.equal(result.status, expectedStatus);
      assert.ok('code' in result && result.code === 'github-notification-request-failed');
      const [draft] = await new ReplyStore(deps.binding, agent).read();
      assert.ok(draft);
      assert.equal(draft.attempted, httpStatus !== 401);
      assert.equal(draft.receipt, undefined);
      assert.equal(await agent.hasReplyPublication(draft), httpStatus !== 401);
      assert.equal(writes, 1);
      assert.ok('providerDiagnostic' in result && result.providerDiagnostic);
      assert.equal(result.providerDiagnostic.httpStatus, httpStatus);
      assert.equal(
        result.providerDiagnostic.classification,
        httpStatus === 401 ? 'authentication' : 'transport',
      );
    });
  }

  function linkedPullRequest() {
    const pr = {
      ...intakeFixture().item,
      nodeId: 'PR_4',
      number: 4,
      itemType: 'pull-request' as const,
      pullRequest: {
        baseRef: 'main',
        headRef: 'topic',
        headSha: 'a'.repeat(40),
        baseRepositoryNodeId: 'R_repo',
        baseRepositoryDatabaseId: 10,
        draft: true,
        merged: false,
      },
    };
    const prUrl = 'https://github.com/owner/repo/pull/4';
    const originalItem = provider.getItem;
    provider.getItem = async (owner, name, number) =>
      number === 4 ? pr : originalItem(owner, name, number);
    return { item: pr, url: prUrl };
  }
  it('should start with the issue and select only an open linked pr for the default update destination', async () => {
    const read = () => call('context', { purpose: 'status-update', target: url });
    const noLink = await read();
    assert.ok('defaultDestination' in noLink && noLink.defaultDestination === url);
    const pr = linkedPullRequest();
    const mentioned = await read();
    assert.ok('defaultDestination' in mentioned && mentioned.defaultDestination === url);
    owners = [
      {
        id: 'a'.repeat(64),
        repository: 'owner/repo',
        number: 3,
        pullRequestNumber: 4,
        threadId: 'chat',
        incarnation: 'session',
        inactive: false,
      },
    ];
    const linked = await read();
    assert.ok('defaultDestination' in linked && linked.defaultDestination === pr.url);
    assert.equal(linked.destination, url);
    for (const merged of [false, true]) {
      pr.item.state = 'closed';
      pr.item.pullRequest.merged = merged;
      const closed = await read();
      assert.ok('defaultDestination' in closed && closed.defaultDestination === url);
    }
    assert.equal(writes, 0);
  });
  it('should ignore pr mentions while reading the actual retained link', async () => {
    const pr = linkedPullRequest();
    const originalItem = provider.getItem;
    provider.getItem = async (owner, name, number) => {
      if (number === 3) return originalItem(owner, name, number);
      if (number === 7) return { ...pr.item, number, nodeId: `PR_${number}` };
      throw new Error('unrelated pr unavailable');
    };
    provider.listIssueComments = async (_owner, _name, number) => {
      assert.equal(number, 3);
      return {
        comments: [
          {
            ...(await provider.getIssueComment('owner', 'repo', 3, 9)),
            body: [4, 5, 6]
              .map((value) => `https://github.com/owner/repo/pull/${value}`)
              .join('\n'),
          },
        ],
        truncated: false,
      };
    };
    const read = () => call('context', { purpose: 'status-update', target: url });
    const multiple = await read();
    assert.ok('defaultDestination' in multiple && multiple.defaultDestination === url);
    assert.ok('publicContext' in multiple && multiple.publicContext);
    assert.deepEqual(multiple.publicContext.pullRequests, []);
    owners = [
      {
        id: 'a'.repeat(64),
        repository: 'owner/repo',
        number: 3,
        pullRequestNumber: 7,
        threadId: 'chat',
        incarnation: 'session',
        inactive: false,
      },
    ];
    const retained = await read();
    assert.ok(
      'defaultDestination' in retained &&
        retained.defaultDestination === 'https://github.com/owner/repo/pull/7',
    );
    assert.ok('publicContext' in retained && retained.publicContext);
    assert.deepEqual(
      retained.publicContext.pullRequests.map(({ item }) => item.number),
      [7],
    );
    assert.equal(writes, 0);
  });
  it('should publish at the selected pr or explicit issue without rerouting either write', async () => {
    const pr = linkedPullRequest();
    const prReply = await updateCandidate(pr.url);
    const prResult = await call('publish', { ...prReply });
    assert.ok('url' in prResult && prResult.url === `${pr.url}#issuecomment-9`);
    assert.equal(postedNumber, 4);
    const issueReply = await updateCandidate(url);
    await call('publish', { ...issueReply });
    assert.equal(postedNumber, 3);
    assert.equal(writes, 2);
  });
  it('should publish current progress with discussion links without loading planning context', async () => {
    const pr = linkedPullRequest();
    provider.listIssueComments = async () => {
      throw new Error('unexpected discussion prefetch');
    };
    for (const target of [url, pr.url]) {
      const context = await call('context', { purpose: 'status-update', target });
      assert.ok('publicContext' in context && context.publicContext);
      assert.deepEqual(context.publicContext.discussion, { source: target });
      const reply = await updateCandidate(target);
      assert.equal((await call('publish', { ...reply })).status, 'published');
    }
    assert.equal(writes, 2);
  });
  it('should reconcile an uncertain pr update at its original destination after the pr closes', async () => {
    const pr = linkedPullRequest();
    owners = [
      {
        id: 'a'.repeat(64),
        repository: 'owner/repo',
        number: 3,
        pullRequestNumber: 4,
        threadId: 'chat',
        incarnation: 'session',
        inactive: false,
      },
    ];
    const reply = await updateCandidate(pr.url);
    lost = true;
    assert.equal((await call('publish', { ...reply })).status, 'uncertain');
    pr.item.state = 'closed';
    pr.item.pullRequest.merged = true;
    const issueContext = await call('context', { purpose: 'status-update', target: url });
    assert.equal(issueContext.status, 'status-update-context');
    assert.ok('pendingUpdates' in issueContext);
    assert.deepEqual(issueContext.pendingUpdates, [
      { id: (await stored(reply)).id, destination: pr.url },
    ]);
    const recovered = await call('reconcile', { ...reply });
    assert.ok('url' in recovered && recovered.url === `${pr.url}#issuecomment-9`);
    assert.equal(postedNumber, 4);
    assert.equal(writes, 1);
  });
  it('should compose a fresh pr comment instead of returning the original delivery card', async () => {
    const pr = linkedPullRequest();
    owners = [
      {
        id: 'a'.repeat(64),
        repository: 'owner/repo',
        number: 3,
        pullRequestNumber: 4,
        threadId: 'chat',
        incarnation: 'session',
        inactive: false,
        ...{ delivery: { announcement: { receipt: { nodeId: 'existing' } } } },
      },
    ];
    deps.manifest.github = {
      notifications: {
        ...intakeFixture().policy,
        issueAssignment: {
          allowed: [],
          mode: 'plan',
          feedback: {
            inherit: true,
            allowed: [],
            skill: 'agent:voice-reply',
            guidance: 'Keep the agent voice.',
          },
        },
        reviewRequest: {
          allowed: [],
          feedback: {
            inherit: true,
            allowed: [],
            skill: 'other:reply',
          },
        },
      },
    } as AgentManifest['github'];
    const before = structuredClone(owners);
    const update = await call('compose', {
      purpose: 'status-update',
      target: pr.url,
      privateText: 'Verified progress.',
      update: { facts: [progressFact] },
    });
    assert.ok('selection' in update && update.selection);
    assert.equal(update.selection.requestedSkill, 'agent:voice-reply');
    assert.equal(update.selection.guidance?.content, 'Keep the agent voice.');
    const reply = await candidate(pr.url);
    assert.equal((await call('publish', { ...reply })).status, 'published');
    assert.equal(postedNumber, 4);
    assert.deepEqual(owners, before);
  });
  it('should return current public and retained facts before selecting a status composer and no-op without a draft', async () => {
    await updateContext();
    assert.equal(selections, 0);
    const result = await call('compose', {
      purpose: 'status-update',
      target: url,
      privateText: 'Already current.',
      update: { facts: [] },
    });
    assert.equal(result.status, 'already-current');
    assert.equal(selections, 0);
    assert.equal(writes, 0);
    assert.deepEqual(await new ReplyStore(deps.binding, deps.sessionStorage).read(), []);
  });
  for (const runtime of ['codex', 'openclaw'] as const) {
    it(`should recover a revised status candidate and publish only the selected draft in ${runtime}`, async () => {
      deps.binding.runtime = runtime;
      const earlier = await call('compose', {
        target: url,
        purpose: 'status-update',
        privateText: 'Earlier findings.',
        update: { facts: [progressFact] },
      });
      await call('candidate', { ...selection(earlier), publicText: 'Earlier public findings.' });
      const revised = await call('compose', {
        target: url,
        purpose: 'status-update',
        privateText: 'Revised findings with the remaining gap.',
        update: {
          facts: [
            { reference: 'commit:def', text: 'A remaining configuration handoff needs repair.' },
          ],
        },
      });
      const publicText = 'The first pass is complete; configuration handoff remains.';
      await assert.rejects(call('candidate', { target: url, publicText }), (error) => {
        assert.ok(error instanceof WorkflowRequestError);
        assert.equal(openClawDispatchFailureCode(error), 'reply-draft-selection-required');
        assert.match(error.recovery.instruction, /privateText/);
        assert.ok(!error.recovery.instruction.includes('Earlier findings.'));
        return true;
      });
      assert.equal(writes, 0);
      await call('candidate', { ...selection(revised), publicText });
      assert.equal((await call('publish', { target: url, publicText })).status, 'published');
      assert.equal((await call('reconcile', { target: url, publicText })).status, 'published');
      assert.equal(writes, 1);
      assert.ok(posted?.body.startsWith(publicText));
      assert.equal((await stored(selection(earlier))).attempted, undefined);
    });
  }

  it('should publish a source-less status update once and retain composition facts without echoing them', async () => {
    const reply = await updateCandidate();
    deps.turnId = 'later';
    deps.inputId = 'later-input';
    const done = await call('publish', { ...reply });
    assert.equal(done.status, 'published');
    assert.ok(posted?.body.startsWith('Unit checks passed.\n\nNo installed checks ran.'));
    assert.ok(posted?.body.includes(':status-update:'));
    assert.ok(!posted?.body.includes('@author'));
    assert.ok(
      'presentation' in done &&
        !done.presentation?.includes('Complete private answer.\nPreserve the caveats.'),
    );
    assert.equal(
      (await stored(reply)).privateText,
      'Complete private answer.\nPreserve the caveats.',
    );
    assert.ok(
      'presentation' in done &&
        done.presentation?.includes('> Unit checks passed.\n>\n> No installed checks ran.'),
    );
    assert.ok('url' in done && done.url === `${url}#issuecomment-9`);
    assert.ok(
      'presentation' in done &&
        done.presentation?.includes(`https://github.com/${provider.identity.login}`),
    );
    const again = await call('compose', {
      purpose: 'status-update',
      target: url,
      privateText: 'Reworded private response.',
      update: { facts: [progressFact] },
    });
    assert.equal(again.status, 'already-current');
    await call('reconcile', { ...reply });
    assert.equal(writes, 1);
    assert.equal(selections, 1);
  });
  it('should keep completed and uncertain receipts usable after more than forty distinct drafts', async () => {
    const completed = await updateCandidate();
    await call('publish', { ...completed });
    const completedComment = posted;
    for (let index = 0; index < 40; index++) {
      const next = await call('compose', {
        target: url,
        privateText: `Distinct progress ${index}.`,
      });
      assert.equal(next.status, 'composition-ready');
    }
    const uncertain = await candidate();
    assert.equal(uncertain.target, url);
    lost = true;
    await assert.rejects(call('publish', { ...uncertain }), /transport lost/);
    assert.equal((await call('reconcile', { ...uncertain })).status, 'published');
    posted = completedComment;
    assert.equal((await call('reconcile', { ...completed })).status, 'published');
    assert.equal(writes, 2);
  });
  for (const runtime of ['codex', 'openclaw'] as const) {
    it(`should reconcile without a recorded update attempt in ${runtime}`, async () => {
      deps.binding.runtime = runtime;
      const target = { purpose: 'status-update', target: url };
      const beforeDraft = await call('reconcile', target);
      const reply = await updateCandidate();
      const original = await stored(reply);
      const withDraft = await call('reconcile', reply);
      for (const result of [beforeDraft, withDraft]) {
        assert.equal(result.status, 'no-attempt-recorded');
        assert.deepEqual(taskResponseOutput(result), []);
      }
      assert.deepEqual(await stored(reply), original);
      assert.equal(writes, 0);
    });
  }

  it('should show one comment-specific error for a confirmed rejection', async () => {
    const reply = await updateCandidate();
    provider.createIssueComment = async () => {
      writes++;
      throw Object.assign(new Error('github-request'), {
        providerDiagnostic: {
          provider: 'github',
          operation: 'create-issue-comment',
          classification: 'permission',
          httpStatus: 403,
        },
      });
    };
    const failed = await call('publish', reply);
    assert.equal(failed.status, 'failed');
    assert.equal((await stored(reply)).attempted, false);
    const reconcile = await call('reconcile', reply);
    assert.equal(reconcile.status, 'no-attempt-recorded');
    const response = await taskResponse(deps.binding.runtime, [], async function* () {
      yield failed;
      yield reconcile;
    });
    assert.equal(response.presentation.match(/❌/gu)?.length, 1);
    assert.match(response.presentation, /TASK UPDATE FAILED/u);
    assert.doesNotMatch(response.presentation, /⚠️|workflow could not continue/iu);
    assert.equal(writes, 1);
  });

  it('should expose an uncertain update independently and reconcile without another composer or create', async () => {
    const reply = await updateCandidate();
    lost = true;
    const lostResult = await call('publish', { ...reply });
    assert.equal(lostResult.status, 'uncertain');
    hidden = true;
    const pending = await call('context', { purpose: 'status-update', target: url });
    assert.equal(pending.status, 'status-update-context');
    assert.ok('pendingUpdates' in pending);
    assert.deepEqual(pending.pendingUpdates, [{ id: (await stored(reply)).id, destination: url }]);
    const uncertain = await call('reconcile', { ...reply });
    assert.equal(uncertain.status, 'uncertain');
    assert.ok('presentation' in uncertain && !uncertain.presentation?.includes('#issuecomment-9'));
    const response = await taskResponse(deps.binding.runtime, [], async function* () {
      yield lostResult;
      yield uncertain;
    });
    assert.equal(response.presentation.match(/⚠️/gu)?.length, 1);
    assert.match(response.presentation, /TASK UPDATE UNCONFIRMED/u);
    assert.doesNotMatch(response.presentation, /❌/u);
    hidden = false;
    await call('reconcile', { ...reply });
    assert.equal(writes, 1);
    assert.equal(selections, 1);
  });
  it('should permit new material facts while preserving an uncertain earlier update', async () => {
    const reply = await updateCandidate();
    lost = true;
    await call('publish', { ...reply });
    const firstComment = posted;
    const overlapping = await call('compose', {
      purpose: 'status-update',
      target: url,
      privateText: 'Same evidence.',
      update: { facts: [progressFact] },
    });
    assert.equal(overlapping.status, 'reply-reconciliation-required');
    assert.ok('id' in overlapping && overlapping.id === (await stored(reply)).id);
    const next = await call('compose', {
      purpose: 'status-update',
      target: url,
      privateText: 'The revised plan is ready.',
      update: {
        facts: [
          {
            reference: 'chat:decision',
            text: 'The revised plan removes the extra step.',
          },
        ],
      },
    });
    assert.ok(next.status === 'composition-ready');
    await call('candidate', {
      ...selection(next),
      publicText: 'The revised plan removes the extra step.',
    });
    lost = false;
    assert.equal((await call('publish', { ...selection(next) })).status, 'published');
    posted = firstComment;
    assert.equal((await call('reconcile', { ...reply })).status, 'published');
    assert.equal(writes, 2);
  });
  it('should coalesce published facts and preserve an issue attempt after the linked pr opens', async () => {
    owners = [
      {
        id: 'a'.repeat(64),
        repository: 'owner/repo',
        number: 3,
        threadId: 'chat',
        incarnation: 'session',
        inactive: false,
      },
    ];
    const reply = await updateCandidate();
    lost = true;
    await call('publish', { ...reply });
    const pr = linkedPullRequest();
    owners[0]!.pullRequestNumber = 4;
    const overlap = await call('compose', {
      purpose: 'status-update',
      target: pr.url,
      privateText: 'Reworded progress.',
      update: { facts: [progressFact] },
    });
    assert.equal(overlap.status, 'reply-reconciliation-required');
    assert.ok('destination' in overlap && overlap.destination === url);
    await call('reconcile', { ...reply });
    const fresh = {
      reference: 'commit:def',
      text: 'The follow-up fix is delivered.',
    };
    const next = await call('compose', {
      purpose: 'status-update',
      target: pr.url,
      privateText: 'Checks and follow-up delivery.',
      update: { facts: [progressFact, fresh] },
    });
    assert.ok('source' in next && 'facts' in next.source);
    assert.deepEqual(
      next.source.facts.map(({ reference, text }) => ({ reference, text })),
      [fresh],
    );
    assert.equal(writes, 1);
  });
  it('should leave discussion comparison to native reads without blocking an authorized update', async () => {
    const reply = await updateCandidate();
    provider.listIssueComments = async () => {
      throw new Error('discussion belongs to native reads');
    };
    assert.equal((await call('publish', { ...reply })).status, 'published');
    assert.equal(writes, 1);
  });
  it('should refresh a changed pr snapshot while retaining the unattempted fact identity', async () => {
    const pr = linkedPullRequest();
    const reply = await updateCandidate(pr.url);
    pr.item.pullRequest.headSha = 'b'.repeat(40);
    const stale = await call('publish', { ...reply });
    assert.equal(stale.status, 'blocked');
    assert.ok('code' in stale && stale.code === 'status-update-observation-changed');
    assert.deepEqual(await updateCandidate(pr.url), reply);
    assert.equal((await call('publish', { ...reply })).status, 'published');
    assert.equal(writes, 1);
    assert.equal(selections, 2);
  });
  it('should keep task history out of drafts and reconcile an older attempt after history grows', async () => {
    owners = [
      {
        id: 'a'.repeat(64),
        repository: 'owner/repo',
        number: 3,
        threadId: 'chat',
        incarnation: 'session',
        inactive: false,
        events: Array.from({ length: 9 }, (_, index) => ({
          id: index.toString(16).padStart(64, '0'),
          sourceId: `C_${index}`,
          number: 3,
          nodeId: 'I_issue',
          itemType: 'issue' as const,
          source: '{}',
          revision: 'b'.repeat(64),
          createdAt: index,
          phase: 'delivered' as const,
        })),
      },
    ];
    const reply = await updateCandidate();
    const store = new ReplyStore(deps.binding, deps.sessionStorage);
    const stored = () => store.edit(async (drafts) => structuredClone(drafts[0]!));
    assert.equal((await stored()).ownerId, owners[0]!.id);
    await store.edit(async (drafts, save) => {
      drafts[0]!.update!.observation = 'f'.repeat(64);
      await save();
    });
    assert.deepEqual(await updateCandidate(), reply);
    lost = true;
    assert.equal((await call('publish', { ...reply })).status, 'uncertain');
    const attempted = await stored();
    owners[0]!.events!.push({ ...owners[0]!.events![0]!, id: 'd'.repeat(64) });
    const pending = await call('context', { purpose: 'status-update', target: url });
    assert.equal(pending.status, 'status-update-context');
    assert.ok(
      'pendingUpdates' in pending &&
        pending.pendingUpdates?.some((entry) => entry.id === attempted.id),
    );
    const refused = await call('compose', {
      ...reply,
      purpose: 'status-update',
      privateText: 'Replacement text.',
      update: { facts: [progressFact] },
    });
    assert.equal(refused.status, 'reply-reconciliation-required');
    assert.deepEqual(await stored(), attempted);
    assert.equal((await call('reconcile', { ...reply })).status, 'published');
    assert.equal((await stored()).ownerId, attempted.ownerId);
    assert.equal((await stored()).publicText, attempted.publicText);
    assert.equal(writes, 1);
  });
  it('should reject invalid fact identities without fetching discussion', async () => {
    await updateContext();
    for (const facts of [[{ ...progressFact, reference: ' ' }], [progressFact, progressFact]])
      await assert.rejects(
        call('compose', {
          purpose: 'status-update',
          target: url,
          privateText: 'Progress.',
          update: { facts },
        }),
        /status-update-facts-invalid/,
      );
    provider.listIssueComments = async () => {
      throw new Error('provider unavailable');
    };
    assert.equal(typeof (await updateContext()), 'string');
    assert.equal(selections, 0);
    assert.equal(writes, 0);
  });
  it('should keep status updates independent of pending summaries and announcements', async () => {
    owners = [
      {
        id: 'a'.repeat(64),
        repository: 'owner/repo',
        number: 3,
        threadId: 'chat',
        incarnation: 'session',
        inactive: false,
        ...{
          summary: { attempt: 'uncertain-summary' },
          delivery: { announcement: { attempted: true } },
        },
      },
    ];
    const before = structuredClone(owners);
    const context = await call('context', { purpose: 'status-update', target: url });
    assert.ok('entry' in context && context.entry === 'managed');
    assert.equal(selections, 0);
    await updateCandidate();
    assert.equal(selections, 1);
    assert.deepEqual(owners, before);
    owners[0]!.inactive = true;
    await assert.rejects(updateContext(), /reply-managed-context-invalid/);
    assert.equal(writes, 0);
  });
  it('should include verified linked pr facts and withhold a candidate after the linked head changes', async () => {
    owners = [
      {
        id: 'a'.repeat(64),
        repository: 'owner/repo',
        number: 3,
        pullRequestNumber: 4,
        threadId: 'chat',
        incarnation: 'session',
        inactive: false,
      },
    ];
    const originalItem = provider.getItem;
    let head = 'a'.repeat(40);
    provider.getItem = async (owner, name, number) =>
      number === 3
        ? originalItem(owner, name, number)
        : {
            ...intakeFixture().item,
            number,
            itemType: 'pull-request',
            pullRequest: {
              baseRef: 'main',
              headRef: 'topic',
              headSha: head,
              baseRepositoryNodeId: 'R_repo',
              baseRepositoryDatabaseId: 10,
              draft: true,
              merged: false,
            },
          };
    const read = await call('context', { purpose: 'status-update', target: url });
    assert.ok('publicContext' in read && read.publicContext);
    assert.equal(read.publicContext.pullRequests.length, 1);
    assert.equal(read.publicContext.pullRequests[0]!.item.pullRequest.headSha, head);
    const reply = await updateCandidate();
    head = 'b'.repeat(40);
    const result = await call('publish', { ...reply });
    assert.equal(result.status, 'blocked');
    assert.ok('code' in result && result.code === 'status-update-observation-changed');
    assert.equal(writes, 0);
    assert.deepEqual(await updateCandidate(), reply);
    assert.equal((await call('publish', { ...reply })).status, 'published');
    assert.equal(writes, 1);
  });
  async function nativeFeedback(number = 42) {
    const source = await provider.getIssueComment('owner', 'repo', 3, number);
    const revision = feedbackRevision(source);
    deps.feedback = {
      ownerId: 'a'.repeat(64),
      eventId: String(number).padStart(64, 'b'),
      revision,
      source: JSON.stringify(source),
      number: 3,
      nodeId: 'I_issue',
      itemType: 'issue',
    };
    deps.authorizeFeedback = async (reference, target) => {
      assert.equal(reference.eventId, deps.feedback!.eventId);
      if (target.source?.nodeId !== source.nodeId || target.revision !== revision)
        throw new Error('feedback-source-changed');
    };
    return url + '#issuecomment-' + number;
  }
  for (const runtime of ['codex', 'openclaw'] as const)
    it(`should supply the same-issue announcement without suppressing distinct answers in ${runtime}`, async () => {
      deps.binding.runtime = runtime;
      const target = await nativeFeedback();
      const announcement = {
        destination: url,
        url: url + '#issuecomment-8',
      };
      owners = [
        {
          id: deps.feedback!.ownerId,
          threadId: 'chat',
          incarnation: 'session',
          inactive: false,
          repository: 'owner/repo',
          number: 3,
          announcement,
        },
      ];
      const composed = await call('compose', {
        target,
        privateText:
          'The announcement covered completion, but the author also asked about a limitation.',
      });
      assert.ok('verifiedOutcome' in composed && composed.verifiedOutcome && 'target' in composed);
      assert.deepEqual(composed.verifiedOutcome.announcement, announcement);
      assert.equal(writes, 0);
      await call('candidate', {
        ...selection(composed),
        publicText: 'The requested limitation: this has not been verified in a live runtime.',
      });
      const done = await call('publish', { ...selection(composed) });
      assert.equal(done.status, 'published');
      assert.equal(writes, 1);
      assert.equal(postedNumber, 3);
      assert.ok(posted!.body.includes('@author'));
      assert.equal(owners[0]!.announcement, announcement);
    });
  for (const runtime of ['codex', 'openclaw'] as const)
    it(`should reply once to verified choices despite blocked implementation in ${runtime}`, async () => {
      deps.binding.runtime = runtime;
      deps.manifest.debug = true;
      const target = await nativeFeedback();
      owners = [
        {
          id: deps.feedback!.ownerId,
          threadId: 'chat',
          incarnation: 'session',
          inactive: false,
          repository: 'owner/repo',
          number: 3,
        },
      ];
      const before = structuredClone(owners);
      const privateText =
        'Both choices are known. Native continuation failed before any poem was written.';
      const status = await call('context', { target: url, purpose: 'status-update' });
      assert.equal(status.status, 'status-update-context');
      await assert.rejects(
        call('compose', { target: url + '#issuecomment-999', privateText }),
        /reply-feedback-target-mismatch/,
      );
      const composed = await call('compose', { target: url, privateText });
      assert.equal(composed.status, 'composition-ready');
      assert.ok('target' in composed);
      await call('candidate', {
        ...selection(composed),
        publicText:
          'Haiku about overengineering confirmed. A continuation error currently prevents writing it.',
      });
      const done = await call('publish', { ...selection(composed) });
      assert.equal(done.status, 'published');
      assert.ok('presentation' in done && typeof done.presentation === 'string');
      assert.ok(!done.presentation.includes('> A question.'));
      assert.ok(!done.presentation.includes('[Comment ↗](' + target + ')'));
      assert.equal(
        deps.feedback!.source,
        JSON.stringify(await provider.getIssueComment('owner', 'repo', 3, 42)),
      );
      assert.ok(done.presentation.includes(privateText));
      assert.ok(
        done.presentation.includes(
          '> [@author](https://github.com/author)\n>\n> Haiku about overengineering confirmed.',
        ),
      );
      assert.ok(done.presentation.includes('[Reply ↗](' + url + '#issuecomment-9)'));
      assert.ok(!done.presentation.includes('Feedback reply instructions'));
      assert.ok(!posted!.body.includes(privateText));
      assert.ok(!posted!.body.includes('DEBUG'));
      deps.manifest.debug = false;
      const recovered = await call('reconcile', { ...selection(composed) });
      assert.equal(recovered.status, 'published');
      assert.ok('presentation' in recovered && typeof recovered.presentation === 'string');
      assert.ok(!recovered.presentation.includes('DEBUG'));
      assert.equal(writes, 1);
      assert.deepEqual(owners, before);
    });
  for (const runtime of ['codex', 'openclaw'] as const)
    it(`should display one answer while retaining its native source and publication receipt in ${runtime}`, async () => {
      deps.binding.runtime = runtime;
      const target = await nativeFeedback();
      const source = deps.feedback!.source;
      const text = 'The supplied choices are sufficient.';
      const composed = await call('compose', { target, privateText: text });
      assert.equal(composed.status, 'composition-ready');
      await call('candidate', { ...selection(composed), publicText: text });
      const done = await call('publish', { ...selection(composed) });
      assert.equal(done.status, 'published');
      assert.ok('presentation' in done && typeof done.presentation === 'string');
      assert.equal(done.presentation.split(text).length - 1, 1);
      assert.ok(done.presentation.startsWith('> [@author](https://github.com/author)'));
      assert.ok(posted!.body.startsWith('@author\n\n' + text));
      assert.ok(!posted!.body.includes('[@author]'));
      assert.ok(!done.presentation.includes('[Comment ↗]'));
      assert.ok(done.presentation.includes('[Reply ↗](' + url + '#issuecomment-9)'));
      assert.equal(deps.feedback!.source, source);
      assert.equal((await call('reconcile', { ...selection(composed) })).status, 'published');
      assert.equal(writes, 1);
    });
  it('should keep a native reply independent of evolving issue outcomes without progress comparison', async () => {
    const target = await nativeFeedback();
    owners = [
      {
        id: deps.feedback!.ownerId,
        threadId: 'chat',
        incarnation: 'session',
        inactive: false,
        repository: 'owner/repo',
        number: 3,
      },
    ];
    const reply = await candidate(target);
    assert.equal((await call('publish', { ...reply })).status, 'published');
    const repeated = await call('compose', {
      target,
      privateText: 'Different wording for the same source.',
    });
    assert.equal(repeated.status, 'reply-reconciliation-required');
    assert.equal('id' in repeated && repeated.id, (await stored(reply)).id);
    assert.equal(writes, 1);
    assert.equal(selections, 1);
  });
  it('should recheck native source authority before writing while keeping uncertain reply recovery independent', async () => {
    const target = await nativeFeedback();
    const reply = await candidate(target);
    const authorize = deps.authorizeFeedback!;
    deps.authorizeFeedback = async () => {
      throw new Error('feedback-not-approved');
    };
    await assert.rejects(call('publish', { ...reply }), /feedback-not-approved/);
    assert.equal(writes, 0);
    deps.authorizeFeedback = authorize;
    lost = hidden = true;
    await assert.rejects(call('publish', { ...reply }));
    deps.authorizeFeedback = async () => {
      throw new Error('feedback-not-approved');
    };
    hidden = false;
    assert.equal((await call('reconcile', { ...reply })).status, 'published');
    assert.equal(writes, 1);
  });
  it('should identify an uncertain native reply during discovery without posting or repeating work', async () => {
    const { agent } = await sqliteAgentFixture(root, deps.binding.agentId);
    deps.sessionStorage = agent;
    const reply = await candidate(await nativeFeedback());
    lost = hidden = true;
    await assert.rejects(call('publish', { ...reply }));
    hidden = false;
    assert.deepEqual(
      await replyOwnPublications({
        sessionStorage: deps.sessionStorage,
        binding: deps.binding,
        client: provider,
        replies: provider.replies,
      }),
      ['C_published'],
    );
    assert.equal(writes, 1);
    assert.equal(selections, 1);
  });
  for (const facts of [[progressFact], []])
    it(`should answer a native status question with ${facts.length} new facts at its original source`, async () => {
      const target = await nativeFeedback();
      linkedPullRequest();
      owners = [
        {
          id: deps.feedback!.ownerId,
          repository: 'owner/repo',
          number: 3,
          pullRequestNumber: 4,
          threadId: 'chat',
          incarnation: 'session',
          inactive: false,
        },
      ];
      const read = await call('context', { purpose: 'status-update', target });
      assert.ok('observation' in read);
      assert.equal('defaultDestination' in read && read.defaultDestination, target);
      const composed = await call('compose', {
        purpose: 'status-update',
        target,
        privateText: 'The checks passed; no further progress.',
        update: { facts },
      });
      assert.equal(composed.status, 'composition-ready');
      assert.ok('source' in composed);
      assert.equal('request' in composed.source && composed.source.request?.databaseId, 42);
      await call('candidate', {
        ...selection(composed),
        publicText: 'The checks passed; no further progress.',
      });
      lost = hidden = true;
      assert.equal((await call('publish', { ...selection(composed) })).status, 'uncertain');
      hidden = false;
      assert.equal((await call('reconcile', { ...selection(composed) })).status, 'published');
      assert.equal(postedNumber, 3);
      assert.ok(posted?.body.includes('@author'));
      assert.equal(
        (await call('compose', { target, privateText: 'Reply again.' })).status,
        'reply-reconciliation-required',
      );
      const repeated = await call('compose', {
        purpose: 'status-update',
        target,
        privateText: 'New wording.',
        update: { facts: [progressFact] },
      });
      assert.equal(repeated.status, 'reply-reconciliation-required');
      assert.equal('id' in repeated && repeated.id, (await stored(selection(composed))).id);
      assert.equal(writes, 1);
      assert.equal(selections, 1);
    });
  it('should allow the same progress facts to answer separate native questions', async () => {
    const target = await nativeFeedback();
    const reply = await updateCandidate(target);
    await call('publish', { ...reply });
    const next = await updateCandidate(await nativeFeedback(43));
    assert.notDeepEqual(next, reply);
    await call('publish', { ...next });
    assert.equal(writes, 2);
  });
  it('should keep native self feedback private for replies and status updates', async () => {
    const target = await nativeFeedback();
    const original = provider.getIssueComment;
    provider.getIssueComment = async (...args) => ({
      ...(await original(...args)),
      author: provider.identity,
    });
    await assert.rejects(
      call('compose', { target, privateText: 'Self answer.' }),
      /feedback-self-publication-denied/,
    );
    await assert.rejects(
      call('context', { target, purpose: 'status-update' }),
      /feedback-self-publication-denied/,
    );
    assert.equal(writes, 0);
    assert.equal(selections, 0);
  });
  it('should prepare the default context without automation and reuse its draft without another selection', async () => {
    const reply = await candidate();
    assert.equal(writes, 0);
    deps.turnId = 'later-turn';
    deps.inputId = 'later-input';
    const again = await call('compose', {
      target: url,
      privateText: 'Detailed supplied response.',
      outcome: 'No checks were run.',
    });
    assert.equal(again.status, 'candidate-recorded');
    assert.ok('id' in again && again.id === (await stored(reply)).id);
    assert.equal(selections, 1);
    assert.equal(writes, 0);
    const done = await call('publish', { ...reply });
    assert.equal(done.status, 'published');
    assert.ok(posted?.body.includes('manual-response:'));
    assert.ok(!posted?.body.includes('@author'));
    await call('reconcile', { ...reply });
    assert.equal(writes, 1);
  });
  for (const runtime of ['codex', 'openclaw'] as const) {
    for (const [text, expected] of [
      ['Checked, @AUTHOR.', 'Checked, @AUTHOR.'],
      ['Checked the flow.', '@author\n\nChecked the flow.'],
    ]) {
      it(`should attribute ${JSON.stringify(text).toLowerCase()} without rewriting prose in ${runtime}`, async () => {
        deps.binding.runtime = runtime;
        const composed = await call('compose', {
          target: `${url}#issuecomment-42`,
          privateText: 'Supplied answer.',
        });
        await call('candidate', { ...selection(composed), publicText: text });
        assert.equal((await call('publish', selection(composed))).status, 'published');
        assert.ok(posted!.body.startsWith(`${expected}\n\n<!-- agent-system-github-publication:`));
        assert.equal((await call('reconcile', selection(composed))).status, 'published');
        assert.equal(writes, 1);
      });
    }
  }

  it('should retain real comment attribution and reject binding overrides and substituted destinations', async () => {
    const composed = await call('compose', {
      target: `${url}#issuecomment-42`,
      privateText: 'Supplied answer.',
    });
    assert.ok('factsProvenance' in composed);
    assert.equal(composed.factsProvenance, 'operator-supplied');
    assert.ok('verifiedOutcome' in composed && !('assessment' in (composed.verifiedOutcome ?? {})));
    await assert.rejects(
      call('candidate', { ...selection(composed), digest: '0'.repeat(64), publicText: 'Answer.' }),
      /reply-request-invalid/,
    );
    await call('candidate', { ...selection(composed), publicText: 'Answer.' });
    await assert.rejects(
      call('publish', { ...selection(composed), target: 'https://github.com/owner/repo/issues/4' }),
      /reply-target-diverged|reply-source-changed|reply-draft-required/,
    );
    await call('publish', { ...selection(composed) });
    assert.ok(posted!.body.startsWith('@author\n\nAnswer.'));
    assert.ok(posted!.body.includes('github-reply:'));
    assert.equal(selections, 1);
  });
  it('should stop after an uncertain write and reconcile original text without another create', async () => {
    const reply = await candidate();
    lost = hidden = true;
    await assert.rejects(call('publish', { ...reply }), /transport lost/);
    assert.equal((await call('reconcile', { ...reply })).status, 'uncertain');
    await assert.rejects(
      call('candidate', { ...reply, publicText: 'Different answer.' }),
      /already-attempted/,
    );
    hidden = false;
    await writeFile(join(root, 'SKILL.md'), '# newer composer');
    assert.equal((await call('reconcile', { ...reply })).status, 'published');
    assert.equal(writes, 1);
    assert.equal(selections, 1);
  });
  it('should reconcile an original comment attempt after the source is edited without recomposing', async () => {
    const reply = await candidate(`${url}#issuecomment-42`);
    lost = true;
    await assert.rejects(call('publish', { ...reply }), /transport lost/);
    const read = provider.getIssueComment;
    provider.getIssueComment = async (...args) => ({
      ...(await read(...args)),
      body: 'A later edit.',
    });
    assert.equal((await call('reconcile', { ...reply })).status, 'published');
    assert.equal(writes, 1);
    assert.equal(selections, 1);
  });
  it('should keep admission-only and unrelated workflow edits out of the pinned composition inputs', async () => {
    const reply = await candidate();
    deps.manifest.github = {
      notifications: {
        ...intakeFixture().policy,
        issueAssignment: {
          mode: 'work',
          allowed: [],
          feedback: { inherit: false, allowed: [{ login: 'other', nodeId: 'U_other' }] },
        },
      },
    } as AgentManifest['github'];
    assert.equal((await call('publish', { ...reply })).status, 'published');
    assert.equal(selections, 1);
    assert.equal(writes, 1);
  });
  it('should publish a pinned candidate after composer changes without rediscovery', async () => {
    const reply = await candidate();
    await writeFile(join(root, 'SKILL.md'), '# changed');
    await rm(join(root, 'SKILL.md'));
    deps.resolveSkill = async () => {
      throw new Error('composer unavailable');
    };
    assert.equal((await call('publish', { ...reply })).status, 'published');
    assert.equal(selections, 1);
    assert.equal(writes, 1);
  });
  it('should still require composition after explicit reply configuration changes', async () => {
    const reply = await candidate();
    deps.manifest.github = {
      username: 'receiver',
      notifications: {
        ...intakeFixture().policy,
        issueAssignment: {
          allowed: [],
          mode: 'plan',
          feedback: { inherit: true, allowed: [], guidance: { file: 'missing.md' } },
        },
      },
    } as AgentManifest['github'];
    await assert.rejects(call('publish', { ...reply }), /reply-selection-changed/);
    await assert.rejects(call('compose', { ...reply }), /guidance-unreadable/);
    assert.equal(writes, 0);
  });
  it('should share default and custom inline or file guidance across both workflow kinds', async () => {
    await writeFile(join(root, 'guidance.md'), 'Preserve caveats.\nExplain the outcome.');
    for (const workflow of ['issueAssignment', 'reviewRequest'] as const) {
      for (const configuration of [
        {},
        { skill: 'custom:reply' },
        { guidance: 'Inline guidance.\nPreserve uncertainty.' },
        { skill: 'custom:reply', guidance: 'Inline guidance.\nPreserve uncertainty.' },
        { guidance: { file: 'guidance.md' } },
        { skill: 'custom:reply', guidance: { file: 'guidance.md' } },
      ]) {
        const policy = intakeFixture().policy;
        if (workflow === 'issueAssignment')
          policy.issueAssignment = {
            allowed: [],
            mode: 'plan',
            feedback: { inherit: true, allowed: [], ...configuration },
          };
        else
          policy.reviewRequest = {
            allowed: [],
            feedback: { inherit: true, allowed: [], ...configuration },
          };
        deps.manifest.github = { notifications: policy } as AgentManifest['github'];
        if (workflow === 'reviewRequest')
          provider.getItem = async () => ({
            ...intakeFixture().item,
            itemType: 'pull-request',
            pullRequest: {
              baseRef: 'main',
              headRef: 'topic',
              headSha: 'a'.repeat(40),
              baseRepositoryNodeId: 'R_repo',
              baseRepositoryDatabaseId: 10,
              draft: true,
              merged: false,
            },
          });
        const target = workflow === 'issueAssignment' ? url : url.replace('/issues/', '/pull/');
        const result = await call('compose', {
          target,
          privateText: JSON.stringify(configuration),
          purpose: 'status-update',
          update: { facts: [{ ...progressFact, reference: JSON.stringify(configuration) }] },
        });
        assert.ok('selection' in result && result.selection);
        assert.equal(
          result.selection.requestedSkill,
          configuration.skill ?? 'agent-system:agent-system-github-reply',
        );
        if (configuration.guidance && typeof configuration.guidance !== 'string') {
          assert.equal(result.selection.guidance?.content, undefined);
          assert.equal(
            await readFile(result.selection.guidance!.path!, 'utf8'),
            'Preserve caveats.\nExplain the outcome.',
          );
        } else assert.equal(result.selection.guidance?.content, configuration.guidance);
      }
    }
    assert.equal(selections, 12);
  });
  it('should compose new requested comments independently of prior summaries and reject invalid callers', async () => {
    owners = [
      {
        id: 'a'.repeat(64),
        repository: 'owner/repo',
        number: 3,
        threadId: 'chat',
        incarnation: 'session',
        inactive: false,
        ...{ summary: { receipt: { nodeId: 'existing' } } },
      },
    ];
    const before = structuredClone(owners);
    await candidate();
    assert.deepEqual(owners, before);
    assert.equal(selections, 1);
    assert.equal(writes, 0);
    owners[0]!.inactive = true;
    await assert.rejects(call('compose', { target: url }), /reply-managed-context-invalid/);
    owners[0]!.inactive = false;
    owners[0]!.threadId = 'another-chat';
    assert.equal(
      (await call('compose', { target: url, privateText: 'Independent comment.' })).status,
      'composition-ready',
    );
  });
  for (const ownership of ['absent', 'current', 'foreign', 'shared', 'historical'])
    it(`should compose and publish an independent comment with ${ownership} destination ownership`, async () => {
      const owner: ReplyOwner = {
        id: 'owner',
        repository: 'owner/repo',
        number: 3,
        threadId: ownership === 'current' ? 'chat' : 'other-chat',
        inactive: ownership === 'historical',
        reset: ownership === 'historical',
      };
      owners =
        ownership === 'absent'
          ? []
          : ownership === 'shared'
            ? [owner, { ...owner, id: 'second', threadId: 'second-chat' }]
            : [owner];
      const before = structuredClone(owners);
      const reply = await candidate();
      assert.equal((await call('publish', reply)).status, 'published');
      assert.equal(writes, 1);
      assert.deepEqual(owners, before);
    });

  it('should preserve the independent attempt when destination ownership changes', async () => {
    const reply = await candidate();
    owners = [
      {
        id: 'foreign',
        repository: 'owner/repo',
        number: 3,
        threadId: 'foreign-chat',
        inactive: false,
      },
    ];
    lost = hidden = true;
    await assert.rejects(call('publish', reply), /transport lost/);
    owners.push({ ...owners[0]!, id: 'competing', threadId: 'another-chat' });
    assert.equal(
      (
        await call('compose', {
          target: url,
          privateText: 'Detailed supplied response.',
          outcome: 'No checks were run.',
        })
      ).status,
      'reply-reconciliation-required',
    );
    assert.equal(
      (
        await call('compose', {
          target: url,
          privateText: 'Detailed supplied response.',
          outcome: 'Changed supporting facts cannot replace the attempt.',
        })
      ).status,
      'reply-reconciliation-required',
    );
    hidden = false;
    assert.equal((await call('reconcile', reply)).status, 'published');
    assert.equal(writes, 1);
    assert.equal(selections, 1);
  });

  it('should retain inline thread roots and publish only within that thread', async () => {
    const review = reviewFixture();
    const comment = reviewCommentFixture({ replyToId: 71 });
    const parent = reviewCommentFixture({ databaseId: 71, reviewId: 70 });
    const client = reviewClientFixture(review, [comment, parent]);
    provider = { ...provider, reviews: client };
    deps.provider = provider;
    provider.getItem = async () => ({
      ...intakeFixture().item,
      itemType: 'pull-request',
      pullRequest: {
        baseRef: 'main',
        headRef: 'topic',
        headSha: 'a'.repeat(40),
        baseRepositoryNodeId: 'R_repo',
        baseRepositoryDatabaseId: 10,
        draft: true,
        merged: false,
      },
    });
    let rootId: number | undefined;
    provider.replies = {
      create: async (_o, _n, _number, root, body) => {
        rootId = root;
        writes++;
        posted = { databaseId: 9, nodeId: 'inline', body };
        return reviewCommentFixture(posted);
      },
      find: async () => (posted ? reviewCommentFixture(posted) : undefined),
    };
    const reply = await candidate(
      `https://github.com/owner/repo/pull/3#discussion_r${comment.databaseId}`,
    );
    await call('publish', { ...reply });
    assert.equal(rootId, 71);
    assert.equal(writes, 1);
  });
  it('should ask for missing inputs and reject incomplete sources before selecting a composer', async () => {
    assert.equal((await call('compose')).status, 'clarification-needed');
    assert.equal((await call('compose', { target: url })).status, 'clarification-needed');
    provider.getIssueComment = async () => ({
      nodeId: 'C',
      databaseId: 42,
      body: 'partial',
      bodyTruncated: true,
      createdAt: '',
      updatedAt: '',
    });
    await assert.rejects(
      call('compose', { target: `${url}#issuecomment-42`, privateText: 'Answer.' }),
      /reply-source-incomplete/,
    );
    assert.equal(selections, 0);
    assert.equal(writes, 0);
  });
  it('should retain managed issue configuration for a new explicit comment on its delivery pr', async () => {
    owners = [
      {
        id: 'b'.repeat(64),
        repository: 'owner/repo',
        number: 1,
        pullRequestNumber: 3,
        threadId: 'chat',
        incarnation: 'session',
        inactive: false,
      },
    ];
    provider.getItem = async () => ({
      ...intakeFixture().item,
      itemType: 'pull-request',
      pullRequest: {
        baseRef: 'main',
        headRef: 'topic',
        headSha: 'a'.repeat(40),
        baseRepositoryNodeId: 'R_repo',
        baseRepositoryDatabaseId: 10,
        draft: true,
        merged: false,
      },
    });
    deps.manifest.github = {
      notifications: {
        ...intakeFixture().policy,
        issueAssignment: {
          allowed: [],
          mode: 'plan',
          feedback: { inherit: true, allowed: [], skill: 'issue:reply' },
        },
        reviewRequest: {
          allowed: [],
          feedback: { inherit: true, allowed: [], skill: 'review:reply' },
        },
      },
    } as AgentManifest['github'];
    const result = await call('compose', {
      target: 'https://github.com/owner/repo/pull/3#issuecomment-42',
      privateText: 'Explicit new response.',
    });
    assert.ok('selection' in result && result.selection);
    assert.equal(result.selection.requestedSkill, 'issue:reply');
    assert.ok('verifiedOutcome' in result && result.verifiedOutcome);
    assert.equal('assessment' in result.verifiedOutcome, false);
    assert.doesNotMatch(JSON.stringify(result), /Retained plan\./);
    assert.equal(owners[0]!.events, undefined);
    assert.equal(writes, 0);
  });
  it('should stop publication after native authority or the exact source changes', async () => {
    const reply = await candidate(`${url}#issuecomment-42`);
    deps.assertCurrent = async () => {
      throw new Error('native-approval-denied');
    };
    await assert.rejects(call('publish', { ...reply }), /native-approval-denied/);
    deps.assertCurrent = async () => {};
    const original = provider.getIssueComment;
    provider.getIssueComment = async (...args) => ({
      ...(await original(...args)),
      body: 'Changed question.',
    });
    await assert.rejects(call('publish', { ...reply }), /reply-source-changed/);
    assert.equal(writes, 0);
  });
  async function independentAdapterComments(
    direct: (
      operation: 'compose' | 'candidate' | 'publish' | 'reconcile',
      extra: object,
    ) => Promise<{ status?: string }>,
    journal: CodexDispatchStore | OpenClawDispatchStore,
  ) {
    const pr = linkedPullRequest();
    const comment = reviewCommentFixture({ replyToId: 71 });
    const parent = reviewCommentFixture({ databaseId: 71, reviewId: 70 });
    provider = { ...provider, reviews: reviewClientFixture(reviewFixture(), [comment, parent]) };
    provider.replies = {
      create: async (_o, _n, number, thread, body) => {
        assert.equal(number, 4);
        assert.equal(thread, 71);
        writes++;
        posted = { nodeId: 'inline', databaseId: 9, body };
        if (lost) throw new Error('transport lost');
        return reviewCommentFixture(posted);
      },
      find: async (_o, _n, _number, _thread, marker) =>
        hidden || !posted?.body.includes(marker) ? undefined : reviewCommentFixture(posted),
    };
    const seed = async (kind: string) =>
      journal.exclusive(async (state, save) => {
        state.records = [];
        for (let index = 0; index < (kind === 'shared' ? 2 : 1); index++) {
          const id = String(index + 1).repeat(64);
          const manualIssue = {
            version: 1 as const,
            id,
            scope: journal.scope,
            receiving: { login: account.login, nodeId: account.nodeId },
            workspaceDir: root,
            agentId: 'receiver',
            host: 'github.com' as const,
            repository: {
              nodeId: 'R_repo',
              databaseId: 10,
              owner: { login: 'owner', nodeId: 'O_owner' },
              name: 'repo',
            },
            issue: { nodeId: 'I_issue', databaseId: 20, number: 3 },
            observedAt: 1,
            admittedAt: 1,
            status: 'admitted' as const,
            requiresRevalidation: true as const,
            initiation: {
              kind: 'operator' as const,
              session: 'origin',
              incarnation: 'origin',
              turn: 'origin',
              input: 'origin',
            },
            evidence: {
              policyDigest: 'fixture',
              mode: 'plan' as const,
              open: true as const,
              repositoryReadable: true as const,
            },
            fresh: true as const,
          };
          state.records.push({
            id,
            manualIssue,
            issueKey: issueKey(manualIssue),
            sourceThreadId: 'origin',

            createdAt: 1,
            manifestDigest: 'fixture',
            threadId: 'foreign-' + index,
            ...(kind === 'superseded' ? { supersededBy: 'b'.repeat(64) } : {}),
            pullRequestLink: {
              pullRequestNodeId: pr.item.nodeId,
              pullRequestNumber: 4,
            },
          });
        }
        await save();
      });
    for (const kind of ['foreign', 'shared', 'superseded']) {
      // Each ownership scenario answers a distinct source revision.
      const finding = { ...comment, body: kind, line: 183, startLine: 180, position: 7 };
      provider = {
        ...provider,
        reviews: reviewClientFixture(reviewFixture(), [finding, parent]),
      };
      await seed(kind);
      const before = await journal.read();
      for (const target of [url, pr.url, pr.url + '#discussion_r' + comment.databaseId]) {
        const privateText = 'Independent ' + kind + ' ' + target;
        const publicText = 'Authorized ' + kind + ' ' + target;
        assert.equal(
          (await direct('compose', { target, privateText })).status,
          'composition-ready',
        );
        const inline = target.includes('#discussion_r');
        if (inline) {
          Object.assign(finding, { line: 222, startLine: 219, position: 11 });
          parent.line = 220;
          assert.equal(
            (await direct('compose', { target, privateText })).status,
            'composition-ready',
          );
        }
        await direct('candidate', { target, privateText, publicText });
        const count = writes;
        if (inline && kind === 'foreign') {
          const original = structuredClone(finding);
          for (const change of [
            { body: 'Edited finding.' },
            { author: { ...finding.author!, nodeId: 'different-author' } },
            { replyToId: undefined },
            { originalLine: 177 },
          ]) {
            Object.assign(finding, change);
            await assert.rejects(direct('publish', { target, publicText }), /reply-source-changed/);
            Object.assign(finding, original);
          }
          assert.equal(writes, count);
        }
        lost = hidden = kind === 'shared' && (target === pr.url || inline);
        if (lost) {
          await assert.rejects(direct('publish', { target, publicText }), /transport lost/);
          if (inline) finding.body = 'Changed after the original send.';
          assert.equal(
            (await direct('compose', { target, privateText })).status,
            'reply-reconciliation-required',
          );
          hidden = false;
          assert.equal((await direct('reconcile', { target, publicText })).status, 'published');
        } else assert.equal((await direct('publish', { target, publicText })).status, 'published');
        lost = false;
        assert.equal(writes, count + 1);
        assert.deepEqual(await journal.read(), before);
      }
    }
  }

  it('should keep direct codex entry independent of intake activation and use native input and skill discovery', async () => {
    const workspace = join(root, 'workspace'),
      codexHome = join(root, 'codex'),
      pluginData = join(root, 'plugin');
    await mkdir(workspace);
    await mkdir(codexHome);
    await writeFile(join(workspace, 'agent.yaml'), 'schema-version: 1\nagent:\n  id: receiver\n');
    await bindCodexWorkspace(pluginData, workspace);
    const calls: string[] = [];
    let operatorTurn = 'turn';
    let operatorInput = 'input';
    const sqlite = await sqliteAgentFixture(pluginData, deps.binding.agentId);
    const nativeDeps = {
      codexHome,
      threadId: 'native-chat',
      replyConnection: async () => ({
        request: async (method: string) => {
          calls.push(method);
          if (method === 'thread/read') return { thread: { id: 'native-chat' } };
          if (method === 'thread/turns/list')
            return { data: [{ id: operatorTurn, status: 'inProgress' }] };
          if (method === 'thread/items/list')
            return {
              data: [
                {
                  turnId: operatorTurn,
                  item: {
                    id: operatorInput,
                    type: 'userMessage',
                    content: [{ type: 'text', text: 'Draft a reply.' }],
                  },
                },
              ],
            };
          if (method === 'skills/list')
            return {
              data: [
                {
                  cwd: workspace,
                  errors: [],
                  skills: [
                    {
                      name: 'agent-system:agent-system-github-reply',
                      path: join(root, 'SKILL.md'),
                      scope: 'user',
                      enabled: true,
                    },
                  ],
                },
              ],
            };
          throw new Error(`Unexpected native call: ${method}`);
        },
        close: async () => {},
      }),
      replyProvider: async () => provider,
    };
    const direct = (operation: string, extra: object = {}) =>
      runCodexFeedback(pluginData, { action: 'reply', operation, ...extra }, nativeDeps);
    const result = await direct('compose', { target: url, privateText: 'Direct response.' });
    assert.equal(result.status, 'composition-ready');
    assert.equal(calls.filter((x) => x === 'skills/list').length, 1);
    assert.equal(writes, 0);
    assert.ok(!(await readdir(pluginData)).some((name) => name.startsWith('github-intake-')));
    assert.equal((await sqlite.agent.read({ replyDrafts: {} })).replyDrafts.length, 1);
    assert.ok(!(await readdir(pluginData)).some((name) => name.startsWith('github-reply-')));
    assert.ok((await readFile(join(root, 'SKILL.md'), 'utf8')).includes('ordinary reply'));
    await assert.rejects(
      direct('candidate', { id: 'a'.repeat(64), publicText: 'Wrong override.' }),
      /reply-request-invalid/,
    );
    await direct('candidate', {
      target: url,
      publicText: 'Direct answer.',
    });
    assert.equal((await direct('publish', { target: url })).status, 'published');
    await direct('reconcile', { target: url });
    assert.equal(writes, 1);
    assert.equal(calls.filter((x) => x === 'skills/list').length, 1);
    const pr = linkedPullRequest();
    const update = await direct('context', { purpose: 'status-update', target: pr.url });
    assert.equal(update.status, 'status-update-context');
    const status = await direct('compose', {
      purpose: 'status-update',
      target: pr.url,
      privateText: 'Native status answer.',
      update: { facts: [{ reference: progressFact.reference, text: progressFact.text }] },
    });
    assert.equal(status.status, 'composition-ready');
    await direct('candidate', {
      target: pr.url,
      publicText: 'One verified unit run passed.',
    });
    // native later-turn verification is independent of the draft's original input receipt.
    operatorTurn = 'later-operator-turn';
    operatorInput = 'later-input';
    const statusPublished = await direct('publish', {
      target: pr.url,
    });
    assert.equal(statusPublished.status, 'published');
    assert.equal(writes, 2);
    assert.equal(postedNumber, 4);
    assert.ok(posted?.body.includes(':status-update:'));
    const selected = await selectCodexTaskContext(pluginData, nativeDeps, { resolvePolicy: false });
    await independentAdapterComments(direct, selected.journal);
  });
  it('should use bound openclaw user input and skills without activating a coordinator or preparing a worktree', async () => {
    const workspace = await realpath(root);
    const manifest = deps.manifest;
    const sqlite = await sqliteAgentFixture(root, manifest.agent.id);
    const intake = new OpenClawIntake({
      sqliteInstallation: sqlite.sqliteInstallation,

      root: join(root, 'intake'),
      namespace: root,
      manifestService: {
        loadForAgentId: async () => ({
          status: 'loaded' as const,
          manifest,
          scope: { agentId: 'receiver', workspaceDir: workspace },
          path: join(root, 'agent.yaml'),
          digest: 'manifest',
          diagnostics: [],
          validationChecks: [],
        }),
      },
      connect: async () => provider,
    });
    const calls: string[] = [];
    const service = new OpenClawDispatch({
      root: join(root, 'private'),
      config: () => ({}),
      intake,
      taskContext: intake.dependencies,
      connect: async () => provider,
      worktrees: {
        prepareGitHub: async () => {
          throw new Error('unexpected worktree creation');
        },
        inspectGitHub: async () => {
          throw new Error('unexpected worktree inspection');
        },
      },
      coordinator: async () => {
        throw new Error('unexpected coordinator activation');
      },
      feedbackConnect: async () => provider,
      credential: {
        use: async (_authority, run) =>
          run(async (method) => {
            calls.push(method);
            if (method === 'chat.history')
              return {
                sessionId: 'session',
                messages: [
                  {
                    role: 'user',
                    content: 'Draft my reply.',
                    idempotencyKey: 'turn:user',
                    __openclaw: {
                      id: 'input',
                      idempotencyKey: 'turn:user',
                      runId: 'turn',
                      senderIsOwner: true,
                    },
                  },
                ],
              };
            if (method === 'skills.status')
              return {
                skills: [
                  {
                    name: 'agent-system-github-reply',
                    filePath: join(root, 'SKILL.md'),
                    source: 'user',
                    eligible: true,
                    modelVisible: true,
                  },
                ],
              };
            throw new Error(`Unexpected native method: ${method}`);
          }),
      },
    });
    const caller = {
      sessionKey: 'ordinary-chat',
      sessionId: 'session',
      runId: 'turn',
      toolCallId: 'call',
    };
    const direct = (
      operation: 'context' | 'compose' | 'candidate' | 'publish' | 'reconcile',
      extra: object = {},
    ) =>
      service.runModel(manifest, workspace, caller, { action: 'reply', operation, ...extra }, true);
    await assert.rejects(
      service.run(manifest, workspace, caller, {
        action: 'reply',
        operation: 'compose',
        target: url,
        privateText: 'Answer.',
      }),
      /reply-operator-required/,
    );
    const composed = await direct('compose', { target: url, privateText: 'Answer.' });
    assert.equal(composed.status, 'composition-ready');
    assert.equal((await sqlite.agent.read({ replyDrafts: {} })).replyDrafts.length, 1);
    await assert.rejects(
      direct('candidate', { digest: 'a'.repeat(64), publicText: 'Wrong override.' }),
      /reply-request-invalid/,
    );
    await direct('candidate', {
      target: url,
      publicText: 'A concise answer.',
    });
    assert.equal((await direct('publish', { target: url })).status, 'published');
    await direct('reconcile', { target: url });
    assert.equal(writes, 1);
    assert.equal(calls.filter((x) => x === 'skills.status').length, 1);
    assert.ok(!(await readdir(root)).includes('intake'));
    const pr = linkedPullRequest();
    const update = await direct('context', { purpose: 'status-update', target: pr.url });
    assert.equal(update.status, 'status-update-context');
    const status = await direct('compose', {
      purpose: 'status-update',
      target: pr.url,
      privateText: 'Native status answer.',
      update: { facts: [{ reference: progressFact.reference, text: progressFact.text }] },
    });
    assert.equal(status.status, 'composition-ready');
    await direct('candidate', {
      target: pr.url,
      publicText: 'One verified unit run passed.',
    });
    assert.equal((await direct('publish', { target: pr.url })).status, 'published');
    assert.equal(writes, 2);
    assert.equal(postedNumber, 4);
    assert.ok(posted?.body.includes(':status-update:'));
    const selected = await intake.select(manifest, workspace, { resolvePolicy: false });
    await independentAdapterComments(direct, selected.dispatch(service.dependencies.root));
  });
});
