import assert from 'node:assert/strict';

import type {
  OpenClawPluginApi,
  OpenClawPluginToolFactory,
} from 'openclaw/plugin-sdk/plugin-entry';

import AutomationLifecycleAuthority from '../agent/automations/automation-lifecycle-authority.ts';
import registerAutomationLifecycleHooks from '../core/automation-lifecycle-hook.ts';
import createDispatchTool from '../tools/dispatch/tool.ts';
import openclawDispatchFixture from './openclaw-dispatch-fixture.ts';
import { reviewFixture } from './github-review-fixtures.ts';
import { reviewEventState } from '../channels/github/provider/review-draft.ts';
import type { GitHubPullRequestReview } from '../channels/github/provider/review-types.ts';
import { account, fixturePullRequest } from './github-intake-fixture.ts';
import GitHubWorkEventClient from '../channels/github/provider/work-event-client.ts';
import openClawReviewCheck from '../agent/tasks/review/openclaw-review-check.ts';
import type { ReviewCI } from '../channels/github/provider/review-ci.ts';

describe('OpenClaw independent review', () => {
  const f = openclawDispatchFixture();
  function setupReview() {
    const pr = fixturePullRequest(f.fixture);
    pr.draft = false;
    f.fixture.item.title = 'Cloud Canon skill exclusions';
    f.enableClaims('local');
    f.consumeSend = true;
    const deps = f.service.dependencies;
    const provider = new GitHubWorkEventClient({
      identity: account,
      execute: async () => {
        throw new Error('unexpected provider call');
      },
    });
    provider.listIssueComments = async () => ({ comments: [], truncated: false });
    const reviews: GitHubPullRequestReview[] = [];
    provider.reviews.listReviews = async () => ({ values: reviews, nextPage: 1 });
    provider.reviews.getReviewComments = async () => [];
    provider.reviews.submit = async (_owner, _name, _number, head, draft) => {
      const reviewed = reviewFixture({
        author: account,
        commitId: head,
        state: reviewEventState[draft.event],
        body: draft.body,
        url: target + '#pullrequestreview-81',
      });
      reviews.push(reviewed);
      return reviewed;
    };
    provider.reviews.listComments = async () => ({ values: [], nextPage: 1 });
    provider.getRepository = f.fixture.client.getRepository;
    provider.getItem = f.fixture.client.getItem;
    provider.resolveIdentities = async (ids) => ids.map(() => account);
    provider.resolveIdentity = async () => account;
    provider.discoverReviewRequests = async () => ({
      candidates: [
        {
          nodeId: f.fixture.item.nodeId,
          databaseId: 20,
          itemType: 'pull-request',
          number: 3,
          repositoryPath: '/repos/owner/repo',
          updatedAt: f.fixture.item.updatedAt,
        },
      ],
      truncated: false,
      incomplete: false,
      totalCount: 1,
      nextPage: 1,
    });
    const at = Date.parse('2020-01-01T00:00:00Z');
    const event = { at: at - 1 };
    provider.reviewRequests.current = provider.reviewRequests.latest = async () => ({
      nodeId: 'E_review',
      databaseId: 33,
      event: 'review_requested',
      createdAt: new Date(event.at).toISOString(),
      requester: account,
      reviewer: account,
    });
    const ci: ReviewCI = { head: pr.headSha, state: 'running', passing: false };
    provider.getReviewCI = async () => ci;
    const target = 'https://github.com/owner/repo/pull/3';
    provider.getReviewRoutingContext = async () => ({
      source: target,
      linkedIssueStatus: 'missing',
    });
    deps.connect = async () => provider;
    deps.reviewBaseline = async () => at;
    deps.reviewOccurrence = async () => 1;
    f.manifest.github!.notifications!.reviewRequest = { allowed: [account] };
    const check = () => openClawReviewCheck(deps, f.manifest, f.root, AbortSignal.timeout(5000));
    const call = (operation: string, input: Record<string, unknown> = {}) =>
      f.service.runModel(
        f.manifest,
        f.root,
        { ...f.coordinator, jobId: 'review-job' },
        { action: 'review', operation, ...input },
      );
    return { pr, deps, provider, reviews, ci, at, event, target, check, call };
  }

  for (const race of ['unrelated write', 'reset', 'competing request'] as const) {
    it(`should preserve a concurrent ${race} during review discovery`, async () => {
      const { call, provider, at, event } = setupReview();
      event.at = at + 1;
      const { journal } = await f.service.scope(f.manifest, f.root);
      const lookup = provider.reviewRequests.current;
      provider.reviewRequests.current = async (...args) => {
        const older = await lookup(...args);
        assert.ok(older);
        if (race === 'unrelated write') {
          await journal.exclusive(async (state, save) => {
            state.discoveryProgress = { pending: true, reported: false, sources: 1 };
            await save();
          }, false);
        } else if (race === 'reset') {
          await journal.reset('new-generation');
        } else {
          provider.reviewRequests.current = async () => ({
            ...older,
            nodeId: 'newer-event',
            databaseId: 34,
          });
          assert.equal((await call('scan')).status, 'observed');
        }
        return older;
      };
      const result = await call('scan');
      const state = await journal.read();
      if (race === 'unrelated write') {
        assert.equal(result.status, 'observed');
        assert.equal(state.discoveryProgress?.sources, 1);
        assert.equal(state.records.length, 1);
      } else {
        assert.equal(result.status, 'partial');
        const code =
          race === 'reset' ? 'notification-reset-stale-operation' : 'review-owner-changed';
        assert.ok(
          'obstacles' in result &&
            Array.isArray(result.obstacles) &&
            result.obstacles.some((o) => o.code === code),
        );
        if (race === 'reset') {
          assert.equal(state.resetGeneration, 'new-generation');
          assert.equal(state.records.length, 0);
        } else {
          assert.equal(state.records.length, 1);
          const origin = state.records[0]?.reviewAdmission?.origin;
          assert.ok(origin?.kind === 'request' && origin.eventId === 'newer-event');
          assert.equal(state.records[0]?.supersededBy, undefined);
        }
      }
    });
  }

  for (const race of ['assignment progress', 'revision change', 'reset'] as const) {
    it(`should handle ${race} during review ci polling`, async () => {
      const { call, provider: client, ci, at, event, target } = setupReview();
      event.at = at + 1;
      await call('scan');
      const { journal } = await f.service.scope(f.manifest, f.root);
      ci.state = 'settled';
      let observed = 0;
      client.getReviewCI = async () => {
        observed++;
        if (race === 'reset') await journal.reset('during-review-poll');
        else
          await journal.exclusive(async (state, save) => {
            if (race === 'revision change')
              state.records[0]!.reviewAdmission!.head = 'f'.repeat(40);
            else state.discoveryProgress = { pending: true, reported: false, sources: 3 };
            await save();
          }, false);
        return ci;
      };
      const next = call('next', { target });
      if (race === 'assignment progress') {
        assert.equal((await next).status, 'routing-required');
        assert.equal((await journal.read()).discoveryProgress?.sources, 3);
      } else {
        await assert.rejects(
          next,
          race === 'reset' ? /notification-reset-stale-operation/u : /review-owner-changed/u,
        );
        const state = await journal.read();
        if (race === 'reset') assert.equal(state.records.length, 0);
        else {
          assert.equal(state.records[0]!.reviewAdmission!.head, 'f'.repeat(40));
          assert.equal(state.records[0]!.context, undefined);
        }
      }
      assert.equal(observed, 1);
    });
  }

  it('waits for settled CI and opens a GitHub-only review without preparing a checkout', async () => {
    const { pr, deps, provider, reviews, ci, at, event, target, check, call } = setupReview();
    assert.equal((await check()).changed, false);
    ci.state = 'settled';
    for (const time of [at - 1, at]) {
      event.at = time;
      assert.equal((await check()).changed, false);
      await call('scan');
      const empty = await call('next');
      assert.equal(empty.status, 'unchanged');
      assert.ok(
        'presentation' in empty &&
          String(empty.presentation).includes('NO ELIGIBLE REVIEW REQUESTS'),
      );
    }
    const discover = provider.discoverReviewRequests;
    provider.discoverReviewRequests = async () => {
      throw new Error('provider unavailable');
    };
    const failed = await call('scan');
    assert.equal(failed.status, 'failed');
    assert.ok(
      'presentation' in failed && String(failed.presentation).includes('REVIEW SCAN FAILED'),
    );
    provider.discoverReviewRequests = discover;
    event.at = at + 1;
    assert.equal((await check()).changed, true);
    const hooks = new Map<string, (event: unknown, context: unknown) => unknown>();
    const factories: OpenClawPluginToolFactory[] = [];
    const api = {
      on: (name: string, handler: (event: unknown, context: unknown) => unknown) =>
        hooks.set(name, handler),
      registerTool: (factory: OpenClawPluginToolFactory) => factories.push(factory),
      runContext: { getRunContext: () => undefined },
      runtime: { agent: { session: { getSessionEntryAsync: async () => f.coordinator } } },
    } as unknown as OpenClawPluginApi;
    const lifecycle = new AutomationLifecycleAuthority();
    registerAutomationLifecycleHooks(api, lifecycle);
    const adapter = createDispatchTool({
      ...deps,
      api,
      automationLifecycle: lifecycle,
      manifestService: deps.taskContext.manifestService,
    } as unknown as Parameters<typeof createDispatchTool>[0]);
    adapter.service.dependencies.reviewBaseline = deps.reviewBaseline;
    adapter.service.dependencies.reviewOccurrence = async (_manifest, _workspace, caller) =>
      caller.jobId === 'review-job' ? 1 : undefined;
    adapter.tool.registerTools(api, {} as Parameters<typeof adapter.tool.registerTools>[1]);
    const run = {
      ...f.coordinator,
      agentId: f.manifest.agent.id,
      workspaceDir: f.root,
      trigger: 'cron',
    };
    await hooks.get('before_agent_reply')!({}, { ...run, jobId: 'review-job' });
    await hooks.get('before_prompt_build')?.({}, run);
    const scan = async (context: typeof run) => {
      const event = {
        toolName: 'agent_system_dispatch',
        toolCallId: context.toolCallId,
        params: { action: 'review', operation: 'scan' },
      };
      assert.equal(
        await hooks.get('before_tool_call')!(event, {
          ...context,
          abortSignal: new AbortController().signal,
        }),
        undefined,
      );
      const factory = factories[0];
      assert.ok(factory);
      const tool = factory({ ...context, assertInvocationCurrent() {} });
      assert.ok(tool && !Array.isArray(tool));
      const output = await tool.execute(event.toolCallId, event.params);
      return output.details as { status: string; code?: string };
    };
    const scheduled = await scan(run);
    assert.equal(scheduled.status, 'observed', scheduled.code ?? 'scheduled review scan');
    const chat = { ...run, trigger: 'user', runId: 'ordinary-chat', toolCallId: 'chat-scan' };
    await hooks.get('before_agent_reply')!({}, chat);
    assert.equal((await scan(chat)).code, 'review-native-caller-required');
    assert.equal((await call('next')).status, 'routing-required');
    const started = await call('prepare', {
      target,
      assessment: { complexity: 'medium', reason: 'Review CI failure.' },
    });
    assert.ok(
      'presentation' in started && String(started.presentation).includes('REVIEW CHAT STARTED'),
    );
    assert.equal((await f.record()).request?.label, '#3: REVIEW CLOUD CANON SKILL EXCLUSIONS');
    assert.ok(JSON.stringify(f.sends()).includes('Cloud Canon skill exclusions'));
    assert.equal(f.creates().length, 1);
    assert.equal(f.preparedWorktrees, 0);
    assert.equal(f.sends().length, 1);
    assert.equal((await check()).changed, false);
    const owner = (await f.record()).threadId!;
    const publish = (operation: 'publish' | 'reconcile') =>
      f.service.runModel(
        f.manifest,
        f.root,
        { ...f.child, sessionKey: owner, sessionId: String(f.session!.sessionId) },
        {
          action: 'review',
          operation,
          ...(operation === 'publish'
            ? {
                draft: {
                  event: 'REQUEST_CHANGES',
                  body: '@operator Repair the failing assertion.',
                  comments: [],
                },
              }
            : {}),
        },
      );
    const published = await publish('publish');
    assert.equal(published.status, 'published');
    assert.ok(
      'presentation' in published &&
        String(published.presentation).includes('@operator Repair the failing assertion.'),
    );
    const reconciled = await publish('reconcile');
    assert.equal(reconciled.status, 'reconciled');
    assert.ok('presentation' in reconciled && reconciled.presentation === published.presentation);
    assert.equal(reviews.length, 1);
    f.active = false;
    ci.changeFingerprint = 'changed-description';
    assert.equal((await check()).changed, true);
    await call('next', { target });
    assert.equal(f.sends().length, 2);
    assert.equal((await check()).changed, false);
    f.active = false;
    pr.headSha = ci.head = 'b'.repeat(40);
    ci.passing = true;
    // A PR with no checks can have identical CI evidence on two different commits.
    assert.equal((await check()).changed, true);
    await call('next', { target });
    assert.equal(f.sends().length, 3);
    assert.equal((await f.record()).threadId, owner);
    assert.equal((await f.record()).reviewAdmission!.head, ci.head);
    assert.equal(f.creates().length, 1);
    assert.equal((await check()).changed, false);

    // With only Review Requests enabled, feedback still reaches this reviewer once.
    delete f.manifest.github!.notifications!.issueAssignment;
    const comment = {
      nodeId: 'C_followup',
      databaseId: 82,
      author: account,
      body: '@receiver please check the revised assertion.',
      bodyTruncated: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    provider.listIssueComments = async () => ({ comments: [comment], truncated: false });
    provider.getIssueComment = async () => comment;
    const before = f.sends().length;
    assert.equal((await check()).changed, true);
    assert.equal((await call('next')).status, 'feedback-completed');
    assert.equal((await call('next')).status, 'unchanged');
    assert.equal(f.sends().length, before + 1);
    assert.equal(
      (await f.record()).feedback!.events.find((e) => e.sourceId === comment.nodeId)?.phase,
      'delivered',
    );
  });
});
