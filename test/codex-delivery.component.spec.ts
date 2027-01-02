import sqliteAgentFixture from './sqlite-agent-fixture.ts';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codexDispatchNative } from '../agent/tasks/dispatch/codex-dispatch-native.ts';
import codexEntryContext from '../agent/tasks/context/codex-entry-context.ts';
import { issueKey } from '../agent/tasks/dispatch/dispatch-pending.ts';
import { discoverFeedback } from '../agent/tasks/feedback/feedback-source.ts';
import manualPullRequest from '../agent/tasks/dispatch/manual-pull-request.ts';
import { notificationAuthorityDigest } from '../agent/notification-authority.ts';
import {
  account,
  baseline,
  fixturePullRequest,
  intakeFixture,
  removeFixtureAssignment,
} from './github-intake-fixture.ts';

import announcementFixture from './delivery-announcement-fixture.ts';

import { automationHash } from '../agent/automation-hash.ts';
import runCodexDelivery, {
  codexDeliveryAttachment,
  CodexDeliveryFailure,
  type CodexDeliveryDependencies,
} from '../agent/tasks/delivery/codex-delivery.ts';
import type CodexDispatchStore from '../agent/tasks/dispatch/codex-dispatch-state.ts';
import { runCodexIntake } from '../agent/codex-intake.ts';
import { selectCodexTaskContext } from '../agent/tasks/context/codex-task-context.ts';
import { bindCodexWorkspace } from '../agent/identity/codex-workspace-binding.ts';
import { taskResponse } from '../agent/tasks/response/task-response.ts';

const id = 'd'.repeat(64);
const firstHead = 'a'.repeat(40);
const url = 'https://github.com/owner/repo/pull/7';
const manifest = {
  'schema-version': 1,
  agent: { id: 'receiver' },
  github: {
    username: 'receiver',
    'schema-version': 3,
    runtimes: ['codex'],
    routing: ['owner/*'],
    'issue-assignment': {
      mode: 'plan',
      allowed: [{ login: 'receiver', 'node-id': 'U_receiver' }],
      assignees: [] as Array<{ login: string; 'node-id': string }>,
      reviewers: [] as Array<{ login: string; 'node-id': string }>,
    },
  },
};
const result = (value: unknown) => ({
  exitCode: 0,
  stdout: 'HTTP/2 200 OK\n\n' + JSON.stringify(value),
  stderr: '',
  timedOut: false,
  truncated: false,
});

describe('agent/codex-delivery request validation', () => {
  it('should correct an extra link url without asking for publication content or reading state', async () => {
    await assert.rejects(
      runCodexDelivery('/unused-plugin-data', {
        action: 'link',
        id: 'a'.repeat(64),
        url: 'private-url',
      }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal('code' in error && error.code, 'delivery-request-invalid');
        assert.match(error.message, /\{"action":"link"\}/);
        assert.match(error.message, /pullRequest/);
        assert.doesNotMatch(error.message, /private-url|title|body/);
        return true;
      },
    );
  });
  it('should identify invalid request fields without exposing their content or accessing state', async () => {
    for (const request of [
      {
        action: 'prepare',
        target: 'private-target',
        path: '/private-path',
        commit: 'private-head',
      },
      { action: 'prepare', id: 'private-invalid-id', title: 123 },
    ]) {
      await assert.rejects(runCodexDelivery('/unused-plugin-data', request), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal('code' in error && error.code, 'delivery-request-invalid');
        assert.match(error.message, /missing or invalid fields: id/);
        assert.doesNotMatch(error.message, /private-|publicText/);
        if ('target' in request) assert.match(error.message, /unsupported fields/);
        else assert.match(error.message, /id, title/);
        return true;
      });
    }
  });
});

