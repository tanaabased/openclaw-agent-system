import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type {
  OpenClawPluginApi,
  OpenClawPluginToolFactory,
} from 'openclaw/plugin-sdk/plugin-entry';

import AutomationLifecycleAuthority from '../agent/automations/automation-lifecycle-authority.ts';
import registerAutomationLifecycleHooks from '../core/automation-lifecycle-hook.ts';
import createDispatchTool from '../tools/dispatch/tool.ts';
import openclawDispatchFixture from './openclaw-dispatch-fixture.ts';
import { reservedIssuePickup } from './issue-pickup-fixture.ts';
import { reviewFixture } from './github-review-fixtures.ts';
import { reviewEventState } from '../channels/github/provider/review-draft.ts';
import type { GitHubPullRequestReview } from '../channels/github/provider/review-types.ts';
import { account, fixturePullRequest } from './github-intake-fixture.ts';
import GitHubWorkEventClient from '../channels/github/provider/work-event-client.ts';
import observeReview, { coveredReviewRequest } from '../agent/tasks/review/review-observation.ts';
import openClawReviewCheck from '../agent/tasks/review/openclaw-review-check.ts';
import NotificationResetStore from '../agent/notification-reset-state.ts';
import { reviewKey } from '../agent/tasks/review/review-admission.ts';
import reviewClaimSource from '../agent/tasks/review/review-claim-source.ts';
import { selectAssignmentClaim } from '../agent/tasks/dispatch/assignment-claim.ts';
import DiscoveryBudget from '../agent/discovery-budget.ts';
import type { ReviewCI } from '../channels/github/provider/review-ci.ts';

