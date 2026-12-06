import assert from 'node:assert/strict';
import { join } from 'node:path';

import type {
  OpenClawPluginApi,
  OpenClawPluginToolFactory,
} from 'openclaw/plugin-sdk/plugin-entry';

import AutomationLifecycleAuthority from '../agent/automations/automation-lifecycle-authority.ts';
import registerAutomationLifecycleHooks from '../core/automation-lifecycle-hook.ts';
import createDispatchTool from '../tools/dispatch/tool.ts';
import openclawDispatchFixture from './openclaw-dispatch-fixture.ts';
import { reviewFixture } from './github-review-fixtures.ts';
import { claimBody } from '../channels/github/provider/assignment-claim.ts';
import { reviewEventState } from '../channels/github/provider/review-draft.ts';
import type { GitHubPullRequestReview } from '../channels/github/provider/review-types.ts';
import { account, fixturePullRequest } from './github-intake-fixture.ts';
import GitHubWorkEventClient from '../channels/github/provider/work-event-client.ts';
import openClawReviewCheck from '../agent/tasks/review/openclaw-review-check.ts';
import DiscoveryBudget from '../agent/discovery-budget.ts';
import type { ReviewCI } from '../channels/github/provider/review-ci.ts';

describe('openclaw independent review', () => {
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

  it('should discard a manual admission when reset during its provider lookup', async () => {
    const { provider, target } = setupReview();
    f.multiple = true;
    const caller = {
      sessionKey: 'agent:receiver:operator',
      sessionId: 'operator-session',
      runId: 'manual',
      toolCallId: 'launch',
    };
    f.sessions.set(caller.sessionKey, { sessionId: caller.sessionId });
    f.histories.set(caller.sessionKey, {
      active: true,
      inputReceipts: [],
      messages: [
        {
          role: 'user',
          content: 'Review this PR.',
          __openclaw: {
            id: 'manual-input',
            runId: caller.runId,
            idempotencyKey: 'manual:user',
            senderIsOwner: true,
          },
        },
      ],
    });
    const { journal } = await f.service.scope(f.manifest, f.root);
    const getItem = provider.getItem;
    provider.getItem = async (...args) => {
      await journal.reset('during-launch');
      return getItem(...args);
    };
    await assert.rejects(
      f.service.runModel(
        f.manifest,
        f.root,
        caller,
        { action: 'review', operation: 'launch', target },
        true,
      ),
      /notification-reset-stale-operation/u,
    );
    assert.equal((await journal.read()).records.length, 0);
  });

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

  for (const race of [
    'assignment progress',
    'lifecycle refresh',
    'revision change',
    'reset',
  ] as const) {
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
            if (race === 'lifecycle refresh') state.records[0]!.lifecycleCheckedAt = 12345;
            else if (race === 'revision change')
              state.records[0]!.reviewAdmission!.head = 'f'.repeat(40);
            else state.discoveryProgress = { pending: true, reported: false, sources: 3 };
            await save();
          }, false);
        return ci;
      };
      const next = call('next', { target });
      if (race === 'lifecycle refresh') {
        assert.equal((await next).status, 'routing-required');
        assert.equal((await journal.read()).records[0]!.lifecycleCheckedAt, 12345);
      } else if (race === 'assignment progress') {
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

  it('should allow other writers during review preparation reads', async () => {
    const { call, provider: client, ci, at, event, target } = setupReview();
    event.at = at + 1;
    const { journal } = await f.service.scope(f.manifest, f.root);
    const connect = f.service.dependencies.connect;
    f.service.dependencies.connect = async (...args) => {
      await journal.exclusive(async () => true, false);
      return connect(...args);
    };
    ci.state = 'settled';
    await call('scan');
    assert.equal((await call('next', { target })).status, 'routing-required');
    const prepare = () =>
      call('prepare', {
        target,
        assessment: { complexity: 'medium', reason: 'Inspect review races.' },
      });
    const previous = client.getReviewCI.bind(client);
    let read = false;
    client.getReviewCI = async (...args) => {
      await journal.exclusive(async () => true, false);
      read = true;
      return previous(...args);
    };

    const result = await prepare();
    assert.equal(result.status, 'delivered');
    assert.ok(read);
  });

  for (const changeOwner of [false, true]) {
    it(`should ${changeOwner ? 'discard routing context for a superseded review' : 'allow lifecycle and report bookkeeping during the routing lookup'}`, async () => {
      const { call, provider: client, ci, at, event, target } = setupReview();
      event.at = at + 1;
      await call('scan');
      const { journal } = await f.service.scope(f.manifest, f.root);
      ci.state = 'settled';
      const lookup = client.getReviewRoutingContext.bind(client);
      client.getReviewRoutingContext = async (...args) => {
        await journal.exclusive(async (state, save) => {
          const record = state.records[0]!;
          if (changeOwner) record.supersededBy = 'a'.repeat(64);
          else {
            record.lifecycleCheckedAt = 12345;
            record.intakeReportedAt = 12346;
          }
          await save();
        }, false);
        return lookup(...args);
      };
      const result = call(changeOwner ? 'reconcile' : 'next', { target });
      if (changeOwner) {
        await assert.rejects(result, /review-owner-changed/u);
        const saved = (await journal.read()).records[0]!;
        assert.equal(saved.supersededBy, 'a'.repeat(64));
        assert.equal(saved.context, undefined);
      } else {
        assert.equal((await result).status, 'routing-required');
        assert.equal((await journal.read()).records[0]!.lifecycleCheckedAt, 12345);
        assert.equal((await journal.read()).records[0]!.intakeReportedAt, 12346);
      }
    });
  }

  for (const placement of ['restricted route', 'winning claim', 'local route'] as const) {
    it(`honors the ${placement} for waiting notices alongside ready work`, async () => {
      const { call, check, provider, deps, ci, pr, event, at, target } = setupReview();
      event.at = at + 1;
      const comments = f.enableClaims('swarm');
      const other = '11111111-1111-4111-8111-111111111111';
      await deps.claims!.store.identity();
      f.manifest.github!.notifications!.routing = [
        {
          'owner/repo':
            placement === 'restricted route'
              ? other
              : placement === 'winning claim'
                ? 'swarm'
                : 'local',
        },
        'owner/*',
      ];
      if (placement === 'winning claim') {
        comments.push({
          databaseId: 1,
          nodeId: 'foreign-claim',
          author: account,
          body: claimBody({ instanceId: other, assignmentEventId: 'E_review' }, 'other-machine'),
          bodyTruncated: false,
          createdAt: new Date(at).toISOString(),
          updatedAt: new Date(at).toISOString(),
        });
      }
      assert.equal((await check()).changed, placement === 'local route');
      const discover = provider.discoverReviewRequests;
      provider.discoverReviewRequests = async (page) => {
        const found = await discover(page);
        return {
          ...found,
          totalCount: 2,
          candidates: [
            ...found.candidates,
            {
              ...found.candidates[0]!,
              repositoryPath: '/repos/owner/second',
              nodeId: 'PR_second',
              databaseId: 24,
              number: 4,
            },
          ],
        };
      };
      const getRepository = provider.getRepository;
      provider.getRepository = async (owner, name) =>
        name === 'second'
          ? { ...f.fixture.repository, nodeId: 'R_second', databaseId: 11, name }
          : getRepository(owner, name);
      const getItem = provider.getItem;
      provider.getItem = async (owner, name, number) =>
        name === 'second'
          ? {
              ...f.fixture.item,
              itemType: 'pull-request',
              pullRequest: {
                ...pr,
                baseRepositoryNodeId: 'R_second',
                baseRepositoryDatabaseId: 11,
                headRepositoryNodeId: 'R_second',
                headRepositoryDatabaseId: 11,
              },
              number: 4,
              nodeId: 'PR_second',
              databaseId: 24,
            }
          : getItem(owner, name, number);
      provider.getReviewCI = async (_owner, name) =>
        name === 'second' ? { ...ci, state: 'settled' } : ci;
      const current = provider.reviewRequests.current;
      provider.reviewRequests.current = async (...args) => {
        const request = await current(...args);
        return args[1] === 'second' && request ? { ...request, nodeId: 'E_second' } : request;
      };
      assert.equal((await check()).changed, true);
      const scan = await call('scan');
      assert.equal(scan.status, 'observed', JSON.stringify(scan));
      const next = await call('next');
      assert.equal(next.status, 'routing-required');
      assert.ok('target' in next && next.target === 'https://github.com/owner/second/pull/4');
      const shouldAnnounce = placement === 'local route';
      const message = String('presentation' in next && next.presentation);
      assert.equal(message.includes('Waiting for CI') && message.includes(target), shouldAnnounce);
      if (!shouldAnnounce) {
        const targeted = await call('next', { target });
        assert.doesNotMatch(
          String('presentation' in targeted && targeted.presentation),
          /Waiting for CI/u,
        );
      }
      const { journal } = await f.service.scope(f.manifest, f.root);
      const foreign = (await journal.read()).records.find(
        (r) => r.reviewAdmission?.issue.number === 3,
      );
      assert.ok(foreign);
      assert.equal(!!foreign.reviewWaitingNotice, shouldAnnounce);
      assert.equal(f.creates().length, 0);
    });
  }

  for (const change of ['assignment progress', 'revision', 'reset'] as const) {
    it(`should handle concurrent ${change} during reviewer context lookup`, async () => {
      const { call, target, ci, deps, at, event } = setupReview();
      event.at = at + 1;
      ci.state = 'settled';
      await call('scan');
      await call('next');
      await call('prepare', {
        target,
        assessment: { complexity: 'medium', reason: 'Review the changes.' },
      });
      f.ordinarySkills.push({
        name: 'agent-system-task-review',
        source: 'openclaw-plugins',
        filePath: join(f.root, 'SKILL.md'),
        eligible: true,
        modelVisible: true,
      });
      const who = {
        ...f.child,
        sessionKey: (await f.record()).threadId!,
        sessionId: String(f.session!.sessionId),
      };
      const { journal } = await f.service.scope(f.manifest, f.root);
      const mutate = async () => {
        if (change === 'reset') return journal.reset('during-context');
        await journal.exclusive(async (state, save) => {
          if (change === 'revision') state.records[0]!.reviewAdmission!.head = 'f'.repeat(40);
          else state.discoveryProgress = { pending: true, reported: false, sources: 2 };
          await save();
        }, false);
      };
      const use = deps.credential.use;
      deps.credential.use = (authority, callback) =>
        use(authority, (request) =>
          callback(async (...args) => {
            if (args[0] === 'sessions.describe') await mutate();
            return request(...args);
          }),
        );
      const context = f.service.runModel(f.manifest, f.root, who, {
        action: 'review',
        operation: 'context',
      });
      if (change === 'assignment progress') {
        const result = await context;
        assert.equal(result.status, 'verified');
        assert.equal((await journal.read()).discoveryProgress?.sources, 2);
      } else {
        await assert.rejects(
          context,
          change === 'reset' ? /notification-reset-stale-operation/u : /review-owner-changed/u,
        );
        const state = await journal.read();
        if (change === 'reset') assert.equal(state.records.length, 0);
        else assert.equal(state.records[0]!.reviewAdmission!.head, 'f'.repeat(40));
      }
    });
  }

  it('records the first waiting notice on a targeted coordinator pass', async () => {
    const { at, event, check, call, target } = setupReview();
    event.at = at + 1;
    await call('scan');
    const first = await call('next', { target });
    assert.match(String('presentation' in first && first.presentation), /Waiting for CI/u);
    assert.equal((await check()).changed, false);
    const again = await call('next');
    assert.doesNotMatch(String('presentation' in again && again.presentation), /Waiting for CI/u);
    assert.equal(f.creates().length, 0);
  });

  it('identifies stalled reads and reaches later pages and candidates', async () => {
    const { call, check, provider, deps, ci, at, event } = setupReview();
    event.at = at + 1;
    const discover = provider.discoverReviewRequests;
    const getItem = provider.getItem;
    let laterPageReads = 0;
    provider.discoverReviewRequests = async (page) => {
      const result = await discover(page);
      if (page === 2) throw new DOMException('fixture page timeout', 'TimeoutError');
      if (page === 1) return { ...result, candidates: [], nextPage: 2 };
      laterPageReads++;
      return result;
    };
    let laterCandidateReads = 0;
    provider.getItem = async (owner, name, number) => {
      laterCandidateReads++;
      return getItem(owner, name, number);
    };
    const stalledPage = await check();
    assert.ok('obstacles' in stalledPage);
    assert.ok(stalledPage.obstacles.some(({ code }) => code === 'review-timeout-request-search'));
    assert.equal(laterPageReads, 0);
    assert.equal((await check()).changed, true);
    assert.equal(laterPageReads, 1);
    assert.ok(laterCandidateReads > 0);
    provider.getItem = getItem;
    provider.discoverReviewRequests = discover;
    assert.equal((await check()).changed, true);
    provider.discoverReviewRequests = async (page) => {
      const result = await discover(page);
      const [candidate] = result.candidates;
      return { ...result, candidates: [{ ...candidate!, number: 2 }, candidate!], totalCount: 2 };
    };
    provider.getItem = async (owner, name, number) => {
      if (number === 2) return new Promise<never>(() => {});
      return getItem(owner, name, number);
    };
    const partialCheck = await openClawReviewCheck(
      deps,
      f.manifest,
      f.root,
      undefined,
      new DiscoveryBudget(1600),
    );
    assert.equal(partialCheck.changed, true);
    assert.ok('outcome' in partialCheck);
    assert.equal(partialCheck.outcome, 'partial');
    assert.deepEqual(partialCheck.obstacles, [
      { target: 'https://github.com/owner/repo/pull/2', code: 'review-timeout-pull-request' },
    ]);
    let clock = 0;
    const slowSearch = provider.discoverReviewRequests;
    provider.discoverReviewRequests = async (page) => {
      const result = await slowSearch(page);
      const [candidate, healthy] = result.candidates;
      return {
        ...result,
        candidates: [
          candidate!,
          { ...candidate!, number: 4 },
          { ...candidate!, number: 5 },
          healthy!,
        ],
        totalCount: 4,
      };
    };
    let healthyReads = 0;
    provider.getItem = async (owner, name, number) => {
      if (number !== 3) {
        clock += 450;
        throw new DOMException('fixture timeout', 'TimeoutError');
      }
      healthyReads++;
      return getItem(owner, name, number);
    };
    const boundedCheck = () =>
      openClawReviewCheck(
        deps,
        f.manifest,
        f.root,
        undefined,
        new DiscoveryBudget(1300, undefined, () => clock),
      );
    await boundedCheck();
    assert.equal(healthyReads, 0);
    await boundedCheck();
    assert.ok(healthyReads > 0, 'later request must get a turn despite the same stalled prefix');
    provider.discoverReviewRequests = slowSearch;
    provider.getItem = async (owner, name, number) => {
      if (number === 2) throw new DOMException('fixture timeout', 'TimeoutError');
      return getItem(owner, name, number);
    };
    provider.getReviewCI = async () => {
      throw new DOMException('fixture timeout', 'TimeoutError');
    };
    const scanWithTimeout = await call('scan');
    assert.equal(scanWithTimeout.status, 'partial');
    const timedOut = await call('next');
    assert.match(String('presentation' in timedOut && timedOut.presentation), /review-timeout-ci/u);
    assert.doesNotMatch(
      String('presentation' in scanWithTimeout && scanWithTimeout.presentation),
      /Waiting for CI/u,
    );
    provider.getReviewCI = async () => ci;
    assert.match(
      String('presentation' in scanWithTimeout && scanWithTimeout.presentation),
      /review-timeout-pull-request/u,
    );
    provider.discoverReviewRequests = discover;
    provider.getItem = getItem;
  });

  it('reports waiting once and opens one review after ci settles without preparing a checkout', async () => {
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
    assert.ok('presentation' in failed && String(failed.presentation).includes('❌ SCAN BLOCKED'));
    provider.discoverReviewRequests = discover;
    event.at = at + 1;
    ci.state = 'running';
    assert.equal((await check()).changed, true);
    const lookupCI = provider.getReviewCI;
    provider.getReviewCI = async () => assert.fail('scan must leave CI polling to next');
    await call('scan');
    provider.getReviewCI = lookupCI;
    const waiting = await call('next');
    assert.match(String('presentation' in waiting && waiting.presentation), /Waiting for CI/u);
    const repeatedNext = await call('next');
    assert.doesNotMatch(
      String('presentation' in repeatedNext && repeatedNext.presentation),
      /Waiting for CI/u,
    );
    assert.equal(f.creates().length, 0);
    assert.equal((await check()).changed, false);
    const unchanged = await call('scan');
    assert.doesNotMatch(
      String('presentation' in unchanged && unchanged.presentation),
      /Waiting for CI/u,
    );
    ci.state = 'settled';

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
    const { journal: reviewJournal } = await f.service.scope(f.manifest, f.root);
    const getCI = provider.getReviewCI;
    provider.getReviewCI = async (...args) => {
      provider.getReviewCI = getCI;
      await reviewJournal.exclusive(async (state, save) => {
        state.discoveryProgress = { pending: true, reported: false, sources: 2 };
        await save();
      }, false);
      return getCI(...args);
    };
    const published = await publish('publish');
    assert.equal((await reviewJournal.read()).discoveryProgress?.sources, 2);
    assert.equal(published.status, 'published');
    assert.ok(
      'presentation' in published &&
        String(published.presentation).includes('@operator Repair the failing assertion.'),
    );
    const listReviews = provider.reviews.listReviews.bind(provider.reviews);
    provider.reviews.listReviews = async (...args) => {
      await reviewJournal.exclusive(async () => true, false);
      return listReviews(...args);
    };
    const reconciled = await publish('reconcile');
    provider.reviews.listReviews = async () => ({ values: [], nextPage: 1 });
    assert.equal((await publish('reconcile')).status, 'publication-uncertain');
    assert.ok((await f.record()).reviewPublication?.receipt);
    provider.reviews.listReviews = listReviews;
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
    const { journal } = await f.service.scope(f.manifest, f.root);
    provider.listIssueComments = async () => {
      await journal.exclusive(async () => true, false);
      return { comments: [comment], truncated: false };
    };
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
