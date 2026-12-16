import assert from 'node:assert/strict';
import { stringify } from 'smol-toml';
import { readCodexAutomationSnapshot } from '../agent/automations/codex-automation-snapshot.ts';
import { codexAutomationDefinition } from '../agent/automations/codex-automation-plan.ts';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import reconcileCodexRetirementEffects from '../agent/tasks/retirement/codex-retirement-effects.ts';
import acceptCodexIntakeOccurrence from '../agent/codex-intake-occurrence.ts';
import { automationHash } from '../agent/automation-hash.ts';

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
  let loseSubmission: boolean;
  let authorized: boolean;
  let requestAt: number;
  let requestId: string;
  let assignedIssue: typeof f.fixture.item;
  let linkedIssueNumber: number | undefined;
  const target = 'https://github.com/owner/repo/pull/3';
  beforeEach(async () => {
    assignedIssue = structuredClone(f.fixture.item);
    linkedIssueNumber = undefined;
    const pr = fixturePullRequest(f.fixture);
    f.fixture.item.title = 'Cloud Canon skill exclusions';
    pr.draft = false;
    ci = { head: pr.headSha, state: 'running', passing: false };
    reviews = [];
    writes = 0;
    loseSubmission = false;
    authorized = true;
    requestId = 'E_review';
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
            nodeId: requestId,
            databaseId: 33,
            event: authorized ? 'review_requested' : 'review_request_removed',
            createdAt: new Date(requestAt).toISOString(),
            requester: account,
            reviewer: account,
          }),
          current: async () =>
            authorized
              ? {
                  nodeId: requestId,
                  databaseId: 33,
                  event: 'review_requested',
                  createdAt: new Date(requestAt).toISOString(),
                  requester: account,
                  reviewer: account,
                }
              : undefined,
        },
        getReviewCI: async () => ci,
        getReviewRoutingContext: async () =>
          linkedIssueNumber === undefined
            ? { source: target, linkedIssueStatus: 'missing' }
            : { source: target, linkedIssueStatus: 'unique', linkedIssueNumber },
        reviews: {
          listReviews: async () => ({ values: reviews, nextPage: 1 }),
          getReviewComments: async () => [],
          submit: async (_owner, _name, _number, head, draft) => {
            writes++;
            if (loseSubmission) throw new Error('submission connection lost');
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

  it('should discover and prepare a review with the previous heartbeat card instructions', async () => {
    delete deps.activation;
    const snapshot = await readCodexAutomationSnapshot(f.pluginData, { codexHome: f.codexHome });
    const job = snapshot.jobs.find(({ id }) => id === 'github-review-request')!;
    assert.ok(job.payload.kind === 'prompt');
    const current = codexAutomationDefinition(
      { ...job, payload: job.payload },
      snapshot.scope,
      snapshot.loaded.manifest.agent.id,
    );
    const prompt = current.prompt.replace(
      /Return one quoted intake card.*?after activity\./u,
      'Use the returned intake cards in the final heartbeat. Keep scan obstacles and verified starts or resumes from this run; omit an empty card after other outcomes.',
    );
    assert.notEqual(prompt, current.prompt);
    const nativeId = 'native-intake';
    const definition = {
      ...current,
      prompt,
      kind: 'heartbeat' as const,
      destination: 'thread' as const,
      targetThreadId: 'review-coordinator',
      notificationPolicy: null,
    };
    await snapshot.writeLedger({
      ...snapshot.ledger,
      records: [
        {
          id: job.id,
          nativeId,
          definition,
          removed: false,
          reviewBaseline: { login: account.login.toLowerCase(), at: 0, source: 'activation' },
        },
      ],
    });
    const dir = join(f.codexHome, 'automations', nativeId);
    await mkdir(dir, { recursive: true });
    const file = join(dir, 'automation.toml');
    const native = {
      version: 1,
      id: nativeId,
      kind: definition.kind,
      name: current.name,
      prompt,
      rrule: current.rrule,
      status: current.status,
      target_thread_id: definition.targetThreadId,
      created_at: 1,
      updated_at: 1,
    };
    await writeFile(file, stringify(native));
    ci.state = 'settled';
    const scan = await call('scan');
    assert.equal('admitted' in scan && scan.admitted, 1);
    assert.equal((await call('next')).status, 'routing-required');
    assert.equal(
      (
        await call('prepare', {
          target,
          assessment: { complexity: 'low', reason: 'Review a single change.' },
        })
      ).status,
      'prepared',
    );
    await writeFile(file, stringify({ ...native, prompt: current.prompt }));
    await assert.rejects(call('scan'), /review-request-automation-drift/);
  });

  it('allows assignment to settle a retirement receipt during Codex provider readback', async () => {
    const { journal } = await selectCodexTaskContext(f.pluginData, f.deps);
    const receipt = {
      id: 'c'.repeat(64),
      kind: 'comment' as const,
      accountId: 'account',
      publication: '{}',
    };
    await journal.exclusive(async (state, save) => {
      state.retirementEffects = [receipt];
      await save();
    });
    let settled = false;
    await reconcileCodexRetirementEffects(f.pluginData, {
      ...f.deps,
      feedbackConnect: async () => {
        await journal.exclusive(
          async (state, save) => {
            delete state.retirementEffects;
            await save();
            settled = true;
          },
          false,
          'assignment-next',
        );
        throw new Error('readback interrupted');
      },
    });
    assert.ok(settled, 'assignment was blocked by provider readback');
    assert.equal((await journal.read()).retirementEffects, undefined);
  });

  it('allows assignment registration while the review coordinator checks a retired review', async () => {
    const { journal } = await selectCodexTaskContext(f.pluginData, deps);
    const receipt = {
      id: 'c'.repeat(64),
      kind: 'review' as const,
      accountId: account.nodeId,
      publication: JSON.stringify({
        item: {
          lifecycleId: 'pull-request-review',
          repositoryOwner: 'owner',
          repositoryName: 'repo',
          repositoryNodeId: 'R_repo',
          number: 3,
        },
        head: ci.head,
        publicationId: 'retired-review',
        draft: { event: 'COMMENT', body: 'Needs a follow-up.', comments: [] },
      }),
    };
    await journal.exclusive(async (state, save) => {
      state.retirementEffects = [receipt];
      await save();
    });
    const client = await deps.connect!(f.workspace, new AbortController().signal);
    const list = client.reviews.listReviews;
    let registered = false;
    client.reviews.listReviews = async (...args) => {
      await journal.exclusive(
        async (state, save) => {
          await acceptCodexIntakeOccurrence(
            state,
            {
              id: 'other-assignment',
              automationId: 'issue-assignments',
              currentTimeIso: new Date(f.now).toISOString(),
            },
            async () => {},
            save,
          );
          registered = true;
        },
        false,
        'occurrence-registration',
      );
      return list(...args);
    };
    deps.connect = async () => client;
    await call('next');
    assert.ok(registered, 'review receipt lookup blocked assignment registration');
    const state = await journal.read();
    assert.equal(state.run?.id, 'other-assignment');
    assert.equal(state.retirementEffects?.[0]?.code, 'retirement-effect-unconfirmed');
    await reconcileCodexRetirementEffects(f.pluginData, f.deps);
    assert.deepEqual((await journal.read()).retirementEffects, state.retirementEffects);

    client.reviews.listReviews = async (...args) => {
      await journal.reset('after-review');
      return list(...args);
    };
    const result = await call('next');
    assert.equal(result.status, 'unchanged');
    assert.ok('retirementReceiptWarning' in result);
    assert.equal((await journal.read()).retirementEffects, undefined);
    assert.equal(writes, 0);
  });

  for (const first of ['assignment', 'review']) {
    it(`should finish both scans when ${first} registers first`, async () => {
      const { journal } = await selectCodexTaskContext(f.pluginData, deps);
      const assignment = await f.deps.native!.occurrence('intake-thread');
      const review = { ...assignment, id: 'review-turn', automationId: 'native-review' };
      deps.native = { ...f.deps.native!, occurrence: async () => review };
      const checked = { at: f.now, digest: 'a'.repeat(64) };
      const scanReview = async () => {
        const result = await call('scan');
        assert.equal(result.status, 'observed');
        assert.equal('admitted' in result && result.admitted, 1);
      };
      const registerAssignment = () =>
        journal.observeIntake(async (state, save) => {
          await acceptCodexIntakeOccurrence(
            state,
            assignment,
            async () => {
              if (first === 'review') await scanReview();
            },
            save,
          );
          state.checked = checked;
          await save();
        });
      const activation = deps.activation!;
      deps.activation = async (pluginData, dependencies, accepted) => {
        if (first === 'assignment' && !accepted) await registerAssignment();
        return {
          ...(await activation(pluginData, dependencies, accepted)),
          nativeId: review.automationId,
        };
      };
      if (first === 'assignment') await scanReview();
      else await registerAssignment();

      const connect = f.deps.connect!;
      f.deps.connect = async (...args) => ({
        ...(await connect(...args)),
        getItem: async () => assignedIssue,
      });
      assert.equal((await f.next()).status, 'routing-required');
      const idle = await call('next');
      assert.equal(idle.status, 'unchanged');
      assert.ok('quietResponse' in idle && String(idle.quietResponse).includes('native-review'));
      const state = await journal.read();
      assert.deepEqual(state.run, { ...assignment, actions: 1 });
      assert.deepEqual(state.reviewRun, { ...review, actions: 0 });
      assert.deepEqual(state.checked, checked);
      assert.equal(state.records.filter((record) => record.reviewAdmission).length, 1);
      assert.equal(state.records.filter((record) => record.intakeId).length, 1);
    });
  }

  it('should stop a stale assignment registration without disturbing the review', async () => {
    const { journal } = await selectCodexTaskContext(f.pluginData, deps);
    await call('scan');
    const { reviewRun } = await journal.read();
    const assignment = await f.deps.native!.occurrence('intake-thread');
    const newer = { ...assignment, id: 'newer' };
    await journal.observeIntake(async (state, save) => {
      await journal.observeIntake((winner, commit) =>
        acceptCodexIntakeOccurrence(winner, newer, async () => {}, commit),
      );
      await assert.rejects(
        acceptCodexIntakeOccurrence(state, assignment, async () => {}, save),
        {
          code: 'private-state-snapshot-conflict',
          conflictReason: 'intake-observation-changed',
        },
      );
    });
    const state = await journal.read();
    assert.equal(state.run?.id, newer.id);
    assert.deepEqual(state.reviewRun, reviewRun);
  });

  it('should stop a stale scan when a competing review turn registers first', async () => {
    const { journal } = await selectCodexTaskContext(f.pluginData, deps);
    const activation = deps.activation!;
    deps.activation = async (...args) => {
      deps.activation = activation;
      const occurrence = await f.deps.native!.occurrence('review-coordinator');
      deps.native = { ...f.deps.native!, occurrence: async () => ({ ...occurrence, id: 'newer' }) };
      assert.equal((await call('scan')).status, 'observed');
      return activation(...args);
    };
    await assert.rejects(call('scan'), {
      code: 'private-state-snapshot-conflict',
      conflictReason: 'intake-observation-changed',
    });
    const state = await journal.read();
    assert.equal(state.reviewRun?.id, 'newer');
    assert.equal(state.records.length, 1);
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
        async (state, save) => {
          await acceptCodexIntakeOccurrence(state, assignment, async () => {}, save);
          resume.resolve();
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              scan,
              new Promise<never>((_, reject) => {
                timer = setTimeout(
                  () => reject(new Error('review admission waited for assignment lock')),
                  2000,
                );
              }),
            ]);
          } finally {
            clearTimeout(timer);
          }
        },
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

  it('limits preparation to an explicitly selected review', async () => {
    ci.state = 'settled';
    await call('scan');
    await assert.rejects(call('prepare', { target }), {
      code: 'review-preparation-context-missing',
    });
    assert.equal((await call('next')).status, 'routing-required');
    await assert.rejects(call('prepare', { target: target + '9' }), /review-target-unavailable/);
    await assert.rejects(call('prepare'), { code: 'review-prepare-target-required' });
    assert.equal(
      (
        await call('prepare', {
          target,
          assessment: { complexity: 'low', reason: 'Review a single change.' },
        })
      ).status,
      'prepared',
    );
  });

  it('distinguishes a changed head from changed settings before creating a review', async () => {
    ci.state = 'settled';
    await call('scan');
    assert.equal((await call('next')).status, 'routing-required');
    const { journal } = await selectCodexTaskContext(f.pluginData, deps);
    await journal.exclusive(async (state, save) => {
      state.records[0]!.reviewAdmission!.head = 'a'.repeat(40);
      await save();
    });
    await assert.rejects(call('prepare', { target }), { code: 'review-preparation-head-changed' });
    await journal.exclusive(async (state, save) => {
      state.records[0]!.reviewAdmission!.head = ci.head;
      state.records[0]!.manifestDigest = 'different';
      await save();
    });
    await assert.rejects(call('prepare', { target }), {
      code: 'review-preparation-settings-changed',
    });
    assert.equal((await journal.read()).records[0]!.request, undefined);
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

  for (const matching of [true, false]) {
    it(`should prepare ${matching ? 'only the matching local project' : 'a projectless review when no project matches'}`, async () => {
      linkedIssueNumber = 82;
      const unrelated = join(f.workspace, 'unrelated');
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
        ...(matching ? [saved] : []),
      ];
      const git = deps.git!;
      deps.git = async (cwd, argv, signal) => {
        assert.notEqual(argv[0], 'fetch');
        assert.notEqual(cwd, unrelated);
        return git(cwd, argv, signal);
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
        matching
          ? { type: 'project', projectId: saved.projectId, environment: { type: 'local' } }
          : { type: 'projectless' },
      );
      assert.equal(record.request?.title, '#3: REVIEW #82');
      assert.equal(record.project, undefined);
      assert.equal(record.worktree, undefined);
      f.created();
      assert.equal((await call('reconcile', { target })).status, 'reconciled');
    });
  }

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
    const state = await journal.read();
    assert.equal(state.reviewRun?.actions, 1);
    assert.equal(state.run, undefined);
    const request = state.records[0]!.request!;
    assert.equal(request.title, '#3: REVIEW CLOUD CANON SKILL EXCLUSIONS');
    assert.ok(request.prompt.includes('[@receiver](https://github.com/receiver)'));
    assert.ok(request.prompt.includes('owner/repo#3 · Cloud Canon skill exclusions'));
    assert.equal((await call('reconcile', { target })).status, 'creation-uncertain');
    f.created();
    const context = await call('context', {}, 'issue-thread');
    assert.equal(context.status, 'verified'); // child begins before coordinator bookkeeping
    assert.equal(Reflect.get(context, 'evidence').source, target);
    const instructions = Reflect.get(context, 'instructions');
    assert.match(
      instructions,
      /list_attachments.*create_attachment.*pull_request.*list_attachments/u,
    );
    assert.match(instructions, /attach_artifact.*list_artifacts/u);
    assert.deepEqual(Reflect.get(context, 'reviewer'), {
      login: account.login,
      nodeId: account.nodeId,
    });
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
    assert.match(reviews[0]!.body, /^@operator Fix the demonstrated failed assertion\.(?:\n|$)/u);
    assert.ok(
      result.presentation.includes(
        '[@operator](https://github.com/operator) Fix the demonstrated failed assertion.',
      ),
    );
    assert.ok(result.presentation.includes(target + '#pullrequestreview-81'));
    assert.ok('presentation' in recovered && recovered.presentation === result.presentation);
    assert.equal(writes, 1);
    const { records } = await journal.read();
    assert.equal(records.length, 1);
    assert.equal(records[0]?.threadId, 'issue-thread');
    assert.equal(records[0]?.reviewPublication?.receipt?.databaseId, 81);
  });

  it('lets unrelated dispatch finish during review context but refuses a replaced owner', async () => {
    await start();
    const { journal } = await selectCodexTaskContext(f.pluginData, deps);
    const native = deps.native!;
    const find = native.find;
    let replace = false;
    native.find = async (...args) => {
      const observed = await find(...args);
      await journal.exclusive(async (state, save) => {
        if (replace) state.records[0]!.threadId = 'replacement-thread';
        else state.checked = { at: 1, digest: 'a'.repeat(64) };
        await save();
      }, false);
      return observed;
    };
    assert.equal((await call('context', {}, 'issue-thread')).status, 'verified');
    replace = true;
    await assert.rejects(call('context', {}, 'issue-thread'), /review-owner-changed/);
    assert.equal(writes, 0);
  });

  it('should approve the reviewed revision after CI reruns successfully', async () => {
    await start();
    const thread = 'issue-thread';
    assert.equal((await call('context', {}, thread)).status, 'verified');
    requestId = 'E_changed_checks';
    ci = { ...ci, state: 'settled', passing: true, changeFingerprint: 'successful-rerun' };
    const draft = { event: 'APPROVE', body: 'Reviewed the unchanged revision.', comments: [] };
    assert.equal((await call('publish', { draft }, thread)).status, 'published');
    assert.equal(writes, 1);
    assert.equal(reviews[0]?.commitId, ci.head);
    Object.assign(f.native!, { status: 'idle', turnEnded: true });
    assert.equal((await call('next', { projects: f.projects })).status, 'evidence-prepared');
  });

  it('should distinguish a retained validation failure from an unconfirmed provider write', async () => {
    await start();
    const thread = 'issue-thread';
    assert.equal((await call('context', {}, thread)).status, 'verified');
    const draft = { event: 'COMMENT', body: '   ', comments: [] };
    await assert.rejects(call('publish', { draft }, thread), /draft\.body.*nonblank text/u);
    const { journal } = await selectCodexTaskContext(f.pluginData, deps);
    assert.equal((await journal.read()).records[0]?.reviewPublication?.attempted, false);
    assert.equal((await call('reconcile', {}, thread)).status, 'publication-not-attempted');
    assert.equal(writes, 0);

    draft.body = 'Corrected review.';
    loseSubmission = true;
    await assert.rejects(call('publish', { draft }, thread), /submission connection lost/u);
    assert.equal((await journal.read()).records[0]?.reviewPublication?.attempted, true);
    assert.equal((await call('reconcile', {}, thread)).status, 'publication-uncertain');
    assert.equal((await call('publish', { draft }, thread)).status, 'publication-uncertain');
    await assert.rejects(
      call('publish', { draft: { ...draft, body: 'Different review.' } }, thread),
      /review-publication-candidate-changed/u,
    );
    assert.equal(writes, 1);
  });

  it('holds draft requests until ready without requiring another request', async () => {
    const pr = fixturePullRequest(f.fixture);
    pr.draft = true;
    ci.state = 'settled';
    await call('scan');
    assert.equal((await call('next', { projects: f.projects })).status, 'unchanged');
    const { journal } = await selectCodexTaskContext(f.pluginData, deps);
    const { records } = await journal.read();
    assert.equal(records.length, 1);
    assert.equal(records[0]!.request, undefined);

    pr.draft = false;
    assert.equal((await call('next', { projects: f.projects })).status, 'routing-required');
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

  it('should finish an idle review refresh and an overlapping assignment pass', async () => {
    await start();
    Object.assign(f.native!, { status: 'idle', turnEnded: true });
    deps.activation = async () => ({
      threadId: 'review-coordinator',
      nativeId: 'native-review',
      baseline: async () => 0,
    });
    deps.native = {
      ...f.deps.native!,
      occurrence: async () => ({
        id: 'review-refresh',
        automationId: 'native-review',
        currentTimeIso: new Date(f.now).toISOString(),
      }),
    };
    const { journal } = await selectCodexTaskContext(f.pluginData, deps);
    await journal.exclusive(async (state, save) => {
      delete state.records[0]!.lifecycleCheckedAt;
      await save();
    });
    const provider = await deps.connect!(f.workspace, new AbortController().signal);
    const getRepository = provider.getRepository.bind(provider);
    const reading = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    provider.getRepository = async (...args) => {
      reading.resolve();
      await resume.promise;
      return getRepository(...args);
    };
    deps.connect = async () => provider;
    const assignmentConnect = f.deps.connect!;
    f.deps.connect = async (...args) => ({
      ...(await assignmentConnect(...args)),
      getItem: async () => assignedIssue,
    });
    const review = call('next');
    let assignment: ReturnType<typeof f.next> | undefined;
    try {
      await Promise.race([
        reading.promise,
        review.then(() => assert.fail('idle review did not refresh its retained request')),
      ]);
      const activation = f.deps.activation!;
      const assigning = Promise.withResolvers<void>();
      f.deps.activation = async (...args) => {
        assigning.resolve();
        return { ...(await activation(...args)), nativeId: 'native-intake' };
      };
      assignment = f.next();
      await assigning.promise;
      await Promise.race([
        assignment.then((result) => assert.notEqual(result.status, 'busy')),
        delay(80),
      ]);
    } finally {
      resume.resolve();
      await Promise.allSettled([review, assignment]);
    }
    const idle = await review;
    assert.equal(
      idle.status,
      'unchanged',
      JSON.stringify('obstacles' in idle ? idle.obstacles : idle.status),
    );
    assert.ok('presentation' in idle);
    assert.match(String(idle.presentation), /REVIEW REQUESTS CHECKED/);
    assert.match(String(idle.presentation), /Active:\*\* 1 review chat/);
    assert.match(String(idle.presentation), /Slots:\*\* \d+\/\d+ occupied/);
    const result = await assignment;
    assert.equal(result?.status, 'routing-required', String(result?.code));
    const state = await journal.read();
    assert.equal(state.records.filter((record) => record.reviewAdmission).length, 1);
    assert.equal(state.records.filter((record) => record.intakeId).length, 1);
    assert.equal(writes, 0);

    ci.changeFingerprint = 'new-settled-checks';
    assert.equal((await call('next')).status, 'evidence-prepared');
    deps.continuationNative = async () => ({
      status: 'verified',
      turnId: 'resumed-review-turn',
      ended: true,
    });
    assert.equal((await call('reconcile', { target })).status, 'reconciled');
    assert.equal((await call('next')).status, 'unchanged');
    const reviewers = (await journal.read()).records.filter((record) => record.reviewAdmission);
    assert.deepEqual(
      reviewers.map((record) => record.threadId),
      [f.native!.id],
    );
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

  it('should deliver changed settled ci to the same idle reviewer once before its first publication', async () => {
    await start();
    Object.assign(f.native!, { status: 'idle', turnEnded: true });
    ci.state = 'running';
    assert.equal((await call('next', { projects: f.projects })).status, 'unchanged');
    assert.equal((await call('next', { projects: f.projects })).status, 'unchanged');
    ci.state = 'settled';
    const result = await call('next', { projects: f.projects });
    assert.equal(result.status, 'evidence-prepared');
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
      call(
        'publish',
        {
          draft: {
            event,
            body,
            comments: [],
            ...(event === 'APPROVE'
              ? {
                  resolutions: [
                    {
                      source: reviews[0]!.url,
                      disposition: 'addressed',
                      evidence: 'The same-head retry passed the failing assertion.',
                    },
                  ],
                }
              : {}),
          },
        },
        'issue-thread',
      );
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
    requestId = 'E_during_review';
    await assert.rejects(
      call(
        'publish',
        { draft: { event: 'APPROVE', body: 'Green CI.', comments: [] } },
        'issue-thread',
      ),
      /review-draft-invalid|resolutions/u,
    );
    assert.equal(writes, 1);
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
    requestId = 'E_after_review';
    assert.equal((await call('reconcile', {}, 'issue-thread')).status, 'reconciled');
    assert.equal((await call('next', { projects: f.projects })).status, 'evidence-prepared');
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

  it('keeps ordinary mentions from waking a formal reviewer', async () => {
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
    assert.equal(result.status, 'unchanged');
    assert.equal(writes, 1);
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