describe('agent/codex-delivery', () => {
  let announcement: ReturnType<typeof announcementFixture>;
  let root: string, workspace: string, pluginData: string, store: CodexDispatchStore;
  let deps: CodexDeliveryDependencies, fixture: ReturnType<typeof intakeFixture>;
  let head: string, remote: string, dirty: boolean, attached: boolean, creates: number;
  let failCreate: boolean, lostCreateResponse: boolean, failLink: boolean, failRecipient: boolean;
  let assignedRecipients: string[], requestedReviewers: string[];
  let pr: Record<string, unknown> | undefined;
  let providerLink: boolean | undefined;
  let lostLink: boolean, wrongIssueLink: boolean;
  let bindingOverride: Record<string, unknown>;
  let gitCalls: string[][];
  let branch: string;
  let linkReads: number, linkWrites: number, bodyWrites: number;
  let failPatch: 'before' | 'after' | false;
  let prNumber: number, issueOpen: boolean;
  let priorPullRequests: Map<number, Record<string, unknown>>;
  async function request(
    action: string,
    input: object = {},
    overrides: CodexDeliveryDependencies = {},
  ) {
    return runCodexDelivery(pluginData, { action, id, ...input }, { ...deps, ...overrides });
  }
  async function publish(content = { title: 'Authored title', body: 'Authored body.' }) {
    const preview = await request('prepare', content);
    assert.equal(preview.status, 'prepared');
    assert.ok('publishRequest' in preview && preview.publishRequest);
    return runCodexDelivery(pluginData, { ...preview.publishRequest, id }, deps);
  }
  it('should deliver through a third branch without changing settled receipts or duplicating an uncertain pr', async () => {
    const first = await request('publish', {
      title: 'Partial',
      body: 'Refs #3',
      closeIssue: false,
    });
    await request('link');
    assert.equal(providerLink, false);
    const original = structuredClone((await store.read())!.records[0]!.delivery);
    assert.ok(original?.reconciled);
    const selectNext = (state: 'open' | 'closed', merged: boolean) => {
      priorPullRequests.set(prNumber, { ...pr!, state, merged });
      prNumber++;
      branch = `follow-up-${prNumber}`;
      head = String(prNumber).repeat(40);
      remote = '';
      pr = undefined;
      providerLink = false;
    };
    selectNext('open', false);
    const content = { title: 'Follow-up work', body: 'New description.' };
    await assert.rejects(request('prepare', content), /delivery-prior-pull-request-not-closed/);
    priorPullRequests.set(7, { ...priorPullRequests.get(7), state: 'closed', merged: true });
    issueOpen = false;
    await assert.rejects(request('prepare', content), /delivery-successor-issue-not-open/);
    issueOpen = true;
    const successor = await request('prepare', content);
    assert.ok('operation' in successor && successor.operation);
    assert.equal(successor.operation.closeIssue, true);
    assert.deepEqual((await store.read())!.records[0]!.delivery, original);
    assert.equal(creates, 1);
    lostCreateResponse = true;
    await assert.rejects(request('publish', content), /response lost/);
    const uncertain = structuredClone((await store.read())!.records[0]!.delivery);
    assert.ok(uncertain?.creationAttempted && !uncertain.reconciled);
    const retryBranch = branch;
    branch = 'attempted-third-branch';
    await assert.rejects(request('prepare', content), /delivery-reconciliation-required/);
    assert.deepEqual((await store.read())!.records[0]!.delivery, uncertain);
    branch = retryBranch;
    lostCreateResponse = false;
    const second = await publish(content);
    assert.equal(second.status, 'published');
    assert.ok('pullRequest' in second);
    assert.equal(second.pullRequest?.pullRequestNumber, 8);
    assert.equal(providerLink, true);
    assert.equal(creates, 2);
    selectNext('closed', false);
    const third = await publish({ title: 'Third change', body: 'Separate description.' });
    assert.equal(third.status, 'published');
    assert.ok('pullRequest' in third);
    assert.equal(third.pullRequest?.pullRequestNumber, 9);
    const linkedThird = await request('link');
    assert.ok('pullRequest' in linkedThird);
    assert.equal(linkedThird.pullRequest?.pullRequestNumber, 9);
    assert.equal(creates, 3);
    assert.ok('pullRequest' in first);
    assert.equal(first.pullRequest?.pullRequestNumber, 7);
    const history = (await store.read())!.records[0]!.deliveryHistory;
    assert.deepEqual(history?.[0]?.delivery, original);
    assert.equal(history?.[1]?.delivery.pullRequest?.pullRequestNumber, 8);
    assert.equal(
      new Set([
        history?.[0]?.delivery.id,
        history?.[1]?.delivery.id,
        (await store.read())!.records[0]!.delivery?.id,
      ]).size,
      3,
    );
  });

  async function feedbackWorkFixture(firstDelivery = false) {
    const declaration = JSON.parse(await readFile(join(workspace, 'agent.yaml'), 'utf8'));
    declaration.github['issue-assignment'].reviewers = [
      { login: 'reviewer', 'node-id': 'U_reviewer' },
    ];
    await writeFile(join(workspace, 'agent.yaml'), JSON.stringify(declaration));
    if (!firstDelivery) await publish();
    const current = await selectCodexTaskContext(pluginData, deps);
    const policy = current.manifest.github!.notifications!;
    const source = {
      nodeId: 'C_feedback work',
      databaseId: 42,
      author: { login: 'reviewer', nodeId: 'U_reviewer', type: 'User' },
      body: '@receiver fix empty input and push',
      bodyTruncated: false,
      createdAt: new Date(baseline + 70000).toISOString(),
      updatedAt: new Date(baseline + 70000).toISOString(),
    };
    const comments = {
      ...fixture.client,
      identity: account,
      listIssueComments: async () => ({ comments: [source], truncated: false }),
      getIssueComment: async () => source,
    };
    const authority = {
      workflow: 'issue-assignment' as const,
      automationId: 'automation',
      sourceThreadId: 'intake',
      policyDigest: notificationAuthorityDigest(policy),
      definitionDigest: 'e'.repeat(64),
    };
    deps.activation = async () => ({
      sourceThreadId: 'intake',
      schedule: {
        current: authority,
        saved: { ...authority, version: 1, capabilities: ['feedback', 'publication'] },
      },
    });
    deps.feedbackConnect = async () => ({ client: fixture.client, comments }) as never;
    head = 'b'.repeat(40);
    const eventId = await store.exclusive(async (state, save) => {
      const record = state.records[0]!;
      if (firstDelivery) delete record.handoff;
      record.feedback = { baseline: { I_issue: {} }, events: [] };
      await discoverFeedback({
        state: record.feedback,
        client: comments,
        policy,
        owner: 'owner',
        name: 'repo',
        number: 3,
        nodeId: 'I_issue',
        itemType: 'issue',
        now: baseline + 80000,
      });
      const event = record.feedback.events[0]!;
      event.phase = 'running';
      event.attempt = {
        id: 'f'.repeat(64),
        sourceTurnId: 'intake',
        beforeTurnId: 'before',
        turnId: 'turn',
        request: { threadId: 'child', prompt: 'feedback', model: 'model', thinking: 'high' },
      };
      record.progression = { stage: 'implementation', via: 'operator' };
      await save();
      return event.id;
    });
    return { eventId, source };
  }
  it('should reconcile the original uncertain announcement after relinking and discarding pr creation state', async () => {
    await publish();
    await request('compose');
    await request('candidate', { publicText: 'The original change is ready.' });
    announcement.lost = true;
    assert.equal((await request('announce')).status, 'announcement-blocked');
    await store.exclusive(async (state, save) => {
      const record = state.records[0]!;
      record.pullRequestLink = { pullRequestNodeId: 'PR_other', pullRequestNumber: 8 };
      delete record.delivery;
      await save();
    });
    announcement.lost = false;
    const recovered = await request('announce');
    assert.equal(recovered.status, 'announced');
    assert.equal(recovered.url, 'https://github.com/owner/repo/pull/7');
    assert.equal(announcement.posts, 1);
    assert.equal(creates, 1);
  });

  it('should announce a verified linked pr without a creation or implementation record', async () => {
    await publish();
    await store.exclusive(async (state, save) => {
      const record = state.records[0]!;
      record.pullRequestLink = record.delivery!.pullRequest;
      delete record.delivery;
      delete record.progression;
      await save();
    });
    deps.git = async () => assert.fail('announcement must not inspect or publish local work');
    const composed = await request('compose');
    assert.equal(composed.status, 'composition-ready', JSON.stringify(composed));
    await request('candidate', { publicText: 'The linked change is ready for review.' });
    assert.equal((await request('announce')).status, 'announced');
    const saved = (await store.read()).records[0]!;
    assert.equal(saved.delivery, undefined);
    assert.ok(saved.announcement?.receipt);
    assert.equal(announcement.posts, 1);
    assert.equal(creates, 1);
  });

  it('should recover a premature announcement in the same turn and post only once', async () => {
    await publish();
    const linked = await request('link');
    assert.ok('instructions' in linked && linked.instructions?.includes('delivery compose'));
    await store.exclusive(async (state, save) => {
      delete state.records[0]!.delivery;
      await save();
    });
    const result = await request('announce');
    assert.equal(result.status, 'composition-ready');
    assert.ok('instruction' in result && result.instruction?.includes('candidate'));
    assert.equal((await store.read()).records[0]!.announcementRecovery, undefined);
    assert.equal((await store.read()).records[0]!.delivery, undefined);
    assert.equal((await request('announce')).status, 'composition-ready');
    assert.equal(announcement.posts, 0);
    const preview = await request('candidate', { publicText: 'The change is ready.' });
    assert.equal(preview.status, 'announcement-prepared');
    assert.equal(announcement.posts, 0);
    assert.equal((await request('announce')).status, 'announced');
    assert.equal((await request('announce')).status, 'announced');
    assert.equal(announcement.posts, 1);
    assert.equal(creates, 1);
  });

  it('should honor a native denial before posting a composed announcement', async () => {
    await publish();
    await request('compose');
    await request('candidate', { publicText: 'The change is ready.' });
    deps.authorizeSchedule = async () => {
      throw new Error('native-approval-denied');
    };
    await assert.rejects(request('announce'), /native-approval-denied/);
    assert.equal(announcement.posts, 0);
  });

  it('should reject a mismatched linked pr before composing or posting an announcement', async () => {
    await publish();
    await store.exclusive(async (state, save) => {
      state.records[0]!.pullRequestLink = { pullRequestNodeId: 'PR_other', pullRequestNumber: 7 };
      delete state.records[0]!.delivery;
      await save();
    });
    const result = await request('compose');
    assert.equal(result.status, 'announcement-blocked');
    assert.ok('code' in result && result.code === 'delivery-announcement-pr-changed');
    assert.equal(announcement.posts, 0);
  });

  it('should commit unrelated progress while delivery native readback is delayed', async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const find = deps.native!.find;
    const pending = request(
      'prepare',
      {},
      {
        native: {
          ...deps.native!,
          find: async (...args) => {
            entered.resolve();
            await release.promise;
            return find(...args);
          },
        },
      },
    );
    await entered.promise;
    try {
      const other = (await selectCodexTaskContext(pluginData, deps)).journal;
      await other.exclusive(async (state, save) => {
        state.discoveryCheckedAt = baseline;
        await save();
      });
      assert.equal((await other.read()).discoveryCheckedAt, baseline);
    } finally {
      release.resolve();
      await pending;
    }
  });

  for (const race of [false, true]) {
    it(`should retry denied initial pushes without replaying uncertain attempts with concurrent branch=${race}`, async () => {
      const content = { title: 'Authored title', body: 'Authored body.' };
      await request('prepare', content);
      await assert.rejects(
        request('publish', content, {
          git: async (...args) => {
            if (args[1].includes('push'))
              throw Object.assign(new Error('denied'), {
                providerDiagnostic: { provider: 'git', classification: 'permission' },
              });
            return deps.git!(...args);
          },
        }),
        /denied/,
      );
      assert.equal(creates, 0);
      if (race) {
        const parent = 'b'.repeat(40);
        const git = deps.git!;
        deps.git = async (...args) => {
          const argv = args[1];
          if (argv.includes('push')) {
            remote = parent;
            if (argv.includes('--force-with-lease=refs/heads/pirog-work:'))
              throw new Error('stale info');
          }
          return git(...args);
        };

        await assert.rejects(request('publish', content), /stale info/);
        assert.equal(remote, parent);
        assert.equal(creates, 0);
        return;
      }
      assert.equal((await request('publish', content)).status, 'published');
      assert.equal(creates, 1);
    });
  }

  it('should reserve one push and pr creation while another delivery and unrelated commit overlap', async () => {
    const content = { title: 'Authored title', body: 'Authored body.' };
    await request('prepare', content);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const git = deps.git!;
    const pending = request(
      'publish',
      { ...content },
      {
        git: async (...args) => {
          if (args[1].includes('push')) {
            entered.resolve();
            await release.promise;
          }
          return git(...args);
        },
      },
    );
    await entered.promise;
    try {
      const other = (await selectCodexTaskContext(pluginData, deps)).journal;
      await other.exclusive(async (state, save) => {
        state.discoveryCheckedAt = baseline;
        await save();
      });
      assert.deepEqual((await other.read()).records[0]!.delivery!.pendingPush, {
        previousHead: '',
        head,
      });
      await assert.rejects(request('publish', content), /delivery-push-uncertain/);
      assert.equal(creates, 0);
    } finally {
      release.resolve();
    }
    assert.equal((await pending).status, 'published');
    assert.equal(creates, 1);
    assert.equal(gitCalls.filter((args) => args.includes('push')).length, 1);
    assert.equal((await store.read()).discoveryCheckedAt, baseline);
  });

  it('should retain attempted effects when contention arrives after a push', async () => {
    const git = deps.git!;
    deps.git = async (...args) => {
      const result = await git(...args);
      if (args[1].includes('push'))
        throw Object.assign(new Error('checkpoint unavailable'), {
          code: 'private-state-file-lock-busy',
        });
      return result;
    };
    await assert.rejects(publish(), (error: unknown) => {
      assert.ok(error instanceof CodexDeliveryFailure);
      assert.equal(error.code, 'private-state-file-lock-busy');
      return true;
    });
    const attempted = (await store.read()).records[0]!.delivery!;
    assert.equal(attempted.pendingPush!.head, head);
    assert.equal(attempted.reconciled, false);
    assert.equal(creates, 0);
    deps.git = git;
    assert.equal((await publish()).status, 'published');
    assert.equal(creates, 1);
    assert.equal(gitCalls.filter((args) => args.includes('push')).length, 1);
  });

  for (const draft of [false, true]) {
    it(`should create and update one ${draft ? 'draft' : 'ready'} pr without toggling its state`, async () => {
      const content = { title: 'Fix', body: 'Details', draft };
      const preview = await request('prepare', content);
      assert.ok('publishRequest' in preview && preview.publishRequest);
      assert.equal(preview.publishRequest.draft, draft);
      assert.equal((await request('publish', content)).status, 'published');
      assert.equal(pr?.draft, draft);
      await request('publish', { ...content, title: 'Updated', draft: !draft });
      assert.equal(pr?.title, 'Updated');
      assert.equal(pr?.draft, draft);
      assert.equal(creates, 1);
    });
  }

  it('should reject unlinked ready prs on first draft publication', async () => {
    remote = head;
    pr = {
      itemNodeId: 'PR_7',
      number: 7,
      state: 'open',
      baseRef: 'main',
      headRef: branch,
      headRepository: 'owner/repo',
      title: 'Existing',
      body: 'Preserved',
      draft: false,
    };
    await assert.rejects(
      request('publish', { title: 'Fix', body: 'Details', draft: true }),
      /delivery-draft-conflict/,
    );
    assert.equal((await store.read()).records[0]!.delivery?.pullRequest, undefined);
    assert.equal(creates, 0);
    assert.equal(linkWrites, 0);
    assert.equal(pr.draft, false);
    assert.equal(pr.title, 'Existing');
  });

  it('should not accept ready status when github ignored draft creation', async () => {
    forceReady = true;
    await assert.rejects(
      request('publish', { title: 'Fix', body: 'Details', draft: true }),
      /delivery-draft-unverified/,
    );
    assert.equal(creates, 1);
    assert.equal(linkWrites, 0);
  });

  it('should reject closing titles before non-closing creation and title-only updates', async () => {
    const content = { title: 'Fixes #3', body: 'Refs #3', closeIssue: false };
    await assert.rejects(request('publish', content), /delivery-closing-keyword-conflict/);
    assert.equal(creates, 0);
    await request('publish', { ...content, title: 'Partial' });
    await assert.rejects(
      request('publish', { title: content.title }),
      /delivery-closing-keyword-conflict/,
    );
    assert.equal(pr?.title, 'Partial');
  });

  it('should retain non-closing publication through lost creation and later edits', async () => {
    const content = { title: 'Partial', body: 'Refs #3', closeIssue: false };
    const preview = await request('prepare', content);
    assert.ok('publishRequest' in preview && preview.publishRequest);
    assert.equal(preview.publishRequest.closeIssue, false);
    lostCreateResponse = true;
    await assert.rejects(request('publish', preview.publishRequest), /response lost/);
    lostCreateResponse = false;
    await assert.rejects(
      request('publish', { ...content, closeIssue: true }),
      /delivery-content-changed/,
    );
    await request('publish');
    await request('publish', { title: 'Updated', body: 'Still partial' });
    assert.equal(creates, 1);
    assert.equal(linkWrites, 0);
    assert.equal(providerLink, false);
  });

  it('should retain draft intent after response loss and refuse ready substitutes', async () => {
    const content = { title: 'Fix', body: 'Details' };
    lostCreateResponse = true;
    await assert.rejects(request('publish', { ...content, draft: true }), /response lost/);
    lostCreateResponse = false;
    assert.equal(pr?.draft, true);
    await assert.rejects(
      request('publish', { ...content, draft: false }),
      /delivery-content-changed/,
    );
    pr!.draft = false;
    await assert.rejects(request('publish', content), /delivery-draft-unverified/);
    pr!.draft = true;
    assert.equal((await request('publish', content)).status, 'published');
    assert.equal(creates, 1);
  });

  it('should retry pr creation after a definite provider rejection', async () => {
    rejectCreation = true;
    await assert.rejects(publish(), /403/);
    rejectCreation = false;
    assert.equal((await publish()).status, 'published');
    assert.equal(creates, 2);
  });

  it('should publish a source-bound feedback work to the same pr without a new operator turn', async () => {
    const { eventId } = await feedbackWorkFixture();
    deps.native!.find = async () => ({
      id: 'child',
      cwd: (await store.read()).records[0]!.worktree!,
      status: 'active',
      turnId: 'turn',
      followUpUserTurn: false,
    });
    assert.equal((await request('prepare')).status, 'prepared');
    await request('prepare', { eventId });
    const outcome = await request('publish', { eventId });
    assert.equal(outcome.status, 'published');
    assert.equal(creates, 1);
    assert.equal(remote, head);
    assert.equal((await store.read()).records[0]!.delivery!.pullRequest!.pullRequestNumber, 7);
    assert.equal(gitCalls.filter((args) => args.includes('push')).length, 2);
  });

  it('should require shared implementation permission from a verified feedback source', async () => {
    const { eventId } = await feedbackWorkFixture(true);
    const declaration = JSON.parse(await readFile(join(workspace, 'agent.yaml'), 'utf8'));
    declaration.github['issue-assignment'].mode = 'plan';
    await writeFile(join(workspace, 'agent.yaml'), JSON.stringify(declaration));
    await store.exclusive(async (state, save) => {
      const record = state.records[0]!;
      delete record.progression;
      delete record.handoff;
      await save();
    });
    deps.native!.find = async () => ({
      id: 'child',
      cwd: (await store.read()).records[0]!.worktree!,
      status: 'active',
      turnId: 'turn',
      followUpUserTurn: false,
    });
    await assert.rejects(request('prepare', { eventId }), /workflow-policy-held/);
    assert.equal(creates, 0);
  });

  it('should retain native task context and publication receipts after restart', async () => {
    const { eventId } = await feedbackWorkFixture(true);
    await request('prepare', { eventId });
    assert.equal((await request('publish', { eventId })).status, 'published');
    delete deps.native!.operatorInput;
    deps.attachment = async () => true;
    for (const pullRequest of [undefined, url]) {
      const linked = await request('link', { eventId, pullRequest });
      assert.equal(linked.status, 'linked');
      assert.equal('attached' in linked && linked.attached, true);
    }
    for (const pullRequest of [null, 'https://github.com/owner/repo/pull/8'])
      await assert.rejects(
        request('link', { eventId, pullRequest }),
        /delivery-link-operator-required/,
      );
    const current = await selectCodexTaskContext(pluginData, deps);
    store = current.journal;
    const saved = (await store.read()).records[0]!;
    assert.equal(saved.nativeWork, undefined);
    assert.equal(saved.handoff, undefined);
    assert.equal(creates, 1);
    const find = deps.native!.find;
    deps.native!.find = async (...args) => ({
      ...(await find(...args))!,
      turnId: 'later-human-turn',
    });
    const context = await codexEntryContext(
      pluginData,
      { action: 'assessment', operation: 'context' },
      {
        codexHome: deps.codexHome,

        threadId: deps.threadId,
        native: {
          ...codexDispatchNative(async () => assert.fail('unexpected native request')),
          ...deps.native,
        },
        replyConnection: async () => ({
          request: async () => assert.fail('native follow-up needs no new execution receipt'),
          close: async () => {},
        }),
      },
      async (context) => {
        await writeFile(
          join(workspace, 'agent.yaml'),
          JSON.stringify({ ...manifest, debug: true }),
        );
        await context.assertCurrent();
        assert.equal(context.manifest.debug, true);
        const owner = await context.managed({ repository: 'owner/repo', number: 3 });
        assert.ok(owner?.nativeContext);
        await writeFile(
          join(workspace, 'agent.yaml'),
          JSON.stringify({ ...manifest, agent: { id: 'other' } }),
        );
        await assert.rejects(context.assertCurrent(), /binding-changed/);
        return owner.nativeContext;
      },
    );
    assert.equal(context.status, 'native');
    assert.deepEqual(context.pullRequest, saved.delivery!.pullRequest);
    assert.deepEqual((await store.read()).records[0], saved);
  });

  it('should reconcile an uncertain feedback work push without repeating implementation or push', async () => {
    const { eventId } = await feedbackWorkFixture();
    const git = deps.git!;
    let lost = true;
    deps.git = async (cwd, args, signal) => {
      const result = await git(cwd, args, signal);
      if (lost && args.includes('push')) {
        lost = false;
        throw new Error('transport lost');
      }
      return result;
    };
    await request('prepare', { eventId });
    await assert.rejects(request('publish', { eventId }), /transport lost/);
    assert.equal(remote, head);
    const retained = (await store.read()).records[0]!.nativeWork;
    await request('prepare', { eventId });
    assert.equal((await request('publish', { eventId })).status, 'published');
    assert.deepEqual((await store.read()).records[0]!.nativeWork, retained);
    assert.equal(gitCalls.filter((args) => args.includes('push')).length, 2);
    assert.equal(creates, 1);
  });
  it('should stop a feedback push when source authority changes after preparation', async () => {
    const { eventId, source } = await feedbackWorkFixture();
    await request('prepare', { eventId });
    const git = deps.git!;
    deps.git = async (cwd, args, signal) => {
      const value = await git(cwd, args, signal);
      if (args[0] === 'ls-remote') source.author.nodeId = 'different-author';
      return value;
    };
    await assert.rejects(request('publish', { eventId }), /feedback-source-author-changed/);
    assert.equal(remote, firstHead);
    assert.equal(gitCalls.filter((args) => args.includes('push')).length, 1);
  });
  it('should accept revised commits without a saved feedback result and reject a foreign native turn', async () => {
    const { eventId } = await feedbackWorkFixture();
    head = 'c'.repeat(40);
    await store.exclusive(async (state, save) => {
      delete state.records[0]!.nativeWork;
      await save();
    });
    assert.equal((await request('prepare', { eventId })).status, 'prepared');
    head = 'b'.repeat(40);
    const find = deps.native!.find;
    deps.native!.find = async (...args) => ({ ...(await find(...args))!, turnId: 'another-turn' });
    await assert.rejects(request('prepare', { eventId }), /feedback-owner-caller-required/u);
    assert.equal(remote, firstHead);
    assert.equal(creates, 1);
  });
  it('should stop a changed source before a feedback work push and retain the existing receipt', async () => {
    const { eventId, source } = await feedbackWorkFixture();
    await request('prepare', { eventId });
    source.body = '@receiver withdrawn';
    await assert.rejects(request('publish', { eventId }), /feedback-source-changed/);
    assert.equal(remote, firstHead);
    assert.equal(creates, 1);
    assert.equal(gitCalls.filter((args) => args.includes('push')).length, 1);
  });
  let rejectCreation = false;
  let forceReady = false;
  beforeEach(async () => {
    forceReady = false;
    rejectCreation = false;
    root = await realpath(await mkdtemp(join(tmpdir(), 'codex_delivery-')));
    workspace = join(root, 'workspace');
    pluginData = join(root, 'plugin');
    const codexHome = join(root, 'codex'),
      worktree = join(root, 'worktree'),
      source = join(root, 'source'),
      commonDir = join(root, 'common');
    for (const path of [workspace, codexHome, worktree, source, commonDir]) await mkdir(path);
    await writeFile(join(workspace, 'agent.yaml'), JSON.stringify(manifest));
    await sqliteAgentFixture(pluginData, 'receiver');
    await bindCodexWorkspace(pluginData, workspace);
    fixture = intakeFixture();
    await runCodexIntake(pluginData, true, {
      codexHome,
      now: () => baseline,
      connect: async () => fixture.client,
    });
    await runCodexIntake(pluginData, false, {
      codexHome,
      now: () => baseline + 60000,
      assertActive: async () => {},
      connect: async () => fixture.client,
    });
    const current = await selectCodexTaskContext(pluginData, { codexHome });
    const intake = (await current.store.read())!.records[0]!;
    store = current.journal;
    await store.exclusive(async (state, save) => {
      state.records.push({
        id,
        intakeId: intake.id,
        issueKey: intake.id,
        sourceThreadId: 'intake',

        createdAt: baseline,
        manifestDigest: current.digest,
        project: {
          id: 'project',
          path: source,
          commonDir,
          ref: 'origin/main',
          commit: '0'.repeat(40),
        },
        context: JSON.stringify({ source: 'https://github.com/owner/repo/issues/3' }),
        routing: 'routing',
        threadId: 'child',
        worktree,
        issueBranch: { attemptId: id, name: 'pirog-work', phase: 'ready' },
        request: {
          title: 'issue',
          prompt: 'assessment',
          model: 'model',
          thinking: 'high',
          target: {
            type: 'project',
            projectId: 'project',
            environment: {
              type: 'worktree',
              startingState: { type: 'branch', branchName: 'main' },
            },
          },
        },
        handoff: { at: baseline + 60000, by: 'child', turnId: 'turn' },
      });
      await save();
    });
    prNumber = 7;
    issueOpen = true;
    priorPullRequests = new Map();
    announcement = announcementFixture(account);
    head = firstHead;
    branch = 'pirog-work';
    remote = '';
    dirty = false;
    attached = false;
    creates = 0;
    failCreate = lostCreateResponse = false;
    failLink = false;
    failRecipient = false;
    assignedRecipients = [];
    requestedReviewers = [];
    pr = undefined;
    providerLink = false;
    lostLink = wrongIssueLink = false;
    bindingOverride = {};
    gitCalls = [];
    linkReads = linkWrites = bodyWrites = 0;
    failPatch = false;
    deps = {
      delay: async () => {},
      codexHome,
      threadId: 'child',
      attachment: async () => attached,
      native: {
        operatorInput: async () => ({ turnId: 'turn', inputId: 'operator-input' }),
        assessmentSkill: async (_cwd, name) => ({
          name,
          path: '/skills/reply/SKILL.md',
          scope: 'user',
          digest: 'a'.repeat(64),
        }),
        find: async () => ({
          id: 'child',
          cwd: worktree,
          status: 'active',
          turnId: 'turn',
          followUpUserTurn: true,
        }),
      },
      git: async (_cwd, argv) => {
        gitCalls.push(argv);
        if (argv[0] === 'remote') return 'https://github.com/owner/repo.git';
        if (argv.includes('--git-common-dir')) return commonDir;
        if (argv[0] === 'branch') return branch;
        if (argv[0] === 'status') return dirty ? ' M source.ts' : '';
        if (argv[0] === 'rev-parse') return head;
        if (argv[0] === 'for-each-ref') return '';
        if (
          argv[0] === 'ls-remote' &&
          ['refs/heads/release/2.x', 'refs/heads/earlier-target'].includes(argv.at(-1)!)
        )
          return `${'d'.repeat(40)}\t${argv.at(-1)}`;
        if (argv[0] === 'rev-list') return '2';
        if (argv[0] === 'ls-remote') return remote ? `${remote}\trefs/heads/pirog-work\n` : '';
        if (argv.includes('push')) remote = head;
        return '';
      },
      connect: async () => ({
        client: Object.assign(fixture.client, {
          getItemContext: async () => {
            throw new Error('not needed');
          },
        }),
        account: {
          identity: account,
          execute: async (argv, stdin) => {
            const comment = announcement.execute(argv, stdin);
            if (comment) return comment;
            if (argv.includes('graphql')) {
              const request = JSON.parse(stdin!);
              if (request.query.startsWith('mutation')) {
                assert.deepEqual(request.variables, {
                  issue: 'I_issue',
                  pullRequests: [`PR_${prNumber}`],
                });
                linkWrites++;
                if (failLink) throw new Error('link unavailable');
                providerLink = !wrongIssueLink;
                if (lostLink) throw new Error('link response lost');
                return result({
                  id: wrongIssueLink ? 'I_other' : 'I_issue',
                });
              }
              linkReads++;
              return result({
                id: `PR_${prNumber}`,
                closingIssuesReferences: {
                  totalCount: providerLink ? 1 : 0,
                  nodes: providerLink ? [{ id: 'I_issue' }] : [],
                },
              });
            }
            const endpoint = argv.find(
              (arg) => arg.startsWith('repos/') || arg.startsWith('users/'),
            );
            if (
              argv.includes('{nodeId:.node_id,state}') &&
              endpoint === 'repos/owner/repo/issues/3'
            )
              return result({ nodeId: 'I_issue', state: issueOpen ? 'open' : 'closed' });
            if (
              argv.includes(
                '{nodeId:.node_id,number,state,repositoryId:.base.repo.node_id,headRef:.head.ref,authorId:.user.node_id}',
              )
            ) {
              const prior = priorPullRequests.get(Number(endpoint?.split('/').at(-1)));
              return result({
                nodeId: prior?.itemNodeId ?? pr?.itemNodeId,
                number: prior?.number ?? pr?.number,
                state: prior?.state ?? pr?.state,
                repositoryId: 'R_repo',
                headRef: prior?.headRef ?? pr?.headRef,
                authorId: account.nodeId,
              });
            }
            if (
              endpoint === `repos/owner/repo/pulls/${prNumber}` &&
              argv.includes('{nodeId:.node_id,title,body}')
            )
              return result({ nodeId: pr?.itemNodeId, title: pr?.title, body: pr?.body });
            if (endpoint === 'repos/owner/repo/issues/3')
              return result({ databaseId: 20, nodeId: 'I_issue', number: 3, title: 'Issue title' });
            if (endpoint === 'repos/owner/repo/pulls' && argv.includes('GET'))
              return result(pr ? [pr] : []);
            if (endpoint === 'repos/owner/repo/pulls' && argv.includes('POST')) {
              creates++;
              if (rejectCreation)
                return {
                  ...result(null),
                  stdout: 'HTTP/2 403 Forbidden\n\n{}',
                  exitCode: 1,
                  stderr: 'gh: Resource not accessible by integration (HTTP 403)',
                };
              if (failCreate) throw new Error('transport lost');
              const created = JSON.parse(stdin!);
              pr = {
                itemNodeId: `PR_${prNumber}`,
                number: prNumber,
                state: 'open',
                baseRef: created.base,
                headRef: created.head,
                headRepository: 'owner/repo',
                ...created,
                ...(forceReady ? { draft: false } : {}),
              };
              if (lostCreateResponse) throw new Error('create response lost');
              return result(pr);
            }
            if (
              endpoint === `repos/owner/repo/pulls/${prNumber}` ||
              endpoint === 'repos/owner/repo/pulls/8'
            ) {
              if (argv.some((arg) => arg.includes('branch:.head.ref')))
                return result({
                  nodeId: pr?.itemNodeId,
                  number: pr?.number,
                  state: 'open',
                  repositoryId: 'R_repo',
                  headRepositoryId: 'R_repo',
                  head: remote,
                  branch: pr?.headRef,
                  base: pr?.baseRef,
                  authorId: bindingOverride.authorId ?? account.nodeId,
                  title: pr?.title,
                  body: pr?.body,
                  ...bindingOverride,
                });
              if (argv.some((arg) => arg.includes('draft,state')))
                return result({
                  nodeId: `PR_${prNumber}`,
                  draft: announcement.draft,
                  state: 'open',
                  head: remote,
                  title: pr?.title,
                  body: pr?.body,
                });
              if (argv.includes('PATCH')) {
                bodyWrites++;
                if (failPatch === 'before') throw new Error('update interrupted');
                pr = { ...pr, ...(JSON.parse(stdin!) as object) };
                if (failPatch === 'after') throw new Error('update interrupted');
              }
              if (argv.some((arg) => arg.includes('headSha:')))
                return result({
                  nodeId: `PR_${prNumber}`,
                  repositoryId: 'R_repo',
                  headRepositoryId: 'R_repo',
                  headSha: remote,
                  authorId: account.nodeId,
                  baseRef: pr?.baseRef ?? 'main',
                  headRef: pr?.headRef ?? 'pirog-work',
                  state: 'open',
                  number: prNumber,
                  ...bindingOverride,
                });
              return result(pr);
            }
            if (endpoint?.startsWith('users/')) {
              if (failRecipient) throw new Error('recipient unavailable');
              const login = endpoint.slice('users/'.length);
              return result([
                { login, nodeId: login === 'reviewer' ? 'U_reviewer' : account.nodeId },
              ]);
            }
            if (endpoint === `repos/owner/repo/issues/${prNumber}`)
              return result(assignedRecipients.map((login) => ({ login, nodeId: account.nodeId })));
            if (endpoint === `repos/owner/repo/issues/${prNumber}/assignees`) {
              assignedRecipients = JSON.parse(stdin!).assignees;
              return result(assignedRecipients);
            }
            if (endpoint === `repos/owner/repo/pulls/${prNumber}/requested_reviewers`) {
              if (argv.includes('POST')) requestedReviewers = JSON.parse(stdin!).reviewers;
              return result(requestedReviewers);
            }
            if (endpoint === `repos/owner/repo/pulls/${prNumber}/reviews`) return result([]);
            throw new Error('unexpected provider request: ' + argv.join(' '));
          },
        },
      }),
    };
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });
  async function adoptTarget() {
    const current = await selectCodexTaskContext(pluginData, deps);
    const { assignment, evidence, ...identity } = (await current.store.read())!.records[0]!;
    assert.ok(assignment);
    const source = fixturePullRequest(fixture, '8'.repeat(40));
    source.headRef = 'existing-work';
    fixture.item.nodeId = 'PR_7';
    fixture.item.number = 7;
    await store.exclusive(async (state, save) => {
      const record = state.records[0]!;
      record.manualIssue = {
        ...identity,
        id: record.id,
        issue: { ...identity.issue, number: 7, nodeId: 'PR_7' },
        pullRequest: manualPullRequest(fixture.repository, fixture.item),
        initiation: {
          kind: 'operator',
          session: record.sourceThreadId,
          incarnation: record.sourceThreadId,
          turn: 'operator-turn',
          input: 'operator-input',
        },
        evidence: {
          policyDigest: evidence.policyDigest,
          mode: 'work',
          open: true,
          repositoryReadable: true,
        },
        selections: { mode: 'work' },
      };
      delete record.intakeId;
      record.context = JSON.stringify({ source: 'https://github.com/owner/repo/pull/7' });
      record.issueKey = issueKey(record.manualIssue);
      await save();
    });
    remote = source.headSha;
    pr = {
      itemNodeId: 'PR_7',
      number: 7,
      state: 'open',
      baseRef: 'release',
      headRef: 'existing-work',
      headRepository: 'owner/repo',
      title: 'Original title',
      body: 'Original body',
      draft: true,
    };
    bindingOverride = {
      baseRef: 'release',
      headRef: 'existing-work',
      authorId: 'U_operator',
      repositoryDatabaseId: 10,
      headRepositoryDatabaseId: 10,
    };
  }

  it('should update an adopted pr through its original remote branch without replacing or normalizing it', async () => {
    await adoptTarget();
    const original = structuredClone(pr);
    await request('prepare');
    assert.equal((await request('publish', {})).status, 'published');
    assert.equal(creates, 0);
    assert.equal(bodyWrites, 0);
    assert.deepEqual(pr, original);
    assert.deepEqual(assignedRecipients, []);
    assert.deepEqual(requestedReviewers, []);
    assert.ok(gitCalls.some((argv) => argv.includes(`${head}:refs/heads/existing-work`)));
    const retained = (await store.read()).records[0]!;
    assert.equal(retained.issueBranch?.name, 'pirog-work');
    assert.equal(retained.delivery?.binding.branch, 'existing-work');
    assert.equal(retained.delivery?.pullRequest?.pullRequestNumber, 7);
    assert.match(String((await request('present')).presentation), /PULL REQUEST\n/);
  });

  it('should stop before an adopted push when its provider identity or native authority changes', async () => {
    await adoptTarget();
    bindingOverride.authorId = 'U_replacement';
    await assert.rejects(publish(), /binding changed/);
    assert.equal(
      gitCalls.some((argv) => argv.includes('push')),
      false,
    );
    assert.equal(creates, 0);
    bindingOverride.authorId = 'U_operator';
    const git = deps.git!;
    deps.git = async (cwd, argv, signal) => {
      if (argv.includes('push')) throw new Error('native-approval-denied');
      return git(cwd, argv, signal);
    };
    await assert.rejects(publish(), /native-approval-denied/);
    assert.equal(creates, 0);
    assert.equal((await store.read()).records[0]!.delivery?.pullRequest?.pullRequestNumber, 7);
  });

  it('should bind missing-receipt work to a collaborator pr and publish without replacing metadata or creating a pr', async () => {
    remote = firstHead;
    pr = {
      itemNodeId: 'PR_7',
      number: 7,
      state: 'open',
      baseRef: 'release',
      headRef: 'shared-work',
      headRepository: 'owner/repo',
      title: 'Collaborator title',
      body: 'Keep this body.',
    };
    bindingOverride = { authorId: 'U_collaborator', baseRef: 'release', headRef: 'shared-work' };
    await store.exclusive(async (state, save) => {
      delete state.records[0]!.issueBranch;
      await save();
    });
    dirty = true;
    const bound = await request('bind', { pullRequest: url });
    assert.equal(bound.status, 'bound');
    const saved = (await store.read()).records[0]!;
    assert.equal(saved.issueBranch?.name, 'pirog-work');
    assert.equal(saved.delivery?.binding.branch, 'shared-work');
    assert.equal(saved.delivery?.binding.authorId, 'U_collaborator');
    assert.equal(saved.delivery?.reconciled, false);
    assert.equal(saved.delivery?.pushedHead, undefined);
    assert.equal(saved.announcement, undefined);
    assert.equal(saved.delivery?.attached, false);
    assert.equal(dirty, true);
    assert.equal(creates, 0);
    dirty = false;
    assert.equal((await request('prepare')).status, 'bound');
    assert.equal((await request('bind', { pullRequest: url })).status, 'bound');
    head = 'b'.repeat(40);
    await request('prepare');
    const published = await request('publish', {});
    assert.doesNotMatch(String(published.instruction), /delivery compose|delivery announce/);
    const shown = await request('present');
    assert.ok('presentation' in shown);
    assert.match(String(shown.presentation), /Pull request/);
    assert.doesNotMatch(String(shown.presentation), /PR ANNOUNCEMENT/);
    assert.equal(creates, 0);
    assert.equal(bodyWrites, 0);
    assert.equal(pr.body, 'Keep this body.');
    assert.ok(gitCalls.some((args) => args.includes(`${head}:refs/heads/shared-work`)));
    assert.equal(
      gitCalls.some((args) => args.includes('--force')),
      false,
    );
  });

  it('should refuse stale or foreign pr selection without creating a binding or changing local work', async () => {
    remote = head;
    pr = {
      itemNodeId: 'PR_7',
      number: 7,
      state: 'open',
      baseRef: 'main',
      headRef: 'shared-work',
      headRepository: 'owner/repo',
      title: 'Title',
      body: '',
    };
    await assert.rejects(
      request('bind', { pullRequest: 'https://github.com/other/repo/pull/7' }),
      /adoption-target-invalid/,
    );
    const originalGit = deps.git!;
    deps.git = async (...args) => {
      if (args[1][0] === 'fetch') remote = 'b'.repeat(40);
      return originalGit(...args);
    };
    await assert.rejects(request('bind', { pullRequest: url }), /binding-stale/);
    bindingOverride.headRepositoryId = 'R_fork';
    await assert.rejects(request('bind', { pullRequest: url }), /adoption-identity-mismatch/);
    assert.equal((await store.read()).records[0]!.delivery, undefined);
    assert.equal(creates, 0);
  });

  it('should discard settled delivery copies when changing prs and stop uncertain publication', async () => {
    await publish();
    pr = {
      itemNodeId: 'PR_8',
      number: 8,
      state: 'open',
      baseRef: 'main',
      headRef: 'other-work',
      headRepository: 'owner/repo',
      title: 'Other PR',
      body: 'Keep other work.',
    };
    const target = 'https://github.com/owner/repo/pull/8';
    await store.exclusive(async (state, save) => {
      state.records[0]!.delivery!.pendingPush = { previousHead: head, head: 'b'.repeat(40) };
      await save();
    });
    await assert.rejects(request('bind', { pullRequest: target }), /publication-pending/);
    await store.exclusive(async (state, save) => {
      delete state.records[0]!.delivery!.pendingPush;
      await save();
    });
    await store.exclusive(async (state, save) => {
      state.records[0]!.delivery!.contentUpdate = { body: 'uncertain update' };
      state.records[0]!.delivery!.contentUpdateAttempted = true;
      await save();
    });
    await assert.rejects(request('bind', { pullRequest: target }), /publication-pending/);
    await store.exclusive(async (state, save) => {
      delete state.records[0]!.delivery!.contentUpdate;
      delete state.records[0]!.delivery!.contentUpdateAttempted;
      await save();
    });
    await request('bind', { pullRequest: target });
    await request('bind', { pullRequest: target });
    const current = (await store.read()).records[0]!;
    assert.equal(current.delivery!.pullRequest!.pullRequestNumber, 8);
    assert.equal(current.delivery!.reconciled, false);
    assert.equal(current.delivery!.pushedHead, undefined);
    assert.equal(creates, 1);
  });
  it('should reject a conflicting task branch before pushing or creating a pr', async () => {
    branch = '3-retired-attempt';
    await store.exclusive(async (state, save) => {
      const previous = state.records[0]!;
      const other = 'e'.repeat(64);
      state.records.push({
        id: other,
        intakeId: other,
        issueKey: other,
        sourceThreadId: previous.sourceThreadId,
        createdAt: previous.createdAt,
        manifestDigest: previous.manifestDigest,
        project: previous.project,
        threadId: 'retired-task',
        reset: { at: 1, by: 'operator' },
        issueBranch: { attemptId: other, name: branch, phase: 'ready' },
      });
      await save();
    });
    await assert.rejects(publish(), /codex-branch-owner-mismatch/);
    assert.equal(creates, 0);
    assert.ok(!gitCalls.some((args) => args.includes('push')));
  });

  it('should publish a custom branch and base and recover the original pr after a lost create response', async () => {
    await request('prepare', { base: 'earlier-target' });
    branch = 'pirog/custom-branch';
    const content = {
      title: 'Stacked fix',
      body: 'An authored stacked change.',
      base: 'release/2.x',
    };
    const preview = await request('prepare', content);
    assert.ok('publishRequest' in preview && preview.publishRequest);
    assert.equal(preview.publishRequest.base, content.base);
    lostCreateResponse = true;
    try {
      await assert.rejects(request('publish', content), /create response lost/);
    } finally {
      lostCreateResponse = false;
    }
    assert.equal(pr?.baseRef, content.base);
    assert.equal(pr?.headRef, branch);
    assert.ok(gitCalls.some((args) => args[0] === 'fetch' && args[2]?.includes(content.base)));
    const retained = (await store.read()).records[0]!;
    assert.equal(retained.issueBranch?.name, branch);
    assert.equal(retained.delivery?.binding.base, content.base);
    await assert.rejects(
      request('publish', { ...content, base: 'other' }),
      /delivery-base-changed/,
    );
    assert.equal((await request('publish')).status, 'published');
    assert.equal(creates, 1);
  });

  it('should use the provider repository default when base is omitted', async () => {
    fixture.repository.defaultBranch = 'develop';
    assert.equal((await publish()).status, 'published');
    assert.equal(pr?.baseRef, 'develop');
  });

  it('should publish a verified checkout even if its branch has no prior record', async () => {
    await store.exclusive(async (state, save) => {
      delete state.records[0]!.issueBranch;
      await save();
    });
    assert.equal((await publish()).status, 'published');
    assert.equal((await store.read()).records[0]!.issueBranch?.name, branch);
    assert.equal(creates, 1);
  });

  for (const deny of [false, true])
    it(`should let github ${deny ? 'reject' : 'accept'} recipient changes without permission preflights`, async () => {
      const configured = structuredClone(manifest);
      configured.github['issue-assignment'].reviewers = [
        { login: account.login, 'node-id': account.nodeId },
      ];
      await writeFile(join(workspace, 'agent.yaml'), JSON.stringify(configured));
      const connect = deps.connect!;
      let assigned = false,
        requested = false;
      deps.connect = async (...args) => {
        const connection = await connect(...args);
        const execute = connection.account.execute;
        return {
          ...connection,
          account: {
            ...connection.account,
            execute: async (argv, ...rest) => {
              const endpoint = argv.find(
                (arg) => arg.startsWith('repos/') || arg.startsWith('users/'),
              );
              if (endpoint === `users/${account.login}`) return result([account]);
              if (endpoint === 'repos/owner/repo/issues/7') return result([]);
              if (endpoint === 'repos/owner/repo/issues/7/assignees') {
                assigned = true;
                return result([account.login]);
              }
              if (endpoint === 'repos/owner/repo/pulls/7/reviews') return result([]);
              if (endpoint === 'repos/owner/repo/pulls/7/requested_reviewers') {
                if (argv.includes('POST')) {
                  requested = true;
                  if (deny)
                    return { ...result({ message: 'Forbidden' }), exitCode: 1, stderr: 'HTTP 403' };
                }
                return result(requested ? [account.login] : []);
              }
              return execute(argv, ...rest);
            },
          },
        };
      };
      if (deny) await assert.rejects(publish(), /GitHub/);
      else assert.equal((await publish()).status, 'published');
      assert.ok(assigned && requested);
      assert.equal(creates, 1);
    });

  for (const named of [false, true]) {
    it(`should publish operator-origin work with ${named ? 'explicit named recipients' : 'no fabricated assigner default'}`, async () => {
      const current = await selectCodexTaskContext(pluginData, deps);
      const { assignment, evidence, ...identity } = (await current.store.read())!.records[0]!;
      assert.ok(assignment);
      await store.exclusive(async (state, save) => {
        const record = state.records[0]!;
        record.manualIssue = {
          ...identity,
          id: record.id,
          initiation: {
            kind: 'operator',
            session: record.sourceThreadId,
            incarnation: record.sourceThreadId,
            turn: 'operator-turn',
            input: 'operator-input',
          },
          evidence: {
            policyDigest: evidence.policyDigest,
            mode: 'work',
            open: true,
            repositoryReadable: true,
          },
          selections: { mode: 'work' },
        };
        delete record.intakeId;
        record.issueKey = issueKey(record.manualIssue);
        await save();
      });
      await current.store.agentStorage.clearIntake(current.store.location.scope);
      fixture.item.assignees = [];
      fixture.client.listAssignmentEvents = async () => {
        throw new Error('operator delivery must not fabricate assignment history');
      };
      if (named) {
        const declaration = structuredClone(manifest);
        declaration.github['issue-assignment'].assignees = [
          { login: 'reviewer', 'node-id': 'U_reviewer' },
        ];
        declaration.github['issue-assignment'].reviewers = [
          { login: account.login, 'node-id': account.nodeId },
        ];
        await writeFile(join(workspace, 'agent.yaml'), JSON.stringify(declaration));
      } else
        await writeFile(
          join(workspace, 'agent.yaml'),
          JSON.stringify({
            'schema-version': 1,
            agent: { id: 'receiver' },
            github: { username: 'receiver' },
          }),
        );
      const delivered = await publish();
      assert.equal(delivered.status, 'published');
      assert.equal(creates, 1);
      assert.deepEqual(assignedRecipients, named ? ['reviewer'] : []);
      assert.deepEqual(requestedReviewers, named ? [account.login] : []);
      assert.deepEqual(fixture.item.assignees, []);
      assert.equal((await request('reconcile')).status, 'ready');
      assert.equal(creates, 1);
    });
  }

  it('should display the retained pr and reconcile only attachment after head and authority change', async () => {
    await writeFile(join(workspace, 'agent.yaml'), JSON.stringify({ ...manifest, debug: true }));
    await publish();
    head = 'b'.repeat(40);
    fixture.item.assignees = [];
    await store.exclusive(async (state, save) => {
      delete state.records[0]!.handoff;
      state.records[0]!.delivery!.reconciled = false;
      await save();
    });
    deps.connect = async () => {
      throw new Error('presentation must not connect to github');
    };
    deps.git = async () => {
      throw new Error('presentation must not inspect git');
    };
    const shown = await request('present');
    assert.equal(shown.status, 'publication-incomplete');
    assert.match(String(shown.presentation), /delivery-publication-incomplete/);
    assert.doesNotMatch(String(shown.presentation), /delivery-linkage-retried/);
    assert.match(String(shown.presentation), /pull\/7/);
    attached = true;
    assert.equal((await request('reconcile')).status, 'publication-incomplete');
    assert.equal((await store.read()).records[0]!.delivery!.attached, true);
    assert.equal((await store.read()).records[0]!.delivery!.reconciled, false);
    assert.equal(creates, 1);
    assert.equal(announcement.posts, 0);
  });

  for (const draft of [false, true])
    it(`should reconcile announce and present a delivered ${draft ? 'draft' : 'ready'} pr with uncommitted edits`, async () => {
      await publish();
      deps.native!.operatorInput = async () => {
        throw new Error('a retained announcement does not need a new human message');
      };
      dirty = true;
      await request('reconcile');
      announcement.draft = draft;
      assert.doesNotMatch(String((await request('present')).presentation), /PR ANNOUNCEMENT/);
      const context = await request('compose');
      assert.equal(context.status, 'composition-ready');
      assert.match(String((await request('present')).presentation), /ℹ️ PR ANNOUNCEMENT PENDING/);
      const preview = await request('candidate', {
        publicText: 'Delivers the requested change.',
      });
      assert.equal(preview.status, 'announcement-prepared');
      assert.equal((await request('announce', {})).status, 'announced');
      await request('announce');
      const shown = await request('present');
      assert.match(String(shown.presentation), /Pull request/);
      assert.doesNotMatch(String(shown.presentation), /#issuecomment-91/);
      assert.equal(announcement.posts, 1);
      assert.match(announcement.comments[0]!.body, /pull\/7/);
      assert.ok(announcement.comments[0]!.body.includes(draft ? 'Draft.' : 'Ready for review.'));
      assert.equal(creates, 1);
      assert.equal(gitCalls.filter((argv) => argv.includes('push')).length, 1);
    });
  it('should recover only the lost announcement despite newer local work without republishing the pr', async () => {
    await publish();
    await rm((await store.read()).records[0]!.worktree!, { recursive: true });
    head = 'b'.repeat(40);
    deps.git = async () => {
      throw new Error('announcement recovery must not inspect newer local work');
    };
    await request('compose');
    await request('candidate', {
      publicText: 'Delivers the requested change.',
    });
    announcement.lost = true;
    assert.equal((await request('announce', {})).status, 'announcement-blocked');
    const saved = (await store.read())!.records[0]!;
    assert.equal(saved.delivery!.reconciled, true);
    assert.equal(saved.announcement!.attempted, true);
    assert.equal(saved.announcement!.receipt, undefined);
    assert.match(String((await request('present')).presentation), /ANNOUNCEMENT UNCONFIRMED/);
    announcement.lost = false;
    assert.equal((await request('announce')).status, 'announced');
    assert.equal(announcement.posts, 1);
    assert.equal(creates, 1);
  });
  it('should compose after successful delivery without rechecking linkage', async () => {
    await publish();
    const reads = linkReads;
    providerLink = false;
    assert.equal((await request('compose')).status, 'composition-ready');
    assert.equal(linkReads, reads);
    assert.equal(announcement.posts, 0);
    assert.equal((await store.read())!.records[0]!.delivery!.reconciled, true);
  });

  it('should present the pr without repeating configured implementation instructions', async () => {
    await publish();
    await request('reconcile');
    await store.exclusive(async (state, save) => {
      state.records[0]!.nativeWork = {
        selection: {
          version: 1,
          observedAt: 1,
          requestedSkill: 'custom:work',
          defaultSkill: false,
          skill: {
            name: 'custom:work',
            path: '/skills/work/SKILL.md',
            scope: 'user',
            digest: 'a'.repeat(64),
          },
          guidance: {
            source: 'file',
            path: join(workspace, 'work.md'),
            content: 'Private instructions',
            digest: 'b'.repeat(64),
          },
        },
      };
      await save();
    });
    const normal = String((await request('present')).presentation);
    assert.ok(!normal.includes('Implementation instructions'));
    await writeFile(join(workspace, 'agent.yaml'), JSON.stringify({ ...manifest, debug: true }));
    const shown = String((await request('present')).presentation);
    assert.ok(!shown.includes('Implementation instructions'));
    assert.ok(!shown.includes('custom:work'));
    assert.ok(shown.includes('Comment flow'));
    assert.ok(!shown.includes('Private instructions'));
  });
  it('should show feedback under a verified replacement scheduler without changing the issue owner', async () => {
    const configured = structuredClone(manifest);
    Object.assign(configured.github['issue-assignment'], { feedback: {} });
    await writeFile(join(workspace, 'agent.yaml'), JSON.stringify(configured));
    const current = await selectCodexTaskContext(pluginData, deps);
    const authority = {
      workflow: 'issue-assignment' as const,
      automationId: 'automation',
      sourceThreadId: 'intake',
      policyDigest: automationHash(current.manifest.github!.notifications),
      definitionDigest: 'e'.repeat(64),
    };
    const activation = {
      sourceThreadId: 'intake',
      schedule: {
        current: authority,
        saved: { ...authority, version: 1 as const, capabilities: ['feedback' as const] },
      },
    };
    deps.activation = async () => activation;
    await publish();
    await request('reconcile');
    const active = await request('present');
    assert.match(String(active.presentation), /Approved feedback.*original issue chat/u);
    assert.match(String(active.presentation), /originating item or review thread/u);
    activation.sourceThreadId = 'other-intake';
    activation.schedule.current.sourceThreadId = 'other-intake';
    activation.schedule.saved.sourceThreadId = 'other-intake';
    assert.match(
      String((await request('present')).presentation),
      /Approved feedback.*original issue chat/u,
    );
    activation.schedule.saved.policyDigest = 'stale';
    assert.match(
      String((await request('present')).presentation),
      /Approved feedback.*original issue chat/u,
    );
    deps.activation = async () => {
      throw new Error('dispatch-activation-required');
    };
    assert.match(
      String((await request('present')).presentation),
      /active intake could not be verified/u,
    );
    assert.equal(creates, 1);
  });
  it('should publish authored multi-commit work and present before native attachment is ready', async () => {
    const preview = await request('prepare');
    assert.equal(preview.status, 'prepared');
    assert.equal((await store.read()).records[0]!.delivery, undefined);
    assert.ok(!gitCalls.some((argv) => argv.includes('push')));
    const published = await publish();
    assert.equal(published.status, 'published');
    assert.equal(published.workflowStatus, 'native-unobserved');
    assert.doesNotMatch(JSON.stringify(published.notices), /delivery-attachment-pending/);
    assert.ok('linkRequest' in published && published.linkRequest);
    const initialLink = await runCodexDelivery(pluginData, { ...published.linkRequest, id }, deps);
    assert.equal(initialLink.status, 'linked');
    assert.equal(initialLink.attached, false);
    assert.match(
      initialLink.instructions,
      /create_attachment.*list_attachments.*attach_artifact.*list_artifacts.*only when the current pair is unavailable/,
    );
    assert.equal(pr!.title, 'Authored title');
    assert.equal(pr!.body, 'Authored body.');
    assert.deepEqual(
      gitCalls.find((argv) => argv.includes('push')),
      [
        '-c',
        'url.git@github.com:owner/repo.git.insteadOf=https://github.com/owner/repo.git',
        'push',
        '--set-upstream',
        'origin',
        `${firstHead}:refs/heads/pirog-work`,
      ],
    );
    assert.ok(!gitCalls.some((argv) => argv[0] === 'commit'));
    const beforeAttachment = await request('present');
    assert.equal(beforeAttachment.status, 'linked');
    assert.match(String(beforeAttachment.presentation), /delivery-attachment-pending/u);
    const pendingAttachment = await request('reconcile');
    assert.equal(pendingAttachment.status, 'ready');
    attached = true;
    const linked = await request('link');
    assert.equal(linked.status, 'linked');
    assert.equal(linked.attached, true);
    const presented = await request('present');
    assert.equal(presented.status, 'linked');
    assert.deepEqual(presented.notices, []);
    const summary = await taskResponse('codex', [], async function* () {
      yield beforeAttachment;
      yield pendingAttachment;
      yield presented;
    });
    assert.match(summary.presentation, /PULL REQUEST/u);
    assert.doesNotMatch(summary.presentation, /delivery-attachment-pending/u);
    assert.match(String(presented.instruction), /complete presentation Markdown.*final reply/u);
    assert.match(String(presented.instruction), /including the PR card and all notices/u);
    assert.match(String(presented.instruction), /card generation, not visible delivery/u);
    assert.match(
      JSON.stringify(presented.presentation),
      /Feedback is configured.*active intake could not be verified/,
    );
    assert.equal(creates, 1);
    deps.attachment = async () => undefined;
    await request('link');
    assert.equal((await store.read()).records[0]!.delivery!.attached, true);
    deps.attachment = async () => attached;
    attached = false;
    await request('link');
    assert.equal((await store.read()).records[0]!.delivery!.attached, false);
    const missing = await request('present');
    assert.equal(missing.status, 'linked');
    assert.match(JSON.stringify(missing.notices), /delivery-attachment-pending/);
  });

  it('should link the current pr without operator input and refuse association changes', async () => {
    await publish();
    await rm((await store.read()).records[0]!.worktree!, { recursive: true });
    delete deps.native!.operatorInput;
    const url = 'https://github.com/owner/repo/pull/7';
    for (const pullRequest of [undefined, url, url]) {
      const linked = await request('link', { pullRequest });
      assert.equal(linked.status, 'linked');
      assert.equal((await request('present')).status, 'linked');
      assert.deepEqual((await store.read()).records[0]!.pullRequestLink, {
        pullRequestNodeId: 'PR_7',
        pullRequestNumber: 7,
      });
    }
    const receipt = (await store.read()).records[0]!.delivery;
    for (const pullRequest of [
      null,
      'https://github.com/owner/repo/pull/8',
      'https://github.com/other/repo/pull/7',
    ])
      await assert.rejects(request('link', { pullRequest }), /delivery-link-operator-required/);
    await store.exclusive(async (state, save) => {
      state.records[0]!.pullRequestLink = null;
      await save();
    });
    await assert.rejects(request('link', { pullRequest: url }), /delivery-link-operator-required/);
    assert.equal((await store.read()).records[0]!.pullRequestLink, null);
    assert.deepEqual((await store.read()).records[0]!.delivery, receipt);
    assert.equal(creates, 1);
  });

  it('should preserve the delivery attachment when observing a different linked pr', async () => {
    await publish();
    const receipt = (await store.read()).records[0]!.delivery;
    await store.exclusive(async (state, save) => {
      state.records[0]!.pullRequestLink = { pullRequestNodeId: 'PR_8', pullRequestNumber: 8 };
      await save();
    });
    deps.attachment = async (_thread, _turn, target) => {
      assert.equal(target, 'https://github.com/owner/repo/pull/8');
      return true;
    };
    const linked = await request('link');
    assert.equal(linked.attached, true);
    const shown = await request('present');
    assert.ok('presentation' in shown);
    assert.match(shown.presentation!, /PULL REQUEST\n/);
    assert.match(shown.presentation!, /pull\/8/);
    assert.doesNotMatch(shown.presentation!, /PULL REQUEST (OPENED|UPDATED)/);
    assert.deepEqual((await store.read()).records[0]!.delivery, receipt);
    assert.equal(creates, 1);
  });

  it('should publish authored content with the current verified checkout without a copied receipt', async () => {
    const content = { title: 'One poem', body: 'First line.\n\nSecond line with `code`.' };
    const preview = await request('prepare', content);
    assert.ok('publishRequest' in preview && preview.publishRequest);
    assert.deepEqual(preview.publishRequest, { action: 'publish', ...content });
    assert.equal(creates, 0);
    head = 'b'.repeat(40);
    const published = await request('publish', { ...content, body: 'Revised poem.' });
    assert.equal(published.status, 'published');
    await request('reconcile');
    assert.equal(creates, 1);
    assert.equal(pr!.title, content.title);
    assert.ok(String(pr!.body).startsWith('Revised poem.'));
    assert.ok(gitCalls.some((args) => args.some((arg) => arg.startsWith(`${head}:refs/heads/`))));
  });
  it('should reject a copied publication fingerprint before effects', async () => {
    await assert.rejects(
      request('publish', {
        title: 'A poem',
        body: 'Text',
        digest: 'a'.repeat(64),
      }),
      /unsupported fields/,
    );
    assert.equal(creates, 0);
    assert.ok(!gitCalls.some((args) => args.includes('push')));
  });
  it('should resume a failed link or recipient phase on the checkpointed pr', async () => {
    failLink = true;
    await assert.rejects(publish(), (error: unknown) => {
      assert.ok(error instanceof CodexDeliveryFailure);
      assert.match(error.message, /link unavailable/);
      assert.equal(error.pullRequest?.pullRequestNumber, 7);
      const failure = error.notices.find((notice) => notice.message.includes(url));
      assert.ok(failure?.message.includes(url));
      return true;
    });
    let saved = (await store.read()).records[0]!.delivery!;
    assert.equal(saved.pullRequest!.pullRequestNodeId, 'PR_7');
    assert.equal(saved.reconciled, false);
    failLink = false;
    failRecipient = true;
    const changed = structuredClone(manifest);
    changed.github['issue-assignment'].reviewers = [{ login: 'reviewer', 'node-id': 'U_reviewer' }];
    await writeFile(join(workspace, 'agent.yaml'), JSON.stringify(changed));
    await assert.rejects(publish(), /recipient unavailable/);
    saved = (await store.read()).records[0]!.delivery!;
    assert.equal(saved.pullRequest!.pullRequestNodeId, 'PR_7');
    failRecipient = false;
    await writeFile(join(workspace, 'agent.yaml'), JSON.stringify(manifest));
    assert.equal((await publish()).status, 'published');
    assert.equal(creates, 1);
  });
  it('should reconcile an older confirmed push before publishing a newer commit after a link failure', async () => {
    failLink = true;
    await assert.rejects(publish(), /link unavailable/);
    head = 'b'.repeat(40);
    failLink = false;
    assert.equal(
      (await publish({ title: 'Updated title', body: 'Updated body.' })).status,
      'published',
    );
    const delivery = (await store.read()).records[0]!.delivery!;
    assert.equal(delivery.pendingPush, undefined);
    assert.equal(delivery.pushedHead, head);
    assert.equal(creates, 1);
    assert.equal(gitCalls.filter((argv) => argv.includes('push')).length, 2);
  });
  it('should recover a lost link response from the retained pr without another mutation', async () => {
    lostLink = true;
    await assert.rejects(publish(), /link response lost/);
    assert.equal((await store.read()).records[0]!.delivery!.reconciled, false);
    assert.equal((await publish()).status, 'published');
    assert.equal(linkWrites, 1);
    assert.equal(creates, 1);
  });
  it('should retain uncertain creation intent instead of issuing another create', async () => {
    failCreate = true;
    await assert.rejects(publish(), /transport lost/);
    assert.equal((await store.read()).records[0]!.delivery!.creationAttempted, true);
    await assert.rejects(publish(), /creation-uncertain/);
    assert.equal(creates, 1);
  });
  it('should preserve native host-access failures for the authorized retry', async () => {
    const git = deps.git!;
    for (const code of ['EPERM', 'EACCES', 'automation-thread-host-access-required']) {
      const denied = Object.assign(new Error('host access required'), { code });
      deps.git = async (cwd, argv, signal) => {
        if (argv[0] === 'ls-remote') throw denied;
        return git(cwd, argv, signal);
      };
      await assert.rejects(publish(), (error) => error === denied);
      assert.equal(creates, 0);
      assert.ok(!gitCalls.some((argv) => argv.includes('push')));
    }
    deps.git = git;
    assert.equal((await publish()).status, 'published');
    assert.equal(creates, 1);
  });
  it('should keep initial association and operator unlinking independent of the delivery receipt', async () => {
    await publish();
    const receipt = structuredClone((await store.read()).records[0]!.delivery);
    const linked = await request('link');
    assert.equal(linked.status, 'linked');
    assert.deepEqual((await store.read()).records[0]!.pullRequestLink, receipt!.pullRequest);
    assert.deepEqual((await store.read()).records[0]!.delivery, receipt);
    deps.connect = async () => {
      throw new Error('unlink does not require a provider write');
    };
    assert.equal((await request('link', { pullRequest: null })).status, 'unlinked');
    assert.equal((await store.read()).records[0]!.pullRequestLink, null);
    assert.equal((await request('link')).status, 'unlinked');
    assert.deepEqual((await store.read()).records[0]!.delivery, receipt);
    assert.equal(creates, 1);
  });

  it('should link the newly published pr with or without its url without new human input', async () => {
    await publish();
    const receipt = structuredClone((await store.read()).records[0]!.delivery);
    deps.native!.operatorInput = async () => {
      throw new Error('reply-native-user-input-required');
    };
    deps.connect = async () => {
      throw new Error('unchanged association needs no provider write');
    };
    for (const input of [{ pullRequest: url }, {}, { pullRequest: url }]) {
      const linked = await request('link', input);
      assert.equal(linked.status, 'linked');
      assert.deepEqual((await store.read()).records[0]!.pullRequestLink, receipt!.pullRequest);
      assert.deepEqual((await store.read()).records[0]!.delivery, receipt);
    }
    for (const pullRequest of [
      null,
      'https://github.com/owner/repo/pull/8',
      'https://github.com/other/repo/pull/7',
    ])
      await assert.rejects(request('link', { pullRequest }), /reply-native-user-input-required/);
    assert.deepEqual((await store.read()).records[0]!.pullRequestLink, receipt!.pullRequest);
    assert.equal(creates, 1);
  });

  it('should not restore an explicitly cleared association without operator direction', async () => {
    await publish();
    await request('link', { pullRequest: null });
    deps.native!.operatorInput = async () => {
      throw new Error('reply-native-user-input-required');
    };
    await assert.rejects(request('link', { pullRequest: url }), /reply-native-user-input-required/);
    assert.equal((await request('link')).status, 'unlinked');
    assert.equal((await store.read()).records[0]!.pullRequestLink, null);
    assert.equal(creates, 1);
  });

  it('should recover a lost creation response by adopting the same verified pr', async () => {
    failCreate = true;
    await assert.rejects(publish(), /transport lost/);
    pr = {
      itemNodeId: 'PR_7',
      number: 7,
      state: 'open',
      baseRef: 'main',
      headRef: 'pirog-work',
      headRepository: 'owner/repo',
      title: 'Authored title',
      body: 'Authored body.',
    };
    assert.equal((await publish()).status, 'published');
    assert.equal(creates, 1);
    assert.equal((await store.read()).records[0]!.delivery!.pullRequest!.pullRequestNumber, 7);
  });
  it('should reject a competing publication reservation without replaying its effects', async () => {
    await request('prepare');
    const outcomes = await Promise.allSettled([request('publish', {}), request('publish', {})]);
    assert.equal(
      outcomes.filter(
        (outcome) => outcome.status === 'fulfilled' && outcome.value.status === 'published',
      ).length,
      1,
      JSON.stringify(outcomes),
    );
    assert.equal(
      outcomes.filter(
        (outcome) =>
          (outcome.status === 'fulfilled' && outcome.value.status === 'prepared') ||
          (outcome.status === 'rejected' &&
            /private-state-snapshot-conflict/.test(String(outcome.reason))),
      ).length,
      1,
    );
    assert.equal(creates, 1);
  });
  it('should verify the provider issue link instead of trusting closing prose', async () => {
    wrongIssueLink = true;
    await assert.rejects(publish(), /linkage-unverified/);
    assert.equal((await store.read()).records[0]!.delivery!.pullRequest!.pullRequestNumber, 7);
    assert.equal(linkReads, 0);
    assert.equal(linkWrites, 1);
    const retained = await request('present');
    assert.equal(retained.workflowStatus, 'native-unobserved');
    assert.match(String(retained.presentation), /pull\/7/);
    wrongIssueLink = false;
    await publish();
    assert.equal(creates, 1);
  });
  it('should link directly without waiting for closing prose to be parsed', async () => {
    const body = 'Authored body.\n\nCloses #3.';
    await request('prepare', { body });
    assert.equal((await request('publish', { body })).status, 'published');
    assert.equal(pr!.body, body);
    assert.equal(bodyWrites, 0);
    assert.equal(linkReads, 0);
    assert.equal(linkWrites, 1);
    await publish({ title: 'Authored title', body });
    assert.equal(linkWrites, 1);
    assert.equal(creates, 1);
  });
  it('should preserve authored content without requiring closing prose', async () => {
    await publish();
    assert.equal(pr!.body, 'Authored body.');
    assert.equal(bodyWrites, 0);
    await publish({ title: 'Updated title', body: 'Updated body without a closing reference.' });
    assert.equal(pr!.body, 'Updated body without a closing reference.');
    assert.equal(linkWrites, 1);
    assert.equal(creates, 1);
  });
  it('should present the published pr with a warning when native attachment inspection fails', async () => {
    await publish();
    const reconciled = await request(
      'reconcile',
      {},
      {
        attachment: async () => {
          throw new Error('native unavailable');
        },
      },
    );
    assert.equal(reconciled.status, 'ready');
    const presented = await request('present');
    assert.equal(presented.status, 'linked');
    assert.match(String(presented.presentation), /Pull request/);
    assert.ok(reconciled.notices?.some((notice) => notice.severity === 'warning'));
  });
  it('should suppress retained ssh transport notices while preserving actionable warnings', async () => {
    await publish();
    await store.exclusive(async (state, save) => {
      state.records[0]!.delivery!.notices = ['delivery-ssh-transport'];
      await save();
    });
    const presented = await request('present');
    assert.equal(presented.status, 'linked');
    assert.doesNotMatch(String(presented.presentation), /delivery-ssh-transport/);
    assert.equal(presented.notices?.length, 1);
    assert.equal(presented.notices?.[0]?.severity, 'warning');
    assert.match(String(presented.presentation), /delivery-attachment-pending/);
  });
  it('should require issue work or current operator direction and reject request-supplied authority', async () => {
    await store.exclusive(async (state, save) => {
      delete state.records[0]!.handoff;
      await save();
    });
    const find = deps.native!.find;
    deps.native!.find = async (...args) => ({ ...(await find(...args))!, followUpUserTurn: false });
    await assert.rejects(request('prepare'), /workflow-policy-held/);
    const current = {
      workflow: 'issue-assignment' as const,
      sourceThreadId: 'intake',
      automationId: 'schedule',
      definitionDigest: 'definition',
      policyDigest: 'policy',
    };
    await assert.rejects(
      request(
        'prepare',
        {},
        { schedule: { current, saved: { ...current, version: 1, capabilities: ['assessment'] } } },
      ),
      /schedule-reconciliation-required/,
    );
    await assert.rejects(
      request(
        'prepare',
        {},
        { schedule: { current, saved: { ...current, version: 1, capabilities: ['publication'] } } },
      ),
      /workflow-policy-held/,
    );
    await assert.rejects(request('prepare', { schedule: current }), {
      code: 'delivery-request-invalid',
    });
    assert.equal(creates, 0);
  });
  it('should publish retained implementation without another human turn or handoff', async () => {
    await store.exclusive(async (state, save) => {
      delete state.records[0]!.handoff;
      state.records[0]!.progression = { stage: 'implementation', via: 'work' };
      await save();
    });
    const find = deps.native!.find;
    deps.native!.find = async (...args) => ({ ...(await find(...args))!, followUpUserTurn: false });
    await publish();
    assert.equal(creates, 1);
    assert.equal((await request('reconcile')).status, 'ready');
    assert.equal(creates, 1);
  });
  async function workSchedule() {
    const configured = structuredClone(manifest);
    configured.github['issue-assignment'].mode = 'work';
    await writeFile(join(workspace, 'agent.yaml'), JSON.stringify(configured));
    const selected = await selectCodexTaskContext(pluginData, deps);
    const current = {
      workflow: 'issue-assignment' as const,
      sourceThreadId: 'intake',
      automationId: 'schedule',
      definitionDigest: 'definition',
      policyDigest: automationHash(selected.manifest.github?.notifications),
    };
    await store.exclusive(async (state, save) => {
      delete state.records[0]!.handoff;
      await save();
    });
    deps.schedule = { current, saved: { ...current, version: 1, capabilities: ['publication'] } };
  }
  it('should require an authored body before automatic publication without blocking recovery', async () => {
    await workSchedule();
    deps.authorizeSchedule = async () => {};
    for (const body of [undefined, '', '  \n']) {
      await assert.rejects(request('prepare', { body }), /delivery-body-required/);
      await assert.rejects(request('publish', { body }), /delivery-body-required/);
    }
    assert.equal(creates, 0);
    assert.equal(
      gitCalls.some((argv) => argv.includes('push')),
      false,
    );
    const body =
      'Added the marker. Exact bytes and final newline verified; git diff --check passed. Closes #3.';
    await request('prepare', { body });
    await request('publish', { body });
    assert.equal(pr!.body, body);
    // recovery must not require inventing a body for an already attempted publication.
    await store.exclusive(async (state, save) => {
      delete state.records[0]!.delivery!.body;
      await save();
    });
    await request('reconcile');
    assert.equal((await request('prepare')).status, 'prepared');
    assert.equal(creates, 1);
  });
  it('should publish with standing work authority', async () => {
    await workSchedule();
    deps.authorizeSchedule = async () => {};
    const published = await publish();
    assert.equal(published.status, 'published');
    assert.equal(creates, 1);
  });
  for (const boundary of ['push', 'create'])
    it(`should stop before ${boundary} when standing work authority is revoked during publication`, async () => {
      await workSchedule();
      let revoked = false;
      deps.authorizeSchedule = async () => {
        if (revoked) throw new Error('continuation-authority-changed');
      };
      if (boundary === 'push') {
        const git = deps.git!;
        deps.git = async (...args) => {
          const output = await git(...args);
          if (args[1].includes('--push')) revoked = true;
          return output;
        };
      } else {
        const connect = deps.connect!;
        deps.connect = async (...args) => {
          const connected = await connect(...args);
          const execute = connected.account.execute;
          connected.account.execute = async (...command) => {
            const output = await execute(...command);
            // this read happens inside publish, after the last outer schedule check.
            if (command[0].includes('repos/owner/repo/issues/3')) revoked = true;
            return output;
          };
          return connected;
        };
      }
      await assert.rejects(publish(), /continuation-authority-changed/);
      assert.equal(creates, 0);
      assert.equal(
        gitCalls.some((argv) => argv.includes('push')),
        boundary === 'create',
      );
    });
  it('should reject changed assignments foreign chats and dirty work before writes', async () => {
    await assert.rejects(request('prepare', {}, { threadId: 'other' }), /managed-issue-required/);
    dirty = true;
    await assert.rejects(request('prepare'), /uncommitted-work/);
    dirty = false;
    removeFixtureAssignment(fixture);
    await assert.rejects(request('prepare'), /dispatch-assignment-removed/);
    assert.equal(creates, 0);
    assert.ok(!gitCalls.some((argv) => argv.includes('push')));
  });
  it('should reject foreign or closed provider identity before checkpointing or linking', async () => {
    for (const mismatch of [
      { authorId: 'foreign' },
      { headRepositoryId: 'fork' },
      { headSha: 'b'.repeat(40) },
      { baseRef: 'release' },
      { state: 'closed' },
    ]) {
      bindingOverride = mismatch;
      await assert.rejects(
        publish(),
        (error: unknown) =>
          error instanceof Error &&
          'code' in error &&
          String(error.code).startsWith('github-delivery-binding-'),
      );
      assert.equal((await store.read()).records[0]!.delivery!.pullRequest, undefined);
      assert.equal(pr!.body, 'Authored body.');
      assert.equal(linkWrites, 0);
    }
    assert.equal(creates, 1);
  });
  it('should preserve an existing ssh push transport without adding overrides', async () => {
    const git = deps.git!;
    deps.git = async (cwd, argv, signal) =>
      argv[0] === 'remote' && argv.includes('--push')
        ? 'git@github.com:owner/repo.git'
        : git(cwd, argv, signal);
    await publish();
    assert.deepEqual(
      gitCalls.find((argv) => argv.includes('push')),
      ['push', '--set-upstream', 'origin', `${firstHead}:refs/heads/pirog-work`],
    );
    assert.ok(
      !(await store.read()).records[0]!.delivery!.notices!.includes('delivery-ssh-transport'),
    );
  });
  it('should reject every foreign or invalid push destination before pushing or creating a pr', async () => {
    const git = deps.git!;
    for (const pushUrls of [
      'https://github.com/other/repo.git',
      'https://github.com/owner/repo.git\nhttps://github.com/other/repo.git',
      '',
    ]) {
      deps.git = async (cwd, argv, signal) =>
        argv[0] === 'remote' && argv.includes('--push') ? pushUrls : git(cwd, argv, signal);
      await assert.rejects(publish(), /push-destination-mismatch/);
      assert.equal(remote, '');
      assert.equal(creates, 0);
      assert.ok(!gitCalls.some((argv) => argv.includes('push')));
    }
  });
  it('should reject changed or missing existing pr bindings before advancing the remote branch', async () => {
    await publish();
    const saved = { ...pr! };
    const body = pr!.body;
    head = 'b'.repeat(40);
    gitCalls = [];
    for (const mismatch of [
      { nodeId: 'PR_other' },
      { number: 8 },
      { authorId: 'foreign' },
      { repositoryId: 'R_other' },
      { headRepositoryId: 'fork' },
      { headSha: 'c'.repeat(40) },
      { baseRef: 'release' },
      { headRef: 'foreign' },
      { state: 'closed' },
    ]) {
      bindingOverride = mismatch;
      await assert.rejects(
        publish(),
        (error: unknown) =>
          error instanceof Error &&
          'code' in error &&
          String(error.code).startsWith('github-delivery-binding-'),
      );
      assert.equal(remote, firstHead);
      assert.equal(pr!.body, body);
    }
    bindingOverride = {};
    for (const changed of [
      undefined,
      { ...saved, state: 'closed' },
      { ...saved, itemNodeId: 'PR_other' },
    ]) {
      pr = changed;
      await assert.rejects(publish(), /incompatible pull request|no longer matches/);
      assert.equal(remote, firstHead);
    }
    assert.equal(creates, 1);
    assert.ok(!gitCalls.some((argv) => argv.includes('push')));
  });
  it('should leave closing links and recipients alone on a commit-only push', async () => {
    const configured = structuredClone(manifest);
    configured.github['issue-assignment'].reviewers = [
      { login: 'reviewer', 'node-id': 'U_reviewer' },
    ];
    await writeFile(join(workspace, 'agent.yaml'), JSON.stringify(configured));
    await publish();
    await request('link');
    assert.deepEqual(requestedReviewers, ['reviewer']);
    requestedReviewers = [];
    assignedRecipients = [];
    providerLink = false;
    failRecipient = true;
    head = 'b'.repeat(40);
    await publish();
    assert.equal(remote, head);
    assert.equal(linkReads, 0);
    assert.equal(providerLink, false);
    assert.deepEqual(assignedRecipients, []);
    assert.deepEqual(requestedReviewers, []);
  });
  it('should update the same pr when collaborator work is incorporated', async () => {
    await store.exclusive(async (state, save) => {
      const record = state.records[0]!;
      record.progression = { stage: 'implementation', via: 'work' };
      record.nativeWork = {
        selection: {
          version: 1,
          requestedSkill: 'implementation',
          defaultSkill: true,
          skill: { name: 'implementation', path: '/skill', scope: 'user', digest: 'a'.repeat(64) },
          observedAt: 1,
        },
      };
      await save();
    });
    await publish();
    await store.exclusive(async (state, save) => {
      delete state.records[0]!.handoff;
      await save();
    });
    const initialWork = structuredClone((await store.read()).records[0]!.nativeWork);
    deps.native!.operatorInput = async () => {
      throw new Error('native publication must not require another human-input receipt');
    };
    const operationId = (await store.read()).records[0]!.delivery!.id;
    head = 'b'.repeat(40);
    await publish();
    assert.equal(creates, 1);
    assert.equal((await store.read()).records[0]!.delivery!.id, operationId);
    assert.ok(
      gitCalls.some(
        (argv) => argv[0] === 'merge-base' && argv[2] === firstHead && argv[3] === head,
      ),
    );
    remote = 'c'.repeat(40);
    pr!.headSha = remote;
    await publish();
    assert.equal(remote, head);
    assert.equal(creates, 1);
    assert.deepEqual((await store.read()).records[0]!.nativeWork, initialWork);
  });
  for (const interruption of ['before', 'after'] as const)
    it(`should recover metadata updates interrupted ${interruption} the provider write`, async () => {
      await publish();
      bodyWrites = 0;
      const content = { title: 'Updated title', body: 'Includes the follow-up change.' };
      failPatch = interruption;
      await assert.rejects(publish(content), /update interrupted/);
      assert.equal((await store.read()).records[0]!.delivery!.reconciled, false);
      failPatch = false;
      await publish(content);
      assert.equal(pr!.title, content.title);
      assert.equal(pr!.body, content.body);
      assert.equal(bodyWrites, interruption === 'before' ? 2 : 1);
      assert.equal(creates, 1);
      assert.equal((await store.read()).records[0]!.delivery!.reconciled, true);
    });
  it('should freeze authored content while creation remains uncertain', async () => {
    failCreate = true;
    await assert.rejects(publish(), /transport lost/);
    await assert.rejects(
      publish({ title: 'Changed title', body: 'Changed body.' }),
      /delivery-content-changed/,
    );
    assert.equal(creates, 1);
    assert.equal(bodyWrites, 0);
  });
  for (const snapshot of [true, false])
    it(`should show neutral pr readback after metadata updates with snapshot ${snapshot}`, async () => {
      await publish();
      if (snapshot) {
        await request('compose');
        await request('candidate', { publicText: 'Delivers the requested change.' });
        await request('announce', {});
      }
      await publish({ title: 'New title', body: 'Revised description.' });
      const shown = await request('present');
      assert.ok('presentation' in shown);
      assert.match(shown.presentation!, /PULL REQUEST\n/);
      assert.doesNotMatch(shown.presentation!, /PULL REQUEST (OPENED|UPDATED)/);
      assert.match(shown.presentation!, /pull\/7/);
      assert.equal(pr!.title, 'New title');
      assert.equal(creates, 1);
      assert.doesNotMatch(
        shown.presentation!,
        /Original PR announcement|Delivers the requested change|#issuecomment-91/,
      );
      if (snapshot) {
        const repeated = await request('compose');
        assert.ok('presentation' in repeated);
        assert.equal(repeated.presentation, '');
      }
      assert.equal(announcement.posts, snapshot ? 1 : 0);
    });
  it('should preserve github body edits when explicitly updating only the title', async () => {
    await publish();
    pr!.body = 'Operator clarification. Closes #3';
    head = 'b'.repeat(40);
    await publish();
    assert.equal(pr!.body, 'Operator clarification. Closes #3');
    await publish({ title: 'Revised title', body: 'Authored body.' });
    assert.equal(pr!.title, 'Revised title');
    assert.equal(pr!.body, 'Operator clarification. Closes #3');
  });
  for (const checkpoint of ['prepare-save', 'push-save'] as const)
    it(`should preserve concurrent activity observations during follow-up ${checkpoint}`, async () => {
      await publish();
      head = 'b'.repeat(40);
      let observed = false;
      const observe = async () => {
        if (observed) return;
        observed = true;
        await store.exclusive(async (state, save) => {
          state.records[0]!.capacityObservation = {
            at: baseline + 90000,
            code: 'dispatch-capacity-native-active',
            threadId: 'child',
            turnId: 'turn',
          };
          state.records[0]!.lifecycleCheckedAt = baseline + 90000;
          state.run = {
            id: 'later-intake',
            automationId: 'intake',
            currentTimeIso: new Date(baseline + 90000).toISOString(),
            actions: 0,
          };
          await save();
        });
      };
      const preview = await request('prepare');
      const git = deps.git!;
      const find = deps.native!.find!;
      if (checkpoint === 'prepare-save')
        deps.native!.find = async (...args) => {
          await observe();
          return find(...args);
        };
      else
        deps.git = async (...args) => {
          if (args[1][0] === 'ls-remote') await observe();
          return git(...args);
        };
      assert.ok('publishRequest' in preview);
      const published = await runCodexDelivery(pluginData, { ...preview.publishRequest, id }, deps);
      assert.equal(published.status, 'published');
      const saved = await store.read();
      assert.equal(saved.records[0]!.capacityObservation?.at, baseline + 90000);
      assert.equal(saved.run?.id, 'later-intake');
      assert.equal(saved.records[0]!.delivery!.reconciled, true);
      assert.equal(remote, head);
      assert.equal(creates, 1);
    });
  it('should publish a new head after announcement with the provider closing reference retained', async () => {
    attached = true;
    await publish();
    await request('compose');
    await request('candidate', {
      publicText: 'Delivers the requested change.',
    });
    await request('announce', {});
    const retainedAnnouncement = (await store.read()).records[0]!.announcement;
    await request('link', { pullRequest: url });
    const initial = await request('present');
    assert.ok('presentation' in initial);
    assert.match(initial.presentation!, /Pull request/);
    assert.doesNotMatch(initial.presentation!, /Delivers the requested change|#issuecomment-91/);
    assert.doesNotMatch(initial.presentation!, /before this update/);
    head = 'b'.repeat(40);
    await publish({ title: String(pr!.title), body: String(pr!.body) });
    assert.equal(remote, head);
    const updated = (await store.read()).records[0]!.delivery!;
    assert.equal(updated.reconciled, true);
    assert.deepEqual((await store.read()).records[0]!.announcement, retainedAnnouncement);
    const shown = await request('present');
    assert.ok('presentation' in shown);
    assert.match(shown.presentation!, /PULL REQUEST UPDATED/);
    assert.doesNotMatch(shown.presentation!, /Original PR announcement/);
    assert.doesNotMatch(shown.presentation!, /before this update/);
    assert.doesNotMatch(shown.presentation!, /#issuecomment-91/);
    assert.doesNotMatch(shown.presentation!, /Delivers the requested change/);
    assert.equal(creates, 1);
    assert.equal(announcement.posts, 1);
  });
  for (const lostAnnouncement of [false, true])
    it(`should recover an interrupted follow-up push with a ${lostAnnouncement ? 'pending' : 'confirmed'} announcement`, async () => {
      await publish();
      await request('compose');
      await request('candidate', {
        publicText: 'Delivers the requested change.',
      });
      announcement.lost = lostAnnouncement;
      await request('announce', {});
      const retained = (await store.read()).records[0]!.delivery!;
      const retainedAnnouncement = (await store.read()).records[0]!.announcement;
      head = 'b'.repeat(40);
      const git = deps.git!;
      deps.git = async (...args) => {
        const output = await git(...args);
        if (args[1].includes('push')) throw new Error('push response lost');
        return output;
      };
      await assert.rejects(publish(), /push response lost/);
      assert.equal(remote, head);
      assert.equal((await store.read()).records[0]!.delivery!.pushedHead, retained.pushedHead);
      deps.git = git;
      providerLink = false;
      await publish();
      assert.equal(providerLink, false);
      const recovered = (await store.read()).records[0]!.delivery!;
      assert.equal(recovered.id, retained.id);
      assert.deepEqual(recovered.pullRequest, retained.pullRequest);
      assert.deepEqual((await store.read()).records[0]!.announcement, retainedAnnouncement);
      announcement.lost = false;
      assert.equal((await request('announce')).status, 'announced');
      const shown = await request('present');
      assert.doesNotMatch(String(shown.presentation), /#issuecomment-91/);
      assert.equal(creates, 1);
      assert.equal(gitCalls.filter((argv) => argv.includes('push')).length, 2);
      assert.equal(announcement.posts, 1);
    });
  it('should recover the verified followup head across calls without repeating the push', async () => {
    await publish();
    const previous = head;
    head = 'b'.repeat(40);
    const connect = deps.connect!;
    let lagged = 0;
    deps.connect = async (...args) => {
      const connection = await connect(...args);
      const execute = connection.account.execute;
      return {
        ...connection,
        account: {
          ...connection.account,
          execute: async (...parameters) => {
            const result = await execute(...parameters);
            if (
              lagged < 5 &&
              remote === head &&
              parameters[0].some((value) => value.includes('headSha:'))
            ) {
              lagged++;
              return {
                ...result,
                stdout:
                  'HTTP/2 200 OK\n\n' +
                  JSON.stringify({
                    ...JSON.parse(result.stdout.split('\n\n').slice(1).join('\n\n')),
                    headSha: previous,
                  }),
              };
            }
            return result;
          },
        },
      };
    };
    await assert.rejects(publish(), /The pull request head does not match the verified push/);
    assert.deepEqual((await store.read()).records[0]!.delivery!.pendingPush, {
      previousHead: previous,
      head,
    });
    assert.equal((await publish()).status, 'published');
    assert.equal(lagged, 5);
    assert.equal((await store.read()).records[0]!.delivery!.pendingPush, undefined);
    assert.equal(creates, 1);
    assert.equal(gitCalls.filter((argv) => argv.includes('push')).length, 2);
  });
});

describe('agent/codex-delivery native attachment', () => {
  const attachment = {
    attachmentType: 'pull_request',
    identityKey: '["github.com","owner","repo",7]',
    payload: { url, root: null, headBranch: null },
  };

  function inventory(tool: 'list_attachments' | 'list_artifacts', entries = [attachment]) {
    const key = tool === 'list_attachments' ? 'attachments' : 'artifacts';
    return {
      type: 'mcpToolCall',
      server: 'codex_app',
      tool,
      status: 'completed',
      result: { content: [{ type: 'text', text: JSON.stringify({ [key]: entries }) }] },
    };
  }

  function read(items: unknown[], turn = 'turn') {
    const request = async (method: string) =>
      method === 'thread/turns/list'
        ? { data: [{ id: 'turn' }] }
        : { data: items.map((item) => ({ turnId: 'turn', item })) };
    return codexDeliveryAttachment(request, 'child', turn, url);
  }

  it('should accept current and legacy attachment inventories from the owning turn', async () => {
    assert.equal(await read([inventory('list_attachments')]), true);
    assert.equal(await read([inventory('list_artifacts')]), true);
    assert.equal(await read([inventory('list_attachments')], 'other-turn'), undefined);
    assert.equal(await read([inventory('list_artifacts', [])]), false);
  });

  it('should use the latest native readback without masking absence or failure', async () => {
    const legacy = inventory('list_artifacts');
    const current = inventory('list_attachments');
    assert.equal(await read([legacy, inventory('list_attachments', [])]), false);
    assert.equal(await read([legacy, { ...current, status: 'failed' }]), undefined);
    const failed = { ...current, result: { isError: true, content: current.result.content } };
    assert.equal(await read([legacy, failed]), undefined);
  });

  it('should reject lookalike inventory evidence', async () => {
    const current = inventory('list_attachments');
    for (const invalid of [
      { ...current, type: 'agentMessage' },
      { ...current, server: 'other' },
      { ...current, result: inventory('list_artifacts').result },
    ]) {
      assert.equal(await read([invalid]), undefined);
    }
  });
});
