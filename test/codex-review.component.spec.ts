import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import acceptCodexIntakeOccurrence from '../agent/codex-intake-occurrence.ts';
import { automationHash } from '../agent/automation-hash.ts';
import { observeCodexActivity } from '../agent/tasks/dispatch/codex-capacity-reconcile.ts';

import codexReview, { type CodexReviewDependencies } from '../agent/tasks/review/codex-review.ts';
import type { GitHubPullRequestReview } from '../channels/github/provider/review-types.ts';
import { reviewEventState } from '../channels/github/provider/review-draft.ts';
import type { ReviewCI } from '../channels/github/provider/review-ci.ts';
import codexDispatchFixture from './codex-dispatch-fixture.ts';
import { account, fixturePullRequest } from './github-intake-fixture.ts';
import { reviewFixture, reviewClientFixture } from './github-review-fixtures.ts';
import runCodexFeedback, {
  type CodexFeedbackDependencies,
} from '../agent/tasks/feedback/codex-feedback.ts';
import { selectCodexTaskContext } from '../agent/tasks/context/codex-task-context.ts';

describe('agent/tasks/review native first review', () => {
  const f = codexDispatchFixture();
  let deps: CodexReviewDependencies;
  let ci: ReviewCI;
  let reviews: GitHubPullRequestReview[];
  let writes: number;
  let authorized: boolean;
  let requestAt: number;
  const target = 'https://github.com/owner/repo/pull/3';
  beforeEach(async () => {
    const pr = fixturePullRequest(f.fixture);
    f.fixture.item.title = 'Cloud Canon skill exclusions';
    pr.draft = false;
    ci = { head: pr.headSha, state: 'running', passing: false };
    reviews = [];
    writes = 0;
    authorized = true;
    requestAt = Date.parse('2020-01-01T00:00:00Z');
    await writeFile(
      join(f.workspace, 'agent.yaml'),
      JSON.stringify({
        ...f.manifest,
        github: {
          ...f.manifest.github,
          'review-request': { allowed: [{ login: account.login, 'node-id': account.nodeId }] },
        },
      }),
    );
    deps = {
      codexHome: f.codexHome,
      threadId: 'review-coordinator',
      native: f.deps.native,
      git: f.deps.git,
      readProjects: async () => [],
      activation: async () => ({
        threadId: 'review-coordinator',
        nativeId: 'native-intake',
        baseline: async () => 0,
      }),
      claimClient: {
        verify: async () => {},
        list: async () => [],
        create: async () => {
          throw new Error('local route must not publish a claim');
        },
        update: async () => {},
        remove: async () => {},
      },
      connect: async () => ({
        identity: account,
        resolveIdentity: async (value) =>
          value === 'U_operator'
            ? { login: 'operator', nodeId: 'U_operator', type: 'User' }
            : account,
        resolveIdentities: async (values) =>
          values.map((value) =>
            value === 'U_operator'
              ? { login: 'operator', nodeId: 'U_operator', type: 'User' }
              : account,
          ),
        getItem: f.fixture.client.getItem,
        getRepository: f.fixture.client.getRepository,
        discoverAssigned: f.fixture.client.discoverAssigned,
        listAssignmentEvents: f.fixture.client.listAssignmentEvents,
        discoverReviewRequests: async () => ({
          candidates: [
            {
              nodeId: f.fixture.item.nodeId,
              databaseId: f.fixture.item.databaseId,
              itemType: 'pull-request',
              number: 3,
              repositoryPath: '/repos/owner/repo',
              updatedAt: f.fixture.item.updatedAt,
            },
          ],
          incomplete: false,
          totalCount: 1,
          truncated: false,
          nextPage: 1,
        }),
        reviewRequests: {
          latest: async () => ({
            nodeId: 'E_review',
            databaseId: 33,
            event: authorized ? 'review_requested' : 'review_request_removed',
            createdAt: new Date(requestAt).toISOString(),
            requester: account,
            reviewer: account,
          }),
          current: async () =>
            authorized
              ? {
                  nodeId: 'E_review',
                  databaseId: 33,
                  event: 'review_requested',
                  createdAt: new Date(requestAt).toISOString(),
                  requester: account,
                  reviewer: account,
                }
              : undefined,
        },
        getReviewCI: async () => ci,
        getReviewRoutingContext: async () => ({ source: target, linkedIssueStatus: 'missing' }),
        reviews: {
          listReviews: async () => ({ values: reviews, nextPage: 1 }),
          getReviewComments: async () => [],
          submit: async (_owner, _name, _number, head, draft) => {
            writes++;
            const review = reviewFixture({
              author: account,
              body: draft.body,
              commitId: head,
              state: reviewEventState[draft.event],
              url: target + '#pullrequestreview-81',
            });
            reviews.push(review);
            return review;
          },
        },
      }),
    };
  });
  const call = (operation: string, input: Record<string, unknown> = {}, threadId = deps.threadId) =>
    codexReview(f.pluginData, { action: 'review', operation, ...input }, { ...deps, threadId });

  it('should preserve a retained review scan and its action count during native verification', async () => {
    const { journal } = await selectCodexTaskContext(f.pluginData, deps);
    const review = await deps.native!.occurrence('review-coordinator');
    await journal.observeIntake(async (state, save) => {
      state.run = { ...review, actions: 4 };
      await save();
    });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const activation = deps.activation!;
    deps.activation = async (...args) => {
      assert.equal(args[2], true);
      entered.resolve();
      await release.promise;
      return activation(...args);
    };
    const scan = call('scan');
    const attempt = {
      ...review,
      id: 'overlapping-assignment',
      automationId: 'issue-assignments',
    };
    let concurrent: Promise<unknown> | undefined;
    try {
      await Promise.race([
        entered.promise,
        scan.then(() => assert.fail('native verification was skipped')),
      ]);
      await assert.rejects(
        journal.exclusive(async () => {}, false),
        /private state file lock is busy/iu,
      );
      concurrent = journal.observeIntake(async (state, save) => {
        assert.deepEqual(state.run, { ...review, actions: 4 });
        await acceptCodexIntakeOccurrence(state, attempt, async () => {}, save);
      });
    } finally {
      release.resolve();
      await Promise.allSettled([scan, concurrent]);
    }
    const result = await scan;
    assert.equal('admitted' in result && result.admitted, 1);
    await concurrent;
    assert.deepEqual((await journal.read()).run, { ...attempt, actions: 0 });
  });

  it('should register issue assignments while a review request lookup is in flight', async () => {
    const { journal } = await selectCodexTaskContext(f.pluginData, deps);
    const client = await deps.connect!(f.workspace, new AbortController().signal);
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const lookup = client.reviewRequests.current;
    client.reviewRequests.current = async (...args) => {
      started.resolve();
      await resume.promise;
      return lookup(...args);
    };
    deps.connect = async () => client;
    const scan = call('scan');
    const assignment = {
      id: 'concurrent-assignment',
      automationId: 'issue-assignments',
      currentTimeIso: new Date(f.now).toISOString(),
    };
    try {
      await Promise.race([
        started.promise,
        scan.then(() => {
          throw new Error('lookup was skipped');
        }),
      ]);
      // Fail immediately if discovery holds the real per-agent dispatch lock.
      await journal.exclusive(
        (state, save) => acceptCodexIntakeOccurrence(state, assignment, async () => {}, save),
        false,
        'occurrence-registration',
      );
    } finally {
      resume.resolve();
      await scan;
    }
    const result = await scan;
    assert.equal('admitted' in result && result.admitted, 1);
    const state = await journal.read();
    assert.equal(state.run?.id, assignment.id);
    assert.equal(state.records.length, 1);
    assert.equal(state.records[0]?.reviewAdmission?.issue.number, 3);
  });

  it('should register assignments during the retirement lookup and keep the review on its own turn', async () => {
    await call('scan');
    const { journal } = await selectCodexTaskContext(f.pluginData, deps);
    const review = await deps.native!.occurrence('review-coordinator');
    const assignment = {
      ...review,
      automationId: 'issue-assignments',
      id: 'concurrent-assignment',
    };
    const client = await deps.connect!(f.workspace, new AbortController().signal);
    deps.connect = async () => client;
    const get = client.getRepository.bind(client);
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    client.getRepository = async (...args) => {
      started.resolve();
      await resume.promise;
      return get(...args);
    };
    ci.state = 'settled';
    const next = call('next', { target });
    try {
      await Promise.race([
        started.promise,
        next.then(() => {
          throw new Error('retirement lookup skipped');
        }),
      ]);
      await journal.exclusive(async (state, save) => {
        await acceptCodexIntakeOccurrence(state, assignment, async () => {}, save);
        state.records[0]!.capacityObservation = {
          at: f.now,
          code: 'dispatch-capacity-native-ended',
        };
        await save();
      }, false);
    } finally {
      resume.resolve();
      await next;
    }
    assert.equal((await next).status, 'routing-required');
    const state = await journal.read();
    assert.equal(state.run?.id, assignment.id);
    assert.ok(state.records[0]?.lifecycleCheckedAt);
    assert.equal(state.records[0]?.capacityObservation?.at, f.now);
    assert.equal(state.records[0]?.preparationObservation?.turnId, review.id);
  });

  it('should keep assignment progress written during a manual review lookup', async () => {
    const { journal } = await selectCodexTaskContext(f.pluginData, deps);
    const client = await deps.connect!(f.workspace, new AbortController().signal);
    const getItem = client.getItem;
    client.getItem = async (...args) => {
      await journal.exclusive(async (state, save) => {
        state.discoveryProgress = { pending: true, reported: false, sources: 2 };
        await save();
      }, false);
      return getItem(...args);
    };
    deps.connect = async () => client;
    assert.equal((await call('launch', { target }, 'operator')).status, 'admitted');
    const state = await journal.read();
    assert.equal(state.discoveryProgress?.sources, 2);
    assert.equal(state.records[0]?.reviewAdmission?.origin.kind, 'operator');
  });

  it('should preserve a manual review admitted during discovery of the same pr', async () => {
    const client = await deps.connect!(f.workspace, new AbortController().signal);
    const lookup = client.reviewRequests.current;
    client.reviewRequests.current = async (...args) => {
      const event = await lookup(...args);
      assert.equal((await call('launch', { target }, 'operator')).status, 'admitted');
      return event;
    };
    deps.connect = async () => client;
    const result = await call('scan');
    assert.equal(result.status, 'partial');
    assert.equal('admitted' in result && result.admitted, 0);
    const { journal } = await selectCodexTaskContext(f.pluginData, deps);
    const { records } = await journal.read();
    assert.equal(records.length, 1);
    assert.equal(records[0]?.reviewAdmission?.origin.kind, 'operator');
    assert.equal(records[0]?.supersededBy, undefined);
  });

  it('should admit only review events strictly after activation even on a delayed first scan', async () => {
    const at = requestAt + 1000;
    deps.activation = async () => ({
      threadId: 'review-coordinator',
      nativeId: 'native-intake',
      baseline: async () => at,
    });
    for (const offset of [-1, 0, 1]) {
      requestAt = at + offset;
      const result = await call('scan');
      assert.equal('admitted' in result && result.admitted, offset > 0 ? 1 : 0);
    }
    const again = await call('scan');
    assert.equal('admitted' in again && again.admitted, 0);
  });

  for (const kind of ['catalog-missing', 'unsupported'] as const) {
    it(`should reconcile a verified ${kind} reviewer creation rejection with a bounded retry`, async () => {
      ci.state = 'settled';
      await call('scan');
      const { journal } = await selectCodexTaskContext(f.pluginData, deps);
      const limit = kind === 'unsupported' ? 1 : 3;
      const code =
        kind === 'unsupported'
          ? 'dispatch-creation-settings-unsupported'
          : 'dispatch-creation-exhausted';
      let originalSettings: { model: string; thinking: string } | undefined;
      for (let count = 1; count <= limit; count++) {
        assert.equal((await call('next')).status, 'routing-required');
        await call('prepare', {
          target,
          assessment: {
            complexity: count === 1 ? 'medium' : 'high',
            reason: 'Review the changed behavior.',
          },
        });
        const record = (await journal.read()).records[0]!;
        const request = record.request!;
        originalSettings ??= { model: request.model, thinking: request.thinking };
        assert.deepEqual({ model: request.model, thinking: request.thinking }, originalSettings);
        deps.native!.unsubmittedCreation = async (caller, prepared, _turn, expected) => {
          assert.equal(caller, record.sourceThreadId);
          assert.equal(prepared.turnId, record.preparationTurnId);
          assert.deepEqual(expected, request);
          return {
            turnId: prepared.turnId!,
            rejection: { kind, message: 'Model catalog unavailable.' },
          };
        };
        f.now += 60000;
        const result = await call('next');
        assert.equal(result.status, count === limit ? 'obstacles' : 'creation-unsubmitted');
        const saved = (await journal.read()).records[0]!;
        assert.equal(saved.creationFailure?.count, count);
        assert.equal(saved.creationRecovery?.latest?.kind, 'rejected');
        assert.equal(saved.request, undefined);
        if (count === limit) {
          assert.equal(saved.blocker, code);
          const next = await call('next');
          assert.ok('obstacles' in next && next.obstacles?.some((item) => item.code === code));
        }
      }
    });
  }

  for (const race of [
    'assignment progress',
    'lifecycle refresh',
    'replacement review turn',
    'revision change',
    'reset',
  ] as const) {
    it(`should handle ${race} during review ci polling`, async () => {
      await call('scan');
      const { journal } = await selectCodexTaskContext(f.pluginData, deps);
      const client = await deps.connect!(f.workspace, new AbortController().signal);
      deps.connect = async () => client;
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
            else {
              const automationId =
                race === 'assignment progress' ? 'issue-assignments' : state.run!.automationId;
              state.run = { ...state.run!, automationId, id: 'concurrent-turn', actions: 1 };
            }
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
        assert.equal((await journal.read()).run?.automationId, 'issue-assignments');
      } else if (race === 'replacement review turn') {
        await assert.rejects(next, /dispatch-occurrence-mismatch/u);
        const after = await journal.read();
        assert.equal(after.run?.id, 'concurrent-turn');
        assert.equal(after.records[0]?.context, undefined);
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

  it('should discard a displaced review turn after an assignment registers', async () => {
    const { journal } = await selectCodexTaskContext(f.pluginData, deps);
    const client = await deps.connect!(f.workspace, new AbortController().signal);
    deps.connect = async () => client;
    ci.state = 'settled';
    await call('scan');
    const review = await deps.native!.occurrence('review-coordinator');
    let latest = review;
    deps.native = { ...deps.native!, occurrence: async () => latest };
    const get = client.getReviewRoutingContext.bind(client);
    client.getReviewRoutingContext = async (...args) => {
      latest = { ...review, id: 'new-review' };
      for (const o of [
        latest,
        { ...review, id: 'assignment-c', automationId: 'issue-assignments' },
      ])
        await journal.exclusive(
          (state, save) => acceptCodexIntakeOccurrence(state, o, async () => {}, save),
          false,
        );
      return get(...args);
    };
    await assert.rejects(call('next', { target }), /dispatch-occurrence-mismatch/u);
    const state = await journal.read();
    assert.equal(state.run?.id, 'assignment-c');
    assert.equal(state.records[0]!.preparationObservation, undefined);
    assert.notEqual(latest.id, review.id);
  });
  it('should discard a receipt lookup if its reviewer retires during the read', async () => {
    const client = await deps.connect!(f.workspace, new AbortController().signal);
    deps.connect = async () => client;
    ci.state = 'settled';
    await call('scan');
    await call('next');
    await call('prepare', {
      target,
      assessment: { complexity: 'medium', reason: 'Inspect the revision.' },
    });
    f.created();
    await call('reconcile', { target });
    await call(
      'publish',
      { draft: { event: 'COMMENT', body: 'Reviewed the change.', comments: [] } },
      'issue-thread',
    );
    const { journal } = await selectCodexTaskContext(f.pluginData, deps);
    const list = client.reviews.listReviews.bind(client.reviews);
    client.reviews.listReviews = async (...args) => {
      await journal.reset('replacement');
      return list(...args);
    };
    await assert.rejects(
      call('reconcile', {}, 'issue-thread'),
      /notification-reset-stale-operation/u,
    );
    assert.equal(writes, 1);
    assert.equal((await journal.read()).records.length, 0);
  });

  for (const changeOwner of [false, true]) {
    it(`should ${changeOwner ? 'discard routing context for a superseded review' : 'allow lifecycle progress during the routing lookup'}`, async () => {
      await call('scan');
      const { journal } = await selectCodexTaskContext(f.pluginData, deps);
      const client = await deps.connect!(f.workspace, new AbortController().signal);
      deps.connect = async () => client;
      ci.state = 'settled';
      const lookup = client.getReviewRoutingContext.bind(client);
      client.getReviewRoutingContext = async (...args) => {
        await journal.exclusive(async (state, save) => {
          const record = state.records[0]!;
          if (changeOwner) record.supersededBy = 'a'.repeat(64);
          else record.lifecycleCheckedAt = 12345;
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
      }
    });
  }

  for (const configuredExists of [true, false]) {
    it(`should ${configuredExists ? 'prefer the configured clone over another saved clone' : 'prepare a projectless review when the configured clone is missing'}`, async () => {
      const manifestPath = join(f.workspace, 'agent.yaml');
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
      const other = join(f.workspace, 'repo');
      await mkdir(other, { mode: 0o700 });
      const configured = configuredExists ? f.source : join(f.workspace, 'missing');
      manifest.git = {
        worktrees: {
          repositories: {
            local: { ['github-' + f.fixture.repository.databaseId]: configured },
            'working-directory': f.workspace,
          },
        },
      };
      await writeFile(manifestPath, JSON.stringify(manifest));
      const saved = {
        projectId: 'configured-clone',
        path: f.source,
        projectKind: 'local',
        hostId: 'local',
        isGitRepository: true,
      };
      deps.readProjects = async () => [{ ...saved, projectId: 'other-clone', path: other }, saved];
      ci.state = 'settled';
      await call('scan');
      assert.equal((await call('next')).status, 'routing-required');
      const prepared = await call('prepare', {
        target,
        assessment: { complexity: 'medium', reason: 'Review interacting concerns.' },
      });
      assert.equal(prepared.status, 'prepared');
      const { journal } = await selectCodexTaskContext(f.pluginData, deps);
      assert.deepEqual(
        (await journal.read()).records[0]!.request?.target,
        configuredExists
          ? { type: 'project', projectId: saved.projectId, environment: { type: 'local' } }
          : { type: 'projectless' },
      );
    });
  }

  it('should prepare a projectless review when native project inventory is unavailable', async () => {
    const { journal } = await selectCodexTaskContext(f.pluginData, deps);
    ci.state = 'settled';
    await call('scan');
    assert.equal((await call('next', { target })).status, 'routing-required');
    deps.readProjects = async () => {
      await journal.exclusive(async () => {}, false);
      return undefined;
    };
    const prepared = await call('prepare', {
      target,
      assessment: { complexity: 'medium', reason: 'Review interacting concerns.' },
    });
    assert.equal(prepared.status, 'prepared');
    assert.deepEqual((await journal.read()).records[0]!.request?.target, { type: 'projectless' });
  });

  it('should reserve scheduled review preparation before an overlapping assignment registers', async () => {
    const { journal } = await selectCodexTaskContext(f.pluginData, deps);
    const client = await deps.connect!(f.workspace, new AbortController().signal);
    deps.connect = async () => client;
    ci.state = 'settled';
    await call('scan');
    assert.equal((await call('next', { target })).status, 'routing-required');
    const before = (await journal.read()).run!;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const lookup = client.getReviewCI.bind(client);
    client.getReviewCI = async (...args) => {
      entered.resolve();
      await release.promise;
      return lookup(...args);
    };
    const prepare = call('prepare', {
      target,
      assessment: { complexity: 'medium', reason: 'Review interacting concerns.' },
    });
    const assignment = {
      ...before,
      id: 'overlapping-assignment',
      automationId: 'issue-assignments',
    };
    let concurrent: Promise<unknown> | undefined;
    try {
      await Promise.race([
        entered.promise,
        prepare.then(() => assert.fail('review readiness lookup was skipped')),
      ]);
      await assert.rejects(
        journal.exclusive(async () => {}, false),
        /private state file lock is busy/iu,
      );
      concurrent = journal.exclusive(async (state, save) => {
        assert.deepEqual(state.run, { ...before, actions: before.actions + 1 });
        assert.ok(state.records[0]!.request);
        await acceptCodexIntakeOccurrence(state, assignment, async () => {}, save);
      });
    } finally {
      release.resolve();
      await Promise.allSettled([prepare, concurrent]);
    }
    assert.equal((await prepare).status, 'prepared');
    await concurrent;
    assert.deepEqual((await journal.read()).run, { ...assignment, actions: 0 });
  });

  for (const [match, expectedTarget] of [
    ['unique', 'only the matching local project'],
    ['missing', 'a projectless review when no project matches'],
    ['ambiguous', 'a projectless review when multiple projects match'],
  ] as const) {
    it(`should prepare ${expectedTarget}`, async () => {
      const unrelated = join(f.workspace, 'unrelated');
      const subdirectory = join(f.source, 'subdirectory');
      await mkdir(subdirectory);
      await mkdir(unrelated);
      await chmod(unrelated, 0o775);
      const saved = {
        path: f.source,
        projectId: 'review-project',
        projectKind: 'local',
        hostId: 'local',
        isGitRepository: true,
      };
      deps.readProjects = async () => [
        { ...saved, path: unrelated, projectId: 'unrelated-project' },
        { ...saved, path: subdirectory, projectId: 'nested-project' },
        ...(match === 'missing' ? [] : [saved]),
        ...(match === 'ambiguous' ? [{ ...saved, projectId: 'other-match' }] : []),
      ];
      const git = deps.git!;
      deps.git = async (cwd, argv, signal) => {
        assert.notEqual(argv[0], 'fetch');
        assert.notEqual(cwd, unrelated);
        // Git inherits the parent checkout's origin and top-level path here.
        return git(cwd === subdirectory ? f.source : cwd, argv, signal);
      };
      ci.state = 'settled';
      await call('scan');
      assert.equal((await call('next')).status, 'routing-required');
      const prepared = await call('prepare', {
        target,
        assessment: { complexity: 'medium', reason: 'Review interacting concerns.' },
      });
      assert.equal(prepared.status, 'prepared');
      const { journal } = await selectCodexTaskContext(f.pluginData, deps);
      const record = (await journal.read()).records[0]!;
      assert.deepEqual(
        record.request?.target,
        match === 'unique'
          ? { type: 'project', projectId: saved.projectId, environment: { type: 'local' } }
          : { type: 'projectless' },
      );
      assert.equal(record.project, undefined);
      assert.equal(record.worktree, undefined);
      f.created();
      assert.equal((await call('reconcile', { target })).status, 'reconciled');
    });
  }

  for (const change of [
    'assignment progress',
    'owner reconciliation',
    'revision',
    'reset',
  ] as const) {
    it(`should handle concurrent ${change} during reviewer context lookup`, async () => {
      ci.state = 'settled';
      await call('scan');
      await call('next');
      await call('prepare', {
        target,
        assessment: { complexity: 'medium', reason: 'Review the changes.' },
      });
      f.created();
      const { journal } = await selectCodexTaskContext(f.pluginData, deps);
      const native = deps.native!;
      const mutate = async () => {
        if (change === 'owner reconciliation') {
          const result = await codexReview(
            f.pluginData,
            { action: 'review', operation: 'reconcile', target },
            { ...deps, native },
          );
          assert.equal(result.status, 'reconciled');
          return;
        }
        if (change === 'reset') return journal.reset('during-context');
        await journal.exclusive(async (state, save) => {
          if (change === 'revision') state.records[0]!.reviewAdmission!.head = 'f'.repeat(40);
          else state.discoveryProgress = { pending: true, reported: false, sources: 2 };
          await save();
        }, false);
      };
      const find = deps.native!.find;
      deps.native = {
        ...deps.native!,
        find: async (input) => {
          await mutate();
          return find(input);
        },
      };
      const context = call('context', {}, 'issue-thread');
      if (change === 'owner reconciliation') {
        assert.equal((await context).status, 'verified');
        assert.equal((await journal.read()).records[0]?.threadId, 'issue-thread');
      } else if (change === 'assignment progress') {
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

  it('should preserve a competing publication that finishes during the readiness lookup', async () => {
    ci.state = 'settled';
    await call('scan');
    await call('next');
    await call('prepare', {
      target,
      assessment: { complexity: 'medium', reason: 'Review the changes.' },
    });
    f.created();
    await call('reconcile', { target });
    const client = await deps.connect!(f.workspace, new AbortController().signal);
    deps.connect = async () => client;
    const publish = (body: string) =>
      call('publish', { draft: { event: 'COMMENT', body, comments: [] } }, 'issue-thread');
    const getCI = client.getReviewCI;
    client.getReviewCI = async (...args) => {
      client.getReviewCI = getCI;
      assert.equal((await publish('The competing review.')).status, 'published');
      return getCI(...args);
    };
    await assert.rejects(publish('The original review.'), /review-owner-changed/u);
    const { journal } = await selectCodexTaskContext(f.pluginData, deps);
    const publication = (await journal.read()).records[0]?.reviewPublication;
    assert.equal(writes, 1);
    assert.equal(publication?.draft.body, 'The competing review.');
    assert.equal(publication?.receipt?.databaseId, 81);
  });

  it('should resume an old review request through running ci and publish once', async () => {
    const scan = await call('scan');
    assert.equal(scan.status, 'observed');
    assert.equal((await call('scan')).status, 'observed');
    const waiting = await call('next', { projects: f.projects });
    assert.equal(waiting.status, 'unchanged');
    assert.ok('presentation' in waiting && String(waiting.presentation).includes('Waiting for CI'));
    assert.equal((await call('next', { projects: f.projects })).status, 'unchanged');
    assert.equal(writes, 0);
    ci.state = 'settled';
    assert.equal((await call('next', { projects: f.projects })).status, 'routing-required');
    const prepared = await call('prepare', {
      target,
      assessment: { complexity: 'medium', reason: 'Review interacting concerns.' },
    });
    assert.equal(prepared.status, 'prepared');
    const { journal } = await selectCodexTaskContext(f.pluginData, deps);
    const request = (await journal.read()).records[0]!.request!;
    assert.equal(request.title, '#3: REVIEW CLOUD CANON SKILL EXCLUSIONS');
    assert.ok(request.prompt.includes('[@receiver](https://github.com/receiver)'));
    assert.ok(request.prompt.includes('owner/repo#3 · Cloud Canon skill exclusions'));
    assert.equal((await call('reconcile', { target })).status, 'creation-uncertain');
    f.created();
    const context = await call('context', {}, 'issue-thread');
    assert.equal(context.status, 'verified'); // child begins before coordinator bookkeeping
    assert.equal((await call('reconcile', { target })).status, 'reconciled');
    const result = await call(
      'publish',
      {
        draft: {
          event: 'REQUEST_CHANGES',
          body: '@operator Fix the demonstrated failed assertion.',
          comments: [],
        },
      },
      'issue-thread',
    );
    assert.equal(result.status, 'published');
    assert.equal(writes, 1);
    const recovered = await call('reconcile', {}, 'issue-thread');
    assert.equal(recovered.status, 'reconciled');
    assert.ok('presentation' in result && typeof result.presentation === 'string');
    assert.ok(result.presentation.includes('@operator Fix the demonstrated failed assertion.'));
    assert.ok(result.presentation.includes(target + '#pullrequestreview-81'));
    assert.ok('presentation' in recovered && recovered.presentation === result.presentation);
    assert.equal(writes, 1);
    const { records } = await journal.read();
    assert.equal(records.length, 1);
    assert.equal(records[0]?.threadId, 'issue-thread');
    assert.equal(records[0]?.reviewPublication?.receipt?.databaseId, 81);
  });

  it('should retain a removed request without launching or publishing', async () => {
    await call('scan');
    authorized = false;
    ci.state = 'settled';
    assert.equal((await call('next', { projects: f.projects })).status, 'unchanged');
    assert.equal(writes, 0);
  });

  async function start() {
    ci.state = 'settled';
    await call('scan');
    await call('next', { projects: f.projects });
    await call('prepare', {
      target,
      assessment: { complexity: 'medium', reason: 'Contained review.' },
    });
    f.created();
    await call('reconcile', { target });
  }

  it('should quietly finish an idle review when assignment activity changes during lifecycle polling', async () => {
    await start();
    Object.assign(f.native!, { status: 'idle', turnEnded: true });
    const { journal } = await selectCodexTaskContext(f.pluginData, deps);
    await journal.exclusive(async (state, save) => {
      delete state.records[0]!.lifecycleCheckedAt;
      delete state.records[0]!.nativeInactive;
      await save();
    });
    const client = await deps.connect!(f.workspace, new AbortController().signal);
    const read = client.getRepository.bind(client);
    const at = Date.now();
    let refreshed = false;
    client.getRepository = async (...args) => {
      if (!refreshed) {
        await journal.exclusive(async (state, save) => {
          observeCodexActivity(state.records[0]!, f.native!, at);
          await save();
        }, false);
        refreshed = true;
      }
      return read(...args);
    };
    deps.connect = async () => client;

    const result = await call('next');
    assert.equal(result.status, 'unchanged');
    assert.ok('quietResponse' in result && result.quietResponse);
    const [record] = (await journal.read()).records;
    assert.ok(record?.lifecycleCheckedAt);
    assert.equal(record.capacityObservation?.at, at);
    assert.equal(record.nativeInactive, true);
    assert.equal(record.reviewInput, undefined);
    assert.equal(writes, 0);
  });

  it('should defer an idle reviewer handoff when its native turn changes during ci polling', async () => {
    await start();
    Object.assign(f.native!, { status: 'idle', turnEnded: true });
    ci.changeFingerprint = 'new-evidence';
    const { journal } = await selectCodexTaskContext(f.pluginData, deps);
    const client = await deps.connect!(f.workspace, new AbortController().signal);
    deps.connect = async () => client;
    client.getReviewCI = async () => {
      await journal.exclusive(async (state, save) => {
        state.discoveryProgress = { pending: true, reported: false, sources: 1 };
        await save();
      }, false);
      Object.assign(f.native!, { status: 'active', turnEnded: false, turnId: 'operator-turn' });
      return ci;
    };
    assert.equal((await call('next')).status, 'unchanged');
    const after = await journal.read();
    assert.equal(after.discoveryProgress?.sources, 1);
    assert.equal(after.records[0]?.reviewInput, undefined);
  });

  it('should upgrade an unchanged saved observation and revisit a new head with identical checks', async () => {
    ci.changeFingerprint = 'no-checks';
    await start();
    Object.assign(f.native!, { status: 'idle', turnEnded: true });
    const current = await selectCodexTaskContext(f.pluginData, deps);
    await current.journal.exclusive(async (state, save) => {
      state.records[0]!.reviewObservation =
        'review:' + automationHash(['no-checks', 'E_review', 'release']);
      await save();
    });
    assert.equal((await call('next', { projects: f.projects })).status, 'unchanged');
    const repaired = fixturePullRequest(f.fixture, 'b'.repeat(40));
    repaired.draft = false;
    ci.head = repaired.headSha;
    assert.equal((await call('next', { projects: f.projects })).status, 'evidence-prepared');
  });

  it('should resume the same idle reviewer once while assignment capacity refreshes', async () => {
    await start();
    Object.assign(f.native!, { status: 'idle', turnEnded: true });
    ci.state = 'running';
    assert.equal((await call('next', { projects: f.projects })).status, 'unchanged');
    assert.equal((await call('next', { projects: f.projects })).status, 'unchanged');
    ci.state = 'settled';
    const { journal } = await selectCodexTaskContext(f.pluginData, deps);
    const client = await deps.connect!(f.workspace, new AbortController().signal);
    const at = Date.now();
    client.getReviewCI = async () => {
      await journal.exclusive(async (state, save) => {
        observeCodexActivity(state.records[0]!, f.native!, at);
        await save();
      }, false);
      return ci;
    };
    deps.connect = async () => client;
    const result = await call('next', { projects: f.projects });
    assert.equal(result.status, 'evidence-prepared');
    assert.equal((await journal.read()).records[0]?.capacityObservation?.at, at);
    deps.continuationNative = async () => ({ status: 'uncertain' });
    assert.equal((await call('reconcile', { target })).status, 'input-uncertain');
    deps.continuationNative = async () => ({
      status: 'verified',
      turnId: 'second-turn',
      ended: true,
    });
    assert.equal((await call('reconcile', { target })).status, 'reconciled');
    assert.equal((await call('next', { projects: f.projects })).status, 'unchanged');
    assert.equal(writes, 0);
  });

  it('should revisit settled evidence in the same chat without replaying a confirmed review', async () => {
    await start();
    const publish = (event: string, body: string) =>
      call('publish', { draft: { event, body, comments: [] } }, 'issue-thread');
    assert.equal((await publish('REQUEST_CHANGES', 'The assertion fails.')).status, 'published');
    ci.passing = true;
    assert.equal((await call('next', { projects: f.projects })).status, 'unchanged');
    Object.assign(f.native!, { status: 'idle', turnEnded: true });
    const next = await call('next', { projects: f.projects });
    assert.equal(next.status, 'evidence-prepared');
    assert.ok(
      'nativeHandoff' in next && JSON.stringify(next.nativeHandoff).includes('issue-thread'),
    );
    Object.assign(f.native!, { turnId: 'updated-turn', status: 'active', turnEnded: false });
    assert.equal(
      (await publish('APPROVE', 'The new result resolves the finding.')).status,
      'published',
    );
    assert.equal(
      (await publish('APPROVE', 'The new result resolves the finding.')).status,
      'reconciled',
    );
    assert.equal(writes, 2);
    Object.assign(f.native!, { status: 'idle', turnEnded: true });
    deps.continuationNative = async () => ({
      status: 'verified',
      turnId: 'updated-turn',
      ended: true,
    });
    assert.equal((await call('reconcile', { target })).status, 'reconciled');
    assert.equal((await call('next', { projects: f.projects })).status, 'unchanged');
  });

  it('should honor operator model selections without requiring a request or activating a schedule', async () => {
    authorized = false;
    deps.native = {
      ...deps.native!,
      operatorInput: async () => ({ turnId: 'operator-turn', inputId: 'operator-input' }),
    };
    assert.equal(
      (await call('launch', { target, overrides: { model: 'openai/gpt-6-astra' } }, 'operator'))
        .status,
      'admitted',
    );
    ci.state = 'settled';
    assert.equal(
      (await call('next', { target, projects: f.projects }, 'operator')).status,
      'routing-required',
    );
    const result = await call(
      'prepare',
      { target, assessment: { complexity: 'low', reason: 'Small review.' } },
      'operator',
    );
    assert.equal(result.status, 'prepared');
    const records = (await f.readDispatchState()).records as Array<{ request?: { model: string } }>;
    assert.equal(records[0]!.request!.model, 'gpt-6-astra');
  });

  it('should preserve native preparation denials through later scans', async () => {
    ci.state = 'settled';
    await call('scan');
    await call('next', { projects: f.projects });
    deps.native = {
      ...deps.native!,
      intakeDenial: async () => ({
        sourceThreadId: 'review-coordinator',
        turnId: 'first',
        callId: 'denied',
        operation: 'prepare',
        automatic: true,
      }),
    };
    await assert.rejects(
      call('prepare', { target, assessment: { complexity: 'medium', reason: 'Contained.' } }),
      /review-native-approval-denied/,
    );
    deps.native = { ...deps.native!, intakeDenial: async () => undefined };
    assert.equal((await call('next', { projects: f.projects })).status, 'obstacles');
    assert.equal(writes, 0);
  });

  it('should deliver authorized reviewer feedback through the existing exact-source owner without issue assignment', async () => {
    const path = join(f.workspace, 'agent.yaml');
    const manifest = JSON.parse(await readFile(path, 'utf8'));
    delete manifest.github['issue-assignment'];
    manifest.github['review-request'].allowed.push({ login: 'operator', 'node-id': 'U_operator' });
    await writeFile(path, JSON.stringify(manifest));
    await start();
    Object.assign(f.native!, { status: 'idle', turnEnded: true });
    const current = await selectCodexTaskContext(f.pluginData, deps);
    const store = current.journal;
    await store.exclusive(async (state, save) => {
      state.records[0]!.feedback = { startedAt: 0, baseline: {}, events: [] };
      await save();
    });
    assert.equal(
      (
        await call(
          'publish',
          {
            draft: { event: 'COMMENT', body: 'Why is the fallback safe?', comments: [] },
          },
          'issue-thread',
        )
      ).status,
      'published',
    );
    const source = {
      nodeId: 'C_explanation',
      databaseId: 77,
      author: { login: 'operator', nodeId: 'U_operator', type: 'User' },
      body: '@receiver The caller validates the input before using this fallback.',
      bodyTruncated: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const authority = {
      workflow: 'review-request' as const,
      automationId: 'native-intake',
      sourceThreadId: 'review-coordinator',
      policyDigest: current.digest,
      definitionDigest: current.digest,
    };
    const feedbackDeps: CodexFeedbackDependencies = {
      ...f.deps,
      threadId: 'review-coordinator',
      activation: async () => ({
        sourceThreadId: authority.sourceThreadId,
        schedule: {
          current: authority,
          saved: { ...authority, version: 1, capabilities: ['feedback', 'publication'] },
        },
      }),
      feedbackConnect: async (workspace, signal) => {
        const provider = await f.deps.feedbackConnect!(workspace, signal);
        return {
          ...provider,
          comments: {
            ...provider.comments,
            identity: account,
            listIssueComments: async () => ({ comments: [source], truncated: false }),
            getIssueComment: async () => source,
            reviews: {
              ...reviewClientFixture(reviewFixture(), []),
              listReviews: async () => ({ values: [], nextPage: 1 }),
            },
          },
        } as unknown as typeof provider;
      },
      continuationNative: async () => ({
        status: 'verified',
        turnId: 'feedback-turn',
        ended: false,
      }),
    };
    const result = await runCodexFeedback(f.pluginData, { action: 'next' }, feedbackDeps);
    assert.equal(result.status, 'feedback-prepared');
    assert.ok('id' in result && 'eventId' in result);
    Object.assign(f.native!, { turnId: 'feedback-turn', status: 'active', turnEnded: false });
    const context = await runCodexFeedback(
      f.pluginData,
      { action: 'context', id: result.id, eventId: result.eventId },
      { ...feedbackDeps, threadId: 'issue-thread' },
    );
    assert.equal(context.status, 'verified');
    assert.ok('issueStage' in context && context.issueStage === 'review');
    assert.ok('replyTarget' in context && context.replyTarget === target + '#issuecomment-77');
    assert.equal(
      (
        await call(
          'publish',
          {
            draft: {
              event: 'COMMENT',
              body: 'That resolves the fallback question; CI still fails.',
              comments: [],
            },
          },
          'issue-thread',
        )
      ).status,
      'published',
    );
    assert.equal(writes, 2);
  });

  it('should retain active review custody on closure and use the shared retirement protection', async () => {
    await start();
    await f.writeCleanup(0);
    f.fixture.item.state = 'closed';
    const current = await selectCodexTaskContext(f.pluginData, deps);
    const store = current.journal;
    await store.exclusive(async (state, save) => {
      delete state.records[0]!.lifecycleCheckedAt;
      await save();
    });
    await call('next', { projects: f.projects });
    const record = (await store.read()).records[0]!;
    assert.equal(record.retirement?.reason, 'issue-closed');
    assert.equal(record.retirement?.code, 'retirement-native-work-unresolved');
    assert.equal(record.reviewAdmission?.issue.nodeId, f.fixture.item.nodeId);
    assert.equal(record.retirement?.archiveAttempt, undefined);
  });

  it('should reject caller and binding overrides before native or provider work', async () => {
    for (const input of [{ id: 'other' }, { agentId: 'other' }, { workspace: '/other' }])
      await assert.rejects(call('scan', input), /review-request-invalid/);
    await assert.rejects(
      call('publish', { draft: { event: 'COMMENT', body: 'Unowned.', comments: [] } }, 'operator'),
      /manual callers must not require a heartbeat/,
    );
    assert.equal(writes, 0);
  });
});