describe('openclaw independent review', () => {
  const f = openclawDispatchFixture();
  it('keeps a moved reviewer blocked while starting another eligible review', () =>
    routeReviews(true));
  it('routes a ready first review independently of comments and pending reviewer delivery', () =>
    routeReviews(false));

  for (const scenario of ['fresh', 'pending', 'matching', 'shared'] as const)
    it(`retires only verified idle reviewer chats: ${scenario}`, () =>
      routeReviews(false, scenario));

  async function routeReviews(
    moved: boolean,
    retirement?: 'fresh' | 'pending' | 'matching' | 'shared',
  ) {
    const firstRevision = fixturePullRequest(f.fixture);
    firstRevision.draft = false;
    const feedbackPR = {
      ...f.fixture.item,
      itemType: 'pull-request' as const,
      pullRequest: firstRevision,
      number: 6,
    };
    const ciPR = {
      ...structuredClone(feedbackPR),
      number: 7,
      nodeId: 'PR_waiting',
      databaseId: 21,
    };
    f.multiple = true;
    f.consumeSend = true;
    f.enableClaims('local');
    const policy = f.manifest.github!.notifications!;
    delete policy.issueAssignment;
    policy.maxConcurrentItems = 2;
    policy.reviewRequest = { allowed: [account] };
    const provider = new GitHubWorkEventClient({
      identity: account,
      execute: async () => {
        throw new Error('unexpected provider call');
      },
    });
    const deps = f.service.dependencies;
    deps.connect = async () => provider;
    deps.reviewBaseline = async () => 1;
    deps.reviewOccurrence = async () => 1;
    provider.getRepository = f.fixture.client.getRepository;
    provider.resolveIdentities = async (ids) => ids.map(() => account);
    provider.resolveIdentity = async () => account;
    provider.getItem = async (_owner, _name, number) =>
      number === feedbackPR.number ? feedbackPR : ciPR;
    provider.getReviewRoutingContext = async (_owner, _name, number) => ({
      source: `https://github.com/owner/repo/pull/${number}`,
      ...(number === feedbackPR.number
        ? { linkedIssueStatus: 'unique' as const, linkedIssueNumber: 82 }
        : { linkedIssueStatus: 'ambiguous' as const }),
    });
    let searched = [feedbackPR];
    provider.discoverReviewRequests = async () => ({
      candidates: searched.map(({ nodeId, databaseId, number, updatedAt }) => ({
        nodeId,
        databaseId,
        number,
        updatedAt,
        itemType: 'pull-request',
        repositoryPath: '/repos/owner/repo',
      })),
      truncated: false,
      incomplete: false,
      totalCount: searched.length,
      nextPage: 1,
    });

    let revisionRequested = false;
    provider.reviewRequests.current = provider.reviewRequests.latest = async (
      _owner,
      _name,
      number,
    ) => {
      return {
        nodeId:
          revisionRequested && number === feedbackPR.number ? 'E_revision' : `E_review_${number}`,
        databaseId: number,
        event: 'review_requested',
        createdAt: new Date(1000).toISOString(),
        requester: account,
        reviewer: account,
      };
    };

    const comment = {
      nodeId: 'C_deferred_feedback',
      databaseId: 82,
      author: account,
      body: '@receiver please check the revised assertion.',
      bodyTruncated: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    provider.listIssueComments = async (_owner, _name, number) => {
      if (number !== feedbackPR.number) return { comments: [], truncated: false };
      return { comments: [comment], truncated: false };
    };
    provider.getIssueComment = async () => comment;
    provider.reviews.listReviews = async () => ({ values: [], nextPage: 1 });
    provider.reviews.listComments = async () => ({ values: [], nextPage: 1 });
    const ciReads: string[] = [];
    let firstRunning = false;
    let secondRunning = true;
    provider.getReviewCI = async (_owner, _name, number, head) => {
      const first = number === feedbackPR.number;
      if (!first) ciReads.push(head);
      return {
        head,
        state: (first ? firstRunning : secondRunning) ? 'running' : 'settled',
        passing: false,
      };
    };
    const call = (operation: string, input: Record<string, unknown> = {}) =>
      f.service.runModel(
        f.manifest,
        f.root,
        { ...f.coordinator, jobId: 'review-job' },
        { action: 'review', operation, ...input },
      );
    const prepare = (number: number) =>
      call('prepare', {
        target: `https://github.com/owner/repo/pull/${number}`,
        assessment: { complexity: 'low', reason: 'Review the current failed checks.' },
      });
    // A competing scan admits the same review after the outer scan takes its snapshot.
    const discover = provider.discoverReviewRequests;
    provider.discoverReviewRequests = async (...args) => {
      provider.discoverReviewRequests = discover;
      await call('scan');
      return discover(...args);
    };
    const competing = await call('scan');
    assert.match(
      String('presentation' in competing && competing.presentation),
      /admission.*review record changed/,
    );
    const { journal: admitted } = await f.service.scope(f.manifest, f.root);
    assert.equal((await admitted.read()).records.filter((r) => r.reviewAdmission).length, 1);
    assert.equal((await call('next')).status, 'routing-required');
    await assert.rejects(call('prepare'), { code: 'review-prepare-target-required' });
    await assert.rejects(prepare(99), /review-target-unavailable/);
    assert.equal(f.sends().length, 0);
    if (!moved) {
      // draft conversion after routing must stop even explicitly targeted preparation.
      firstRevision.draft = true;
      assert.equal((await prepare(feedbackPR.number)).status, 'draft');
      assert.equal(f.creates().length, 0);
      assert.equal(f.sends().length, 0);
      firstRevision.draft = false;
      assert.equal((await call('next')).status, 'routing-required');
    }
    assert.equal((await prepare(feedbackPR.number)).status, 'delivered');
    const existing = await f.record();
    assert.equal(existing.request?.label, '#6: REVIEW #82');
    const reviewer = existing.threadId!;
    comment.createdAt = comment.updatedAt = new Date(existing.createdAt + 1).toISOString();
    const { journal } = await f.service.scope(f.manifest, f.root);
    if (retirement) {
      const operator = { ...f.child, runId: 'retire' };
      f.sessions.set(operator.sessionKey, { sessionId: operator.sessionId });
      f.histories.set(operator.sessionKey, {
        active: true,
        inputReceipts: [],
        messages: [
          {
            role: 'user',
            content: 'Retire review',
            __openclaw: {
              id: 'input',
              runId: 'retire',
              idempotencyKey: 'retire:user',
              senderIsOwner: true,
            },
          },
        ],
      });
      deps.now = Date.now;
      deps.worktrees.cleanupGitHub = async () => assert.fail('review owns no checkout');
      const retire = () =>
        f.service.run(
          f.manifest,
          f.root,
          operator,
          {
            action: 'review',
            operation: 'retire',
            target: 'https://github.com/owner/repo/pull/6',
          },
          true,
        );
      const session = f.sessions.get(reviewer)!;
      const history = f.histories.get(reviewer)!;
      history.active = false;
      if (retirement !== 'matching') session.spawnedCwd = join(f.root, 'project');
      if (retirement === 'shared') {
        searched = [ciPR];
        await call('scan');
        await journal.transaction(async (state, save) => {
          const peer = state.records.find((r) => r.reviewAdmission?.issue.number === ciPR.number)!;
          assert.notEqual(peer.issueKey, existing.issueKey);
          assert.equal(peer.threadId, undefined);
          peer.request = { ...existing.request!, idempotencyKey: peer.id };
          peer.context = existing.context;
          peer.routing = existing.routing;
          peer.sessionCreation = {
            attempted: false,
            sourceSessionId: f.coordinator.sessionId,
            sourceRunId: f.coordinator.runId,
            sourceToolCallId: f.coordinator.toolCallId,
          };
          await save();
        });
        assert.equal((await retire()).status, 'retirement-pending');
        assert.ok(!f.calls.some(({ method }) => method === 'sessions.patch'));
        return;
      }
      if (retirement === 'pending') {
        feedbackPR.state = 'closed';
        const original = session.sessionId;
        session.sessionId = 'replacement';
        assert.equal((await retire()).status, 'retirement-pending');
        session.sessionId = original;
        history.active = true;
        assert.equal((await retire()).status, 'retirement-pending');
        assert.ok(!session.archived);
        history.active = false;
        f.terminalInputs = [{ id: 'waiting', state: 'queued' }];
        assert.equal((await retire()).status, 'retirement-pending');
        f.terminalInputs = [];
      }
      const result = await retire();
      assert.equal(result.status, 'retired', JSON.stringify(result));
      assert.equal(session.archived, true);
      if (retirement !== 'matching') {
        assert.equal('workspaceRetained' in result && result.workspaceRetained, true);
        assert.ok('retirement' in result && !result.retirement?.worktreeRemovedAt);
      }
      await assert.rejects(retire(), /review-target-unavailable/);
      assert.equal(f.calls.filter(({ method }) => method === 'sessions.patch').length, 1);
      return;
    }
    const completed = await call('next');
    assert.equal(completed.status, 'unchanged');
    const card = String('presentation' in completed && completed.presentation);
    assert.equal(card.match(/^> ## /gmu)?.length, 1);
    assert.match(card, /admission.*review record changed/);
    assert.match(card, /\*\*Review:\*\* .*\]\(\/chat\//u);
    assert.match(card, /Active:\*\* 1 review chat/);
    assert.equal(f.sends().length, 1);
    searched = [ciPR];
    if (moved) {
      f.session!.spawnedCwd = join(f.root, '..');
      feedbackPR.pullRequest.headSha = '8'.repeat(40);
      f.histories.get(reviewer)!.active = false;
      const drift = await call('next');
      assert.equal(drift.status, 'obstacles');
      const warning = String('presentation' in drift && drift.presentation);
      assert.match(warning, /dispatch-session-mismatch.*workspace.*restore/i);
      assert.ok(!warning.includes(f.root));
      assert.equal(f.sends().length, 1);
      secondRunning = false;
      await call('scan');
      assert.equal((await call('next')).status, 'routing-required');
      assert.equal((await prepare(ciPR.number)).status, 'delivered');
      assert.equal(f.creates().length, 2);
      assert.equal(f.sends().length, 2);
      assert.notEqual(f.session!.key, reviewer);
      return;
    }
    const search = provider.discoverReviewRequests;
    let retirementFinished = false;
    provider.discoverReviewRequests = async (...args) => {
      await journal.exclusive(
        async () => {
          retirementFinished = true;
        },
        false,
        'retirement-effects',
      );
      return search(...args);
    };
    await call('scan');
    assert.ok(
      retirementFinished,
      'retirement must acquire the lock before the provider read returns',
    );
    provider.discoverReviewRequests = search;
    assert.equal(f.creates().length, 1, 'known running ci holds the new reviewer');
    searched = [];
    ciReads.length = 0;
    firstRunning = true;
    secondRunning = false;
    // The scheduled check observes fresh CI before next reuses the observation.
    assert.equal((await openClawReviewCheck(deps, f.manifest, f.root)).changed, true);
    assert.equal((await call('scan')).status, 'observed');
    await journal.transaction(async (state, save) => {
      delete state.records.find((r) => r.id === existing.id)!.lifecycleCheckedAt;
      await save();
    });
    const itemBeforePoll = provider.getItem;
    const newerPoll = Date.now();
    let interleaved = false;
    provider.getItem = async (...args) => {
      if (!interleaved && args[2] === feedbackPR.number) {
        interleaved = true;
        await journal.transaction(async (state, save) => {
          const live = state.records.find((r) => r.id === existing.id)!;
          live.lifecycleCheckedAt = newerPoll;
          live.reviewPublication = {
            head: feedbackPR.pullRequest.headSha,
            draft: { event: 'APPROVE', body: 'Ready.', comments: [] },
            attempted: true,
            receipt: { databaseId: 83, nodeId: 'PRR_83' },
          };
          await save();
        });
      }
      return itemBeforePoll(...args);
    };
    const routedPeer = await call('next');
    provider.getItem = itemBeforePoll;
    assert.equal(interleaved, true);
    assert.equal(routedPeer.status, 'routing-required');
    assert.equal(
      'target' in routedPeer && routedPeer.target,
      `https://github.com/owner/repo/pull/${ciPR.number}`,
    );
    const preserved = await f.record(reviewer);
    assert.equal(preserved.lifecycleCheckedAt, newerPoll);
    assert.equal(preserved.reviewPublication?.receipt?.databaseId, 83);
    assert.deepEqual(
      ciReads,
      [ciPR.pullRequest.headSha],
      'reuse the fresh settled scan for routing',
    );

    await journal.transaction(async (state, save) => {
      const pending = state.records.find((r) => r.id === existing.id)!;
      pending.claimId = 1;
      pending.claimAcceptancePending = {
        commentId: 1,
        sessionId: pending.sessionCreation!.sessionId!,
      };
      await save();
    });
    const peer = await call('next');
    assert.equal(peer.status, 'routing-required');
    assert.equal(
      'target' in peer && peer.target,
      `https://github.com/owner/repo/pull/${ciPR.number}`,
    );
    assert.ok((await f.record(reviewer)).claimAcceptancePending);
    await journal.transaction(async (state, save) => {
      const pending = state.records.find((r) => r.id === existing.id)!;
      delete pending.claimId;
      delete pending.claimAcceptancePending;
      await save();
    });

    const nextHead = '7'.repeat(40);
    ciPR.pullRequest.headSha = nextHead;
    secondRunning = true;
    assert.equal((await call('next')).status, 'unchanged');
    assert.equal(ciReads.at(-1), nextHead, 'a new head needs a live ci decision');
    assert.equal((await prepare(ciPR.number)).status, 'waiting-ci');
    assert.equal(f.creates().length, 1);

    const now = Date.now;
    secondRunning = false;
    try {
      Date.now = () => now() + 61_000;
      assert.equal((await call('next')).status, 'routing-required');
    } finally {
      Date.now = now;
    }
    f.consumeSend = false;
    const pending = await prepare(ciPR.number);
    assert.equal(pending.status, 'pending');
    assert.match(
      String('presentation' in pending && pending.presentation),
      /🔎[\s\S]*Reviewer delivery awaiting confirmation/u,
    );
    assert.doesNotMatch(String('presentation' in pending && pending.presentation), /⚠️|❌/u);
    // Leave PR 7's original receipt pending. A new head on PR 6 needs no new request.
    feedbackPR.pullRequest.headSha = '8'.repeat(40);
    firstRunning = false;
    f.histories.get(reviewer)!.active = false;
    const pendingReceipts = f.inputReceipts;
    f.consumeSend = true;
    // The PR changes after the coordinator saves its attempt but before chat.send.
    const beforeRevision = await f.record(reviewer);
    const currentItem = provider.getItem;
    provider.getItem = async (...args) => {
      if (args[2] === feedbackPR.number) {
        const live = await f.record(reviewer);
        if (live.nativeTurns?.some((entry) => entry.role === 'review')) {
          provider.getItem = currentItem;
          feedbackPR.pullRequest.headSha = '9'.repeat(40);
        }
      }
      return currentItem(...args);
    };
    const stale = await call('next');
    assert.match(JSON.stringify(stale), /review-evidence-changed/);
    assert.equal(f.sends().length, 2);
    const unsent = await f.record(reviewer);
    assert.deepEqual(unsent.nativeTurns, beforeRevision.nativeTurns);
    assert.equal(unsent.reviewObservation, beforeRevision.reviewObservation);
    assert.deepEqual(unsent.reviewAdmission, beforeRevision.reviewAdmission);
    assert.deepEqual(unsent.reviewPublication, beforeRevision.reviewPublication);

    // A fast reviewer can publish before chat.send returns to the coordinator.
    f.afterSend = async () => {
      await journal.transaction(async (state, save) => {
        const live = state.records.find((r) => r.id === existing.id)!;
        revisionRequested = true;
        const observed = await observeReview(live.reviewAdmission!, provider, policy, true);
        assert.equal(observed.status, 'ready');
        assert.notEqual(observed.fingerprint, live.reviewObservation);
        live.reviewPublication = {
          coveredRequest: coveredReviewRequest(live.reviewObservation, observed.fingerprint),
          head: feedbackPR.pullRequest.headSha,
          draft: { event: 'APPROVE', body: 'Revision ready.', comments: [] },
          attempted: true,
          receipt: { databaseId: 85, nodeId: 'PRR_85' },
        };
        await save();
      });
    };
    const revision = await call('next');
    f.afterSend = undefined;
    assert.equal((await f.record(reviewer)).reviewPublication?.receipt?.databaseId, 85);
    assert.equal(revision.status, 'delivered');
    assert.equal('target' in revision && revision.target, 'https://github.com/owner/repo/pull/6');
    assert.equal((await f.record(reviewer)).reviewAdmission!.head, feedbackPR.pullRequest.headSha);
    pendingReceipts.splice(0);
    // The reviewer publishes while the coordinator is confirming the original input.
    const readItem = provider.getItem;
    provider.getItem = async (...args) => {
      if (args[2] === ciPR.number) {
        provider.getItem = readItem;
        await journal.transaction(async (state, save) => {
          const live = state.records.find((r) => r.id !== existing.id && r.reviewAdmission)!;
          live.reviewPublication = {
            head: nextHead,
            draft: { event: 'APPROVE', body: 'Ready.', comments: [] },
            attempted: true,
            receipt: { databaseId: 84, nodeId: 'PRR_84' },
          };
          await save();
        });
      }
      return readItem(...args);
    };
    assert.equal((await prepare(ciPR.number)).status, 'delivered');
    const confirmed = (await journal.read()).records.find(
      (r) => r.id !== existing.id && r.reviewAdmission,
    )!;
    assert.equal(confirmed.reviewPublication?.receipt?.databaseId, 84);
    assert.equal(
      confirmed.nativeTurns?.some((e) => e.role === 'review'),
      false,
    );
    assert.equal((await call('next')).status, 'unchanged');
    assert.equal(f.creates().length, 2);
    assert.equal(f.sends().length, 3);

    // A due retirement must wake lifecycle even if unrelated discovery cannot finish.
    const at = deps.now!();
    await journal.transaction(async (state, save) => {
      const record = state.records.find((r) => r.id === existing.id)!;
      record.lifecycleCheckedAt = at - 60000;
      record.retirement = {
        reason: 'issue-closed',
        at,
        checkedAt: at,
        eligibleAt: at,
        intakeId: existing.id,
      };
      await save();
    });
    let discoveryStarted = false;
    provider.discoverReviewRequests = async () => {
      discoveryStarted = true;
      return new Promise<never>(() => {});
    };
    assert.equal((await openClawReviewCheck(deps, f.manifest, f.root)).changed, true);
    assert.equal(discoveryStarted, false);
    provider.discoverReviewRequests = search;
    assert.equal((await call('next')).status, 'unchanged');
    assert.equal((await f.record(reviewer)).retirement, undefined, 'reopened PR stays live');

    ciPR.state = 'closed';
    ciReads.length = 0;
    using db = new DatabaseSync(join(f.root, 'storage', f.manifest.agent.id + '.sqlite'));
    db.exec(
      "INSERT INTO dispatch_records(scope,id,position,intake_id,data) SELECT scope,'unrelated',999,'assignment','broken' FROM dispatch_records LIMIT 1",
    );
    assert.equal(db.prepare('SELECT changes() AS n').get()!.n, 1);
    assert.equal((await openClawReviewCheck(deps, f.manifest, f.root)).changed, true);
    assert.deepEqual(ciReads, [], 'closure wakes the coordinator without a ci read');
    db.prepare(
      "UPDATE dispatch_records SET data=json_set(data,'$.reviewAdmission.id','invalid') WHERE id=?",
    ).run(existing.id);
    await assert.rejects(
      openClawReviewCheck(deps, f.manifest, f.root),
      /dispatch-task-record-invalid/,
    );
  }

  for (const raceAcceptance of [null, 'retirement-first', 'acceptance-first'])
    it(
      raceAcceptance
        ? `orders review claim acceptance and retirement: ${raceAcceptance}`
        : 'finishes an overlapping assignment pass while preserving one waiting notice and review',
      async () => {
        const assignedIssue = structuredClone(f.fixture.item);
        const pr = fixturePullRequest(f.fixture);
        f.fixture.item.number = 6;
        pr.draft = false;
        f.fixture.item.title = 'Cloud Canon skill exclusions';
        f.enableClaims('local');
        f.consumeSend = true;
        const deps = f.service.dependencies;
        const assignmentProvider = await deps.connect(
          { manifest: f.manifest, workspaceDir: f.root },
          new AbortController().signal,
        );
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
        provider.listAssignmentEvents = f.fixture.client.listAssignmentEvents;
        provider.getItemContext = assignmentProvider.getItemContext.bind(assignmentProvider);
        provider.getItem = (owner, repository, number) =>
          number === assignedIssue.number
            ? Promise.resolve(assignedIssue)
            : f.fixture.client.getItem(owner, repository, number);
        provider.resolveIdentities = async (ids) => ids.map(() => account);
        provider.resolveIdentity = async () => account;
        provider.discoverReviewRequests = async () => ({
          candidates: [
            {
              nodeId: f.fixture.item.nodeId,
              databaseId: 20,
              itemType: 'pull-request',
              number: f.fixture.item.number,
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
        let requestedAt = at - 1;
        let requestId = 'E_review';
        provider.reviewRequests.current = provider.reviewRequests.latest = async () => ({
          nodeId: requestId,
          databaseId: 33,
          event: 'review_requested',
          createdAt: new Date(requestedAt).toISOString(),
          requester: account,
          reviewer: account,
        });
        const ci: ReviewCI = { head: pr.headSha, state: 'running', passing: false };
        provider.getReviewCI = async () => ci;
        const target = 'https://github.com/owner/repo/pull/6';
        provider.getReviewRoutingContext = async () => ({
          source: target,
          linkedIssueStatus: 'ambiguous',
        });
        deps.connect = async () => provider;
        deps.reviewBaseline = async () => at;
        deps.reviewOccurrence = async () => 1;
        f.manifest.github!.notifications!.reviewRequest = { allowed: [account] };
        const check = () =>
          openClawReviewCheck(deps, f.manifest, f.root, AbortSignal.timeout(5000));
        const call = (operation: string, input: Record<string, unknown> = {}) =>
          f.service.runModel(
            f.manifest,
            f.root,
            { ...f.coordinator, jobId: 'review-job' },
            { action: 'review', operation, ...input },
          );
        assert.equal((await check()).changed, false);
        ci.state = 'settled';
        for (const time of [at - 1, at]) {
          requestedAt = time;
          assert.equal((await check()).changed, false);
          await call('scan');
          const empty = await call('next');
          assert.equal(empty.status, 'unchanged');
          assert.ok(
            'presentation' in empty &&
              String(empty.presentation).includes('REVIEW REQUESTS CHECKED'),
          );
          assert.doesNotMatch(String(empty.presentation), /Active:/);
          assert.match(String(empty.presentation), /Slots:\*\* 0\/\d+ occupied/);
        }
        const discover = provider.discoverReviewRequests;
        provider.discoverReviewRequests = async () => {
          throw new Error('provider unavailable');
        };
        const failed = await call('scan');
        assert.equal(failed.status, 'failed');
        assert.ok(
          'presentation' in failed && String(failed.presentation).includes('❌ SCAN BLOCKED'),
        );
        provider.discoverReviewRequests = discover;
        requestedAt = at + 1;
        ci.state = 'running';
        assert.equal((await check()).changed, true);
        const originalItem = provider.getItem;
        const originalTimeline = provider.reviewRequests.current;
        let timelineReads = 0;
        let elapsed = 0;
        let itemReads = 0;
        provider.getItem = async (...args) => {
          itemReads++;
          // Leave 200ms in the idle discovery slice, too little to start another read.
          elapsed += 1700;
          return originalItem(...args);
        };
        provider.reviewRequests.current = async (...args) => {
          timelineReads++;
          return originalTimeline(...args);
        };
        const boundedPoll = () =>
          openClawReviewCheck(
            deps,
            f.manifest,
            f.root,
            undefined,
            new DiscoveryBudget(2000, undefined, () => elapsed),
          );
        const quiet = await boundedPoll();
        assert.equal(quiet.changed, false);
        assert.ok('outcome' in quiet && quiet.outcome === 'partial');
        assert.deepEqual(quiet.obstacles, []);
        assert.equal(timelineReads, 0);
        assert.deepEqual(quiet.diagnostic?.deferred, [
          { target, operation: 'request-timeline', started: false, remainingMs: 200 },
        ]);
        assert.equal((await boundedPoll()).changed, true);
        assert.equal(itemReads, 1, 'the same slow PR read must not consume the second poll');
        assert.equal(timelineReads, 1);

        // A newer search revision invalidates unfinished details. The current request
        // can also disappear while discovery is paused.
        assert.equal((await boundedPoll()).changed, false);
        const previousRevision = f.fixture.item.updatedAt;
        f.fixture.item.updatedAt = new Date(Date.parse(previousRevision) + 1000).toISOString();
        assert.equal((await boundedPoll()).changed, false);
        assert.equal(itemReads, 3);
        provider.reviewRequests.current = async () => undefined;
        const removed = await boundedPoll();
        assert.equal(removed.changed, false);
        assert.ok('outcome' in removed && removed.outcome === 'observed');
        assert.equal(itemReads, 3);
        f.fixture.item.updatedAt = previousRevision;
        provider.getItem = originalItem;
        provider.reviewRequests.current = originalTimeline;
        // The coordinator's manual scan uses the wall clock. Spend its candidate slice
        // on the PR read and verify the operator sees partial coverage in either debug mode.
        const now = Date.now;
        const previousDebug = f.manifest.debug;
        let offset = 0;
        try {
          Date.now = () => now() + offset;
          provider.getItem = async (...args) => {
            offset += 59000;
            return originalItem(...args);
          };
          for (const debug of [false, true]) {
            f.manifest.debug = debug;
            f.fixture.item.updatedAt = new Date(
              Date.parse(f.fixture.item.updatedAt) + 1000,
            ).toISOString();
            const partial = await call('scan');
            assert.equal(partial.status, 'partial');
            assert.ok('presentation' in partial);
            assert.match(String(partial.presentation), /review requests checked — partial scan/i);
            assert.equal(String(partial.presentation).includes('request-timeline'), debug);
            assert.doesNotMatch(String(partial.presentation), /⚠️|❌/u);
          }
        } finally {
          Date.now = now;
          f.manifest.debug = previousDebug;
          f.fixture.item.updatedAt = previousRevision;
          provider.getItem = originalItem;
        }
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
        assert.ok(
          stalledPage.obstacles.some(({ code }) => code === 'review-timeout-request-search'),
        );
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
          return {
            ...result,
            candidates: [{ ...candidate!, number: 2 }, candidate!],
            totalCount: 2,
          };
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
        assert.deepEqual(partialCheck.obstacles, []);
        assert.ok(
          partialCheck.diagnostic?.deferred.some(
            (read) =>
              read.target?.endsWith('/pull/2') && read.operation === 'pull-request' && read.started,
          ),
        );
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
          if (number !== f.fixture.item.number) {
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
        assert.ok(
          healthyReads > 0,
          'later request must get a turn despite the same stalled prefix',
        );
        provider.discoverReviewRequests = slowSearch;
        provider.getItem = async (owner, name, number) => {
          if (number === 2) throw new DOMException('fixture timeout', 'TimeoutError');
          return getItem(owner, name, number);
        };
        provider.getReviewCI = async () => {
          throw new DOMException('fixture timeout', 'TimeoutError');
        };
        f.fixture.item.updatedAt = new Date(Date.parse(previousRevision) + 1000).toISOString();
        const scanWithTimeout = await call('scan');
        assert.equal(scanWithTimeout.status, 'partial');
        assert.match(
          String('presentation' in scanWithTimeout && scanWithTimeout.presentation),
          /review-timeout-ci/u,
        );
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
        // Change the selected review after the provider read starts. A ready CI result
        // from that snapshot must not authorize routing or create a reviewer.
        const { journal } = await f.service.scope(f.manifest, f.root);
        provider.getReviewCI = async () => {
          await journal.exclusive(async (state, save) => {
            state.records.find((record) => record.reviewAdmission)!.reviewWaitingNotice = true;
            await save();
          });
          return { ...ci, state: 'settled' };
        };
        const stale = await call('next');
        assert.equal(stale.status, 'obstacles');
        assert.equal(
          (await journal.read()).records.find((r) => r.reviewAdmission)?.context,
          undefined,
        );
        assert.equal(f.creates().length, 0);
        await journal.exclusive(async (state, save) => {
          delete state.records.find((record) => record.reviewAdmission)!.reviewWaitingNotice;
          await save();
        });
        f.fixture.item.updatedAt = new Date(
          Date.parse(f.fixture.item.updatedAt) + 1000,
        ).toISOString();
        const readingChecks = Promise.withResolvers<void>();
        const resumeChecks = Promise.withResolvers<void>();
        provider.getReviewCI = async () => {
          readingChecks.resolve();
          await resumeChecks.promise;
          return ci;
        };
        const review = call('next');
        let assignment: ReturnType<typeof f.service.run> | undefined;
        try {
          await Promise.race([
            readingChecks.promise,
            review.then(() => assert.fail('review did not reach its ci check')),
          ]);
          assignment = f.service.run(f.manifest, f.root, f.coordinator, { action: 'next' });
          assert.equal((await assignment).status, 'routing-required');
        } finally {
          resumeChecks.resolve();
          await Promise.allSettled([review, assignment]);
        }
        const waiting = await review;
        assert.equal(waiting.status, 'unchanged');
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
        // Force a due review lifecycle check, then interleave an assignment checkpoint
        // during its provider read, before the lifecycle bookkeeping is saved.
        await journal.transaction(async (state, save) => {
          delete state.records.find((record) => record.reviewAdmission)!.lifecycleCheckedAt;
          await save();
        });
        provider.getItem = async (...args) => {
          provider.getItem = getItem;
          await journal.transaction(async (state, save) => {
            state.records.find((record) => record.reviewAdmission)!.context = 'newer review write';
            await save();
          });
          return getItem(...args);
        };
        await assert.rejects(call('next'), /private-state-snapshot-conflict/);
        const changed = (await journal.read()).records.find((record) => record.reviewAdmission)!;
        assert.equal(changed.context, 'newer review write');
        assert.equal(changed.lifecycleCheckedAt, undefined);
        assert.equal(f.creates().length, 0);
        provider.getItem = async (...args) => {
          provider.getItem = getItem;
          await journal.transaction(async (state, save) => {
            const review = state.records.find((record) => record.reviewAdmission)!;
            review.nativeInactive = !changed.nativeInactive;
            state.records.find((record) => !record.reviewAdmission)!.context =
              'independent assignment write';
            await save();
          });
          return getItem(...args);
        };
        const routingContext = provider.getReviewRoutingContext;
        provider.getReviewRoutingContext = async (...args) => {
          await journal.transaction(async (state, save) => {
            state.records.find((r) => !r.reviewAdmission)!.lifecycleCheckedAt = 123;
            state.records.find((r) => r.reviewAdmission)!.lifecycleCheckedAt = 456;
            await save();
          });
          return routingContext(...args);
        };
        const routed = await call('next');
        assert.equal(
          (await journal.read()).records.find((r) => r.reviewAdmission)?.nativeInactive,
          !changed.nativeInactive,
        );
        assert.equal(
          (await journal.read()).records.find((r) => !r.reviewAdmission)?.lifecycleCheckedAt,
          123,
        );
        assert.equal(routed.status, 'routing-required', JSON.stringify(routed));
        assert.equal(
          (await journal.read()).records.find((record) => !record.reviewAdmission)?.context,
          'independent assignment write',
        );
        const { store } = await f.service.scope(f.manifest, f.root);
        const pickup = await store.exclusive(async (state) =>
          reservedIssuePickup(structuredClone(state!.records[0]!), 'openclaw'),
        );
        const operation = pickup.operations[0]!;
        operation.phase = 'attempted';
        operation.attemptedAt = Date.now();
        delete operation.receipt;
        const claimClient = deps.claims!.connect(provider);
        const verifyClaim = claimClient.verify;
        claimClient.verify = async (...args) => {
          await verifyClaim(...args);
          await journal.transaction(async (state, save) => {
            state.issuePickup = pickup;
            await save();
          });
        };
        const full = await call('prepare', {
          target,
          assessment: { complexity: 'medium', reason: 'Review CI failure.' },
        });
        assert.equal(full.status, 'at-capacity');
        assert.equal(f.creates().length, 0);
        assert.equal(
          (await journal.read()).records.find((r) => r.reviewAdmission)?.request,
          undefined,
        );
        claimClient.verify = verifyClaim;
        await journal.transaction(async (state, save) => {
          delete state.issuePickup;
          await save();
        });
        let resetFenceEntered = false;
        let resetFenceError: unknown;
        f.onCreate = async () => {
          try {
            const reset = new NotificationResetStore(
              journal.scope,
              journal.contract.persistence.agentStorage,
            );
            await journal.exclusive(
              async () => {
                resetFenceEntered = true;
                await reset.exclusive(async (_record, save) => {
                  await save(
                    {
                      version: 1,
                      id: 'reset-test',
                      runtime: 'openclaw',
                      agentId: f.manifest.agent.id,
                      workspace: f.root,
                      scope: journal.scope,
                      purge: false,
                      fresh: true,
                      createdAt: Date.now(),
                      phase: 'pause',
                      automation: '{}',
                      inventory: '{}',
                      resources: [],
                    },
                    await reset.inventoryCheckpoint(),
                  );
                });
              },
              false,
              'notification-reset-fence',
            );
          } catch (error) {
            resetFenceError = error;
          }
          await journal.transaction(async (state, save) => {
            state.records.find((r) => !r.reviewAdmission)!.context = 'updated during native create';
            await save();
          });
        };
        f.lost = true;
        await assert.rejects(
          call('prepare', {
            target,
            assessment: { complexity: 'medium', reason: 'Review CI failure.' },
          }),
          /session-dispatch-create-request-unverified/,
        );
        f.onCreate = undefined;
        assert.equal(resetFenceEntered, true);
        assert.equal(
          (resetFenceError as Error)?.message,
          'notification-reset-session-creation-unresolved',
        );
        assert.equal(
          (await journal.read()).records.find((r) => !r.reviewAdmission)?.context,
          'updated during native create',
        );
        const originalSession = f.session?.sessionId;
        assert.ok(originalSession);
        assert.equal(f.sends().length, 0);
        f.lost = false;
        if (raceAcceptance) {
          const claim = {
            mode: 'swarm' as const,
            hasCapacity: true,
            source: reviewClaimSource((await f.record()).reviewAdmission!),
            client: claimClient,
            store: deps.claims!.store,
          };
          await selectAssignmentClaim({ ...claim, passId: 'first' });
          const owner = await selectAssignmentClaim({ ...claim, passId: 'second' });
          assert.equal(owner.status, 'owned');
          await journal.transaction(async (state, save) => {
            state.records.find((r) => r.reviewAdmission)!.claimId = owner.winnerId;
            await save();
          });
          if (raceAcceptance === 'retirement-first') {
            await journal.transaction(async (state, save) => {
              const review = state.records.find((r) => r.reviewAdmission)!;
              review.retirement = {
                reason: 'operator-requested',
                at,
                checkedAt: at,
                eligibleAt: at,
                intakeId: review.id,
              };
              await save();
            });
            let edits = 0;
            claimClient.update = async () => {
              edits++;
            };
            await call('next');
            assert.equal(edits, 0);
            assert.equal(f.sends().length, 0);
            return;
          }
          const update = claimClient.update.bind(claimClient);
          let edits = 0;
          claimClient.update = async (...args) => {
            await journal.exclusive(
              async (state, save) => {
                state.records.find((r) => !r.reviewAdmission)!.context =
                  'assignment during claim edit';
                await save();
              },
              false,
              'dispatch-commit',
            );
            const store = new NotificationResetStore(
              journal.scope,
              journal.contract.persistence.agentStorage,
            );
            await assert.rejects(
              store.exclusive(async (_record, save) => {
                await save(
                  {
                    version: 1,
                    id: 'reset',
                    runtime: 'openclaw',
                    agentId: f.manifest.agent.id,
                    workspace: f.root,
                    scope: journal.scope,
                    purge: false,
                    createdAt: at,
                    phase: 'pause',
                    automation: '{}',
                    inventory: '{}',
                    resources: [],
                  },
                  await store.inventoryCheckpoint(),
                );
              }),
              /notification-reset-claim-acceptance-unresolved/,
            );
            await journal.transaction(async (state, save) => {
              const review = state.records.find((r) => r.reviewAdmission)!;
              review.retirement = {
                reason: 'operator-requested',
                at,
                checkedAt: at,
                eligibleAt: at,
                intakeId: review.id,
              };
              await save();
            });
            await update(...args);
            edits++;
            throw new Error('acceptance-reply-lost');
          };
          await assert.rejects(
            call('prepare', {
              target,
              assessment: { complexity: 'medium', reason: 'Review CI failure.' },
            }),
            /acceptance-reply-lost/,
          );
          assert.ok((await f.record()).claimAcceptancePending);
          assert.equal((await call('next')).status, 'reconciled');
          assert.equal(edits, 1);
          assert.ok((await f.record()).retirement);
          assert.equal((await f.record()).claimAccepted, true);
          assert.equal((await f.record()).claimAcceptancePending, undefined);
          assert.equal(
            (await journal.read()).records.find((r) => !r.reviewAdmission)?.context,
            'assignment during claim edit',
          );
          assert.equal(f.sends().length, 0);
          return;
        }
        const started = await call('prepare', {
          target,
          assessment: { complexity: 'medium', reason: 'Review CI failure.' },
        });
        assert.equal((await f.record()).sessionCreation?.sessionId, originalSession);
        assert.equal((await f.record()).sessionCreation?.resetFence, undefined);
        assert.ok(
          'presentation' in started && String(started.presentation).includes('1 REVIEW STARTED'),
        );
        assert.equal((await f.record()).request?.label, '#6: REVIEW CLOUD CANON SKILL EXCLUSIONS');
        assert.ok(JSON.stringify(f.sends()).includes('Cloud Canon skill exclusions'));
        assert.equal(f.creates().length, 1);
        assert.equal(f.preparedWorktrees, 0);
        assert.equal(f.sends().length, 1);
        assert.equal((await check()).changed, false);
        const owner = (await f.record()).threadId!;
        const publish = (
          operation: 'context' | 'publish' | 'reconcile',
          draft: Record<string, unknown> = {
            event: 'REQUEST_CHANGES',
            body: '@operator Repair the failing assertion.',
            comments: [],
          },
        ) =>
          f.service.runModel(
            f.manifest,
            f.root,
            { ...f.child, sessionKey: owner, sessionId: String(f.session!.sessionId) },
            { action: 'review', operation, ...(operation === 'publish' ? { draft } : {}) },
          );
        const connect = deps.connect;
        deps.connect = async () => {
          await journal.exclusive(async () => {}, false, 'assignment-lifecycle');
          throw new Error('context-read-unlocked');
        };
        await assert.rejects(publish('context'), /context-read-unlocked/);
        deps.connect = connect;
        const context = await publish('context');
        assert.doesNotMatch(
          Reflect.get(context, 'instructions'),
          /create_attachment|attach_artifact/u,
        );
        assert.deepEqual(Reflect.get(context, 'reviewer'), {
          login: account.login,
          nodeId: account.nodeId,
        });
        const originalHead = pr.headSha;
        pr.headSha = ci.head = 'c'.repeat(40);
        assert.equal((await publish('publish')).status, 'review-superseded');
        assert.equal(reviews.length, 0);
        pr.headSha = ci.head = originalHead;
        const interfere = (change: 'owner' | 'peers' | 'check') => {
          const readCI = provider.getReviewCI;
          provider.getReviewCI = async (...args) => {
            provider.getReviewCI = readCI;
            await journal.exclusive(async () => {}, false, 'assignment-lifecycle');
            await journal.transaction(async (state, save) => {
              const selected = state.records.find((r) => r.threadId === owner)!;
              selected.lifecycleCheckedAt = (selected.lifecycleCheckedAt ?? 0) + 1;
              selected.nativeInactive = !selected.nativeInactive;
              if (change === 'owner') selected.sessionCreation!.sessionId = 'replacement-session';
              if (change === 'peers') {
                for (const [index, prefix] of ['d', 'e'].entries()) {
                  const peer = structuredClone(selected);
                  peer.id = prefix.repeat(64);
                  peer.reviewAdmission!.issue.nodeId += prefix;
                  peer.issueKey = reviewKey(peer.reviewAdmission!);
                  peer.reviewAdmission!.id = peer.id;
                  peer.reviewAdmission!.issue.number += index + 10;
                  peer.threadId = peer.request!.key = owner + prefix;
                  peer.nativeInactive = true;
                  state.records.push(peer);
                }
              }
              await save();
            });
            return readCI(...args);
          };
        };
        interfere('owner');
        await assert.rejects(publish('publish'), /private-state-snapshot-conflict/);
        assert.equal(reviews.length, 0);
        await journal.transaction(async (state, save) => {
          state.records.find((r) => r.threadId === owner)!.sessionCreation!.sessionId =
            String(originalSession);
          await save();
        });
        assert.equal((await publish('reconcile')).status, 'no-publication');
        assert.equal((await check()).changed, true);
        f.active = false;
        await call('next', { target });
        assert.equal(f.sends().length, 2);
        assert.equal((await publish('reconcile')).status, 'no-publication');
        assert.equal((await check()).changed, false);
        const originalSubmit = provider.reviews.submit.bind(provider.reviews);
        provider.reviews.submit = async (...args) => {
          assert.equal((await f.record()).reviewPublication?.attempted, true);
          await journal.exclusive(
            async () => {},
            false,
            'assignment-lifecycle',
            undefined,
            'unrelated-task',
          );
          await assert.rejects(
            journal.exclusive(async () => {}, false, 'notification-reset-fence'),
            {
              code: 'private-state-file-lock-busy',
            },
          );
          return originalSubmit(...args);
        };
        const lastCheck = (await f.record()).lifecycleCheckedAt ?? 0;
        // The author requests review after delivery, before the reviewer submits.
        requestId = 'E_during_review';
        interfere('peers');
        const published = await publish('publish');
        assert.equal((await f.record()).lifecycleCheckedAt, lastCheck + 1);
        const peers = (await journal.read()).records.filter((r) =>
          [owner + 'd', owner + 'e'].includes(r.threadId ?? ''),
        );
        assert.equal(peers.length, 2);
        assert.ok(peers.every((r) => r.nativeInactive));
        await journal.transaction(async (state, save) => {
          state.records = state.records.filter((r) => !peers.some((p) => p.id === r.id));
          await save();
        });
        assert.equal(published.status, 'published');
        assert.ok(
          'presentation' in published &&
            String(published.presentation).includes(
              '[@operator](https://github.com/operator) Repair the failing assertion.',
            ),
        );
        const reconciled = await publish('reconcile');
        assert.equal(reconciled.status, 'reconciled');
        assert.ok(
          'presentation' in reconciled && reconciled.presentation === published.presentation,
        );
        assert.equal(reviews.length, 1);
        f.active = false;
        assert.equal((await check()).changed, false);
        assert.equal((await call('next', { target })).status, 'unchanged');
        ci.changeFingerprint = 'changed-description';
        assert.equal((await check()).changed, true);
        await call('next', { target });
        assert.equal(f.sends().length, 3);
        assert.equal((await check()).changed, false);
        f.active = false;
        pr.headSha = ci.head = 'b'.repeat(40);
        ci.passing = true;
        // A PR with no checks can have identical CI evidence on two different commits.
        assert.equal((await check()).changed, true);
        await call('next');
        assert.equal(f.sends().length, 4);
        assert.equal((await f.record()).threadId, owner);
        assert.equal((await f.record()).reviewAdmission!.head, ci.head);
        assert.equal(f.creates().length, 1);
        assert.equal((await check()).changed, false);

        // Lose the response after GitHub accepts the new revision; recovery must only read.
        const submit = provider.reviews.submit.bind(provider.reviews);
        provider.reviews.submit = async (...args) => {
          await submit(...args);
          throw new Error('lost submit response');
        };
        requestId = 'E_before_lost_response';
        const retainedRun = f.child.runId;
        f.child.runId = 'later-review-turn';
        const approval = { event: 'APPROVE', body: 'Verified the repair.', comments: [] };
        await assert.rejects(publish('publish', approval), /review-draft-invalid|resolutions/u);
        assert.equal(reviews.length, 1);
        await assert.rejects(
          publish('publish', {
            ...approval,
            resolutions: [
              {
                source: reviews[0]!.url,
                disposition: 'addressed',
                evidence: 'The published revision fixes the assertion.',
              },
            ],
          }),
        );
        const listed = provider.reviews.listReviews;
        provider.reviews.listReviews = async () => ({ values: [], nextPage: 1 });
        assert.equal((await publish('reconcile')).status, 'publication-uncertain');
        assert.equal((await check()).changed, true);
        provider.reviews.listReviews = listed;
        const beforeRecovery = (await f.record()).lifecycleCheckedAt ?? 0;
        interfere('check');
        assert.equal((await publish('reconcile')).status, 'reconciled');
        assert.equal((await f.record()).lifecycleCheckedAt, beforeRecovery + 1);
        assert.equal(reviews.length, 2);
        f.child.runId = retainedRun;
        // A mention alone does not wake a formal reviewer.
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
        assert.equal((await check()).changed, false);
        assert.equal((await call('next')).status, 'unchanged');
        assert.equal(f.sends().length, before);
        await journal.transaction(async (state, save) => {
          delete state.records.find((record) => record.reviewAdmission)!.lifecycleCheckedAt;
          await save();
        });
        provider.getItem = async (...args) => {
          provider.getItem = getItem;
          await journal.reset('a'.repeat(64));
          return getItem(...args);
        };
        await assert.rejects(call('next'), /notification-reset-stale-operation/);
        assert.deepEqual((await journal.read()).records, []);
        assert.equal(f.creates().length, 1);
      },
    );
});
