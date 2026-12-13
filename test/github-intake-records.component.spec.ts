import { bindIntakeStore } from '../agent/storage/backend.ts';
import { bindSqliteStorage } from '../agent/storage/agent-database.ts';
import sqliteAgentFixture from './sqlite-agent-fixture.ts';
import { GitHubWorkEventClientError } from '../channels/github/provider/work-event-api-client.ts';
import { providerDiagnostic } from '../utils/provider-diagnostic.ts';
import DiscoveryBudget from '../agent/discovery-budget.ts';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { omit } from 'lodash-es';

import {
  IntakeError,
  intakeLocation,
  type IntakeObservation,
} from '../channels/github/intake/record-store.ts';
import scanAssignments from '../channels/github/intake/scan-assignments.ts';
import { inspectAdmittedIssue } from '../agent/tasks/dispatch/dispatch-assignment.ts';
import { automationHash } from '../agent/automation-hash.ts';
import pendingDispatchAssignments from '../agent/tasks/dispatch/dispatch-pending.ts';
import { baseline, intakeFixture } from './github-intake-fixture.ts';

describe('channels/github/intake/records', () => {
  let storage: Awaited<ReturnType<typeof sqliteAgentFixture>>;
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'intake-records-'));
    storage = await sqliteAgentFixture(root, 'receiver');
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });
  function setup(runtime: 'codex' | 'openclaw' = 'codex') {
    const fixture = intakeFixture();
    const location = intakeLocation({
      runtime,
      root,
      namespace: '/profile',
      workspaceDir: '/workspace',
      agentId: 'receiver',
    });
    const store = bindIntakeStore(location, storage.agent);
    return {
      ...fixture,
      store,
      input: {
        store,
        policy: fixture.policy,
        policyDigest: 'approved-policy',
        workspaceDir: '/workspace',
        agentId: 'receiver',
        now: baseline,
        connect: async () => fixture.client,
        assertCurrent: async () => {},
      },
    };
  }
  for (const runtime of ['codex', 'openclaw'] as const) {
    it(`should preserve competing ${runtime} consumption while a sqlite scan waits on github`, async () => {
      const f = setup(runtime);
      const { agent, sqliteInstallation } = await sqliteAgentFixture(root, 'receiver');
      const open = () =>
        bindIntakeStore(f.store.location, bindSqliteStorage(sqliteInstallation, 'receiver').agent);
      const store = bindIntakeStore(f.store.location, agent);
      const input = { ...f.input, store };
      await scanAssignments({ ...input, activate: true });
      await scanAssignments({ ...input, now: baseline + 120000 });
      const admitted = (await store.read())!.records[0]!;
      const scan = await scanAssignments({
        ...input,
        now: baseline + 180000,
        connect: async () => {
          const winners = await Promise.all([
            store.consume(admitted, 'a'.repeat(64)),
            open().consume(admitted, 'b'.repeat(64)),
          ]);
          assert.equal(winners[0], winners[1]);
          assert.match(winners[0]!, /^[ab]{64}$/);
          return f.client;
        },
      });
      assert.equal(scan.status, 'ready');
      const retained = (await open().read())!;
      assert.equal(retained.records.length, 1);
      assert.equal(retained.checkpoint, baseline + 180000);
      assert.match(
        retained.observedAssignments!.find((r) => r.id === admitted.id)!.consumedBy!,
        /^[ab]{64}$/,
      );
    });

    it(`should reject a ${runtime} admission consumed during its final github revalidation`, async () => {
      const f = setup(runtime);
      const { agent, sqliteInstallation } = await sqliteAgentFixture(root, 'receiver');
      const peer = bindIntakeStore(
        f.store.location,
        bindSqliteStorage(sqliteInstallation, 'receiver').agent,
      );
      const store = bindIntakeStore(f.store.location, agent);
      const input = { ...f.input, store };
      await scanAssignments({
        ...input,
        activate: true,
        policy: {
          ...input.policy,
          issueAssignment: { ...input.policy.issueAssignment!, allowed: [] },
        },
      });
      const before = (await peer.read())!;
      assert.equal(before.records.length, 0);
      const observed = before.observedAssignments![0]!;
      const owner = 'b'.repeat(64);
      await assert.rejects(
        scanAssignments({
          ...input,
          now: baseline + 180000,
          readIssuePickup: async () => {
            assert.equal(await peer.consume(observed, owner), owner);
            return undefined;
          },
        }),
        /private-state-snapshot-conflict/,
      );
      const saved = (await store.read())!;
      assert.deepEqual(saved.records, []);
      assert.equal(saved.observedAssignments![0]!.consumedBy, owner);
    });

    it(`should reject a ${runtime} scan that outlives a sqlite reset to the same baseline`, async () => {
      const f = setup(runtime);
      const { agent, sqliteInstallation } = await sqliteAgentFixture(root, 'receiver');
      const open = () =>
        bindIntakeStore(f.store.location, bindSqliteStorage(sqliteInstallation, 'receiver').agent);
      const input = { ...f.input, store: bindIntakeStore(f.store.location, agent) };
      await scanAssignments({ ...input, activate: true });
      await assert.rejects(
        scanAssignments({
          ...input,
          now: baseline + 120000,
          connect: async () => {
            await open().reset(baseline);
            return f.client;
          },
        }),
        /notification-reset-stale-operation/,
      );
      const reopened = (await open().read())!;
      assert.deepEqual(reopened.records, []);
      assert.equal(reopened.checkpoint, undefined);
      assert.equal(reopened.baselineAt, baseline);
    });

    it(`should preserve unused ${runtime} assignment fields without weakening source identity checks`, async () => {
      const { input, store, events } = setup(runtime);
      const assigned = events.splice(0);
      await scanAssignments({ ...input, activate: true });
      events.push(...assigned);
      await scanAssignments({ ...input, now: baseline + 120000 });
      const raw = JSON.parse(JSON.stringify(await storage.agent.readIntake(store.location.scope)));
      raw.unusedNote = 'old';
      raw.records[0].routingNote = 'unused';
      raw.records[0].receiving.displayHint = 'unused';
      await storage.agent.changeIntake(store.location.scope, false, () => ({
        state: raw,
        result: undefined,
      }));
      assert.deepEqual(await store.read(), raw);
      await store.exclusive(async (state, save) => {
        await save(state!);
      });
      assert.deepEqual(
        JSON.parse(JSON.stringify(await storage.agent.readIntake(store.location.scope))),
        raw,
      );
      raw.records[0].initiation = { kind: 'operator' };
      await storage.agent.changeIntake(store.location.scope, false, () => ({
        state: raw,
        result: undefined,
      }));
      await assert.rejects(store.read(), /intake-state-invalid/);
      delete raw.records[0].initiation;
      raw.records[0].receiving.nodeId = 'another-account';
      await storage.agent.changeIntake(store.location.scope, false, () => ({
        state: raw,
        result: undefined,
      }));
      await assert.rejects(store.read(), /intake-state-invalid/);
    });

    it(`should retain consumed ${runtime} assignments after task disposal and admit reassignment`, async () => {
      const { input, store, events } = setup(runtime);
      const assigned = events.splice(0);
      await scanAssignments({ ...input, activate: true });
      events.push(...assigned);
      await scanAssignments({ ...input, now: baseline + 120000 });
      const admitted = (await store.read())!.records[0]!;
      const taskId = 'a'.repeat(64);
      assert.equal(await store.consume(admitted, taskId), taskId);
      assert.equal(await store.consume(admitted, 'b'.repeat(64)), taskId);
      await store.consume(admitted, taskId, baseline + 180000);
      await store.consume(admitted, taskId, baseline + 60000);
      events.push({
        ...events[0]!,
        nodeId: 'E_before_retirement',
        databaseId: 31,
        createdAt: new Date(baseline + 120000).toISOString(),
      });
      const restarted = bindIntakeStore(
        store.location,
        bindSqliteStorage(storage.sqliteInstallation, 'receiver').agent,
      );
      await scanAssignments({ ...input, store: restarted, now: baseline + 180000 });
      assert.deepEqual(pendingDispatchAssignments({ records: [] }, (await restarted.read())!), []);
      events.push({
        ...events[0]!,
        nodeId: 'E_reassigned',
        databaseId: 32,
        createdAt: '2026-10-07T10:04:00Z',
      });
      await scanAssignments({ ...input, store: restarted, now: baseline + 300000 });
      const pending = pendingDispatchAssignments({ records: [] }, (await restarted.read())!);
      assert.equal(pending.length, 1);
      assert.equal(pending[0]!.intake.assignment.nodeId, 'E_reassigned');
    });

    it(`should consume manual ${runtime} observations without activating intake`, async () => {
      const { input, store, client, repository, item, events } = setup(runtime);
      const observation: IntakeObservation = {
        version: 1,
        scope: store.location.scope,
        id: automationHash([
          store.location.scope,
          repository.nodeId,
          item.nodeId,
          events[0]!.nodeId,
        ]),
        receiving: { login: client.identity.login, nodeId: client.identity.nodeId },
        workspaceDir: '/workspace',
        agentId: 'receiver',
        host: 'github.com',
        repository: {
          nodeId: repository.nodeId,
          databaseId: repository.databaseId,
          owner: { login: repository.owner.login, nodeId: repository.owner.nodeId },
          name: repository.name,
        },
        issue: { nodeId: item.nodeId, databaseId: item.databaseId, number: item.number },
        assignment: { ...events[0]!, event: 'assigned' },
        observedAt: baseline,
      };
      await store.consume(observation, 'a'.repeat(64));
      await assert.rejects(scanAssignments(input), /intake-activation-required/);
      await scanAssignments({ ...input, activate: true, now: baseline + 120000 });
      const state = (await store.read())!;
      assert.equal(state.manualOnly, undefined);
      assert.equal(state.baselineAt, baseline + 120000);
      assert.equal(state.records.length, 0);
      assert.equal(state.observedAssignments![0]!.consumedBy, 'a'.repeat(64));
      await assert.rejects(
        store.consume({ ...observation, scope: 'foreign' }, 'b'.repeat(64)),
        /intake-state-invalid/,
      );
    });

    it(`should revalidate ${runtime} identity after routing changes without re-admission`, async () => {
      const { input, client, store, policy, events, repository } = setup(runtime);
      const assigned = events.splice(0);
      await scanAssignments({ ...input, activate: true });
      events.push(...assigned);
      await scanAssignments({ ...input, now: baseline + 120000 });
      const state = (await store.read())!;
      const record = state.records[0]!;
      record.evidence.ownerPinned = true;
      record.evidence.repositoryScope = {
        source: 'routing',
        decision: 'local',
        reason: 'match',
        index: 0,
      };
      await storage.agent.changeIntake(store.location.scope, false, () => ({
        state,
        result: undefined,
      }));
      policy.routing = [];
      await scanAssignments({ ...input, policyDigest: 'route-only', now: baseline + 180000 });
      const retained = (await bindIntakeStore(
        store.location,
        bindSqliteStorage(storage.sqliteInstallation, 'receiver').agent,
      ).read())!;
      assert.deepEqual(retained.records, state.records);
      assert.equal(retained.baselineAt, state.baselineAt);
      assert.equal(retained.policyDigest, 'route-only');
      await inspectAdmittedIssue(retained.records[0]!, client);
      const originalId = repository.nodeId;
      repository.nodeId = 'R_replacement';
      await assert.rejects(
        inspectAdmittedIssue(retained.records[0]!, client),
        /dispatch-repository-identity-changed/,
      );
      repository.nodeId = originalId;
      delete record.evidence.repositoryScope;
      await storage.agent.changeIntake(store.location.scope, false, () => ({
        state,
        result: undefined,
      }));
      assert.deepEqual((await store.read())!.records, state.records);
    });

    it(`should exclude one repository without blocking another ${runtime} candidate`, async () => {
      const { input, client, store, policy, repository, events } = setup(runtime);
      policy.routing = ['!owner/excluded', 'owner/*'];
      const assignments = events.splice(0);
      await scanAssignments({ ...input, activate: true });
      events.push(...assignments);
      const discover = client.discoverAssigned;
      client.discoverAssigned = async (...args) => {
        const found = await discover(...args);
        return {
          ...found,
          totalCount: 2,
          candidates: [
            { ...found.candidates[0]!, repositoryPath: '/repos/owner/excluded' },
            ...found.candidates,
          ],
        };
      };
      client.getRepository = async (_owner, name) => ({ ...repository, name });
      const result = await scanAssignments({ ...input, now: baseline + 120000 });
      assert.equal(result.admitted, 1);
      assert.deepEqual(
        result.repositoryScope?.map(({ reason, count }) => [reason, count]),
        [
          ['excluded', 1],
          ['match', 1],
        ],
      );
      assert.equal((await store.read())!.records[0]!.repository.name, 'repo');
    });

    it(`should apply ordered ${runtime} routing to fresh canonical names and preserve admitted work`, async () => {
      const { input, store, policy, repository } = setup(runtime);
      policy.routing = ['!owner/repo', 'owner/*'];
      await scanAssignments({ ...input, activate: true });
      const excluded = await scanAssignments({ ...input, now: baseline + 120000 });
      assert.equal(excluded.admitted, 0);
      assert.deepEqual(excluded.repositoryScope, [
        {
          source: 'routing',
          decision: 'deny',
          reason: 'excluded',
          index: 0,
          pattern: '!owner/repo',
          count: 1,
        },
      ]);
      policy.routing = [{ 'owner/renamed': runtime === 'codex' ? 'swarm' : 'local' }];
      const miss = await scanAssignments({ ...input, now: baseline + 180000 });
      assert.equal(miss.repositoryScope![0]!.reason, 'no-match');
      // the search path still uses the old name; the provider redirects to the current name.
      repository.name = 'renamed';
      const included = await scanAssignments({ ...input, now: baseline + 240000 });
      assert.equal(included.admitted, 1);
      const saved = (await store.read())!;
      assert.equal(saved.records[0]!.repository.name, 'renamed');
      assert.equal(saved.records[0]!.evidence.ownerPinned, false);
      assert.equal(saved.records[0]!.evidence.repositoryScope!.pattern, 'owner/renamed');
      assert.equal(
        saved.records[0]!.evidence.repositoryScope!.decision,
        runtime === 'codex' ? 'swarm' : 'local',
      );
      policy.routing = [];
      await scanAssignments({ ...input, now: baseline + 300000 });
      assert.deepEqual((await store.read())!.records, saved.records);
      assert.equal((await store.read())!.baselineAt, saved.baselineAt);
      policy.routing = ['owner/*'];
      const resumed = await scanAssignments({
        ...input,
        store: bindIntakeStore(
          store.location,
          bindSqliteStorage(storage.sqliteInstallation, 'receiver').agent,
        ),
        now: baseline + 360000,
      });
      assert.equal(resumed.admitted, 0);
      assert.deepEqual((await store.read())!.records, saved.records);
    });

    it(`should remove only duplicate admitted observations under ${runtime} byte pressure`, async () => {
      const { input, store, events } = setup(runtime);
      const assigned = events.splice(0);
      await scanAssignments({ ...input, activate: true });
      events.push(...assigned);
      await scanAssignments({ ...input, now: baseline + 120000 });
      const admitted = (await store.read())!.records[0]!;
      const observed = omit(admitted, ['evidence', 'admittedAt', 'status', 'requiresRevalidation']);
      const unevaluated = {
        ...observed,
        assignment: { ...observed.assignment, nodeId: 'E_unadmitted' },
        id: automationHash([
          store.location.scope,
          observed.repository.nodeId,
          observed.issue.nodeId,
          'E_unadmitted',
        ]),
      };
      await store.exclusive(async (state, save) => {
        state!.observedAssignments = [
          ...Array.from(
            {
              length:
                Math.ceil((2 * 1024 * 1024) / Buffer.byteLength(JSON.stringify(observed))) + 1,
            },
            () => structuredClone(observed),
          ),
          unevaluated,
        ];
        assert.ok(Buffer.byteLength(JSON.stringify(state)) > 2 * 1024 * 1024);
        await save(state!);
        assert.deepEqual(state!.observedAssignments, [unevaluated]);
      });
      const saved = (await bindIntakeStore(
        store.location,
        bindSqliteStorage(storage.sqliteInstallation, 'receiver').agent,
      ).read())!;
      assert.deepEqual(saved.records, [admitted]);
      assert.deepEqual(saved.observedAssignments, [unevaluated]);
      assert.equal((await scanAssignments({ ...input, now: baseline + 180000 })).admitted, 0);
      assert.equal((await store.read())!.baselineAt, saved.baselineAt);
    });

    it(`should resolve compact ${runtime} actors before routed assignment admission`, async () => {
      const { input, store, policy, client, events, repository } = setup(runtime);
      policy.routing = ['owner/*'];
      policy.issueAssignment!.allowed = [{ login: 'receiver', nodeId: '', reference: '@receiver' }];
      client.resolveIdentity = async (reference) => {
        assert.equal(reference, '@receiver');
        return client.identity;
      };
      const assigned = events.splice(0);
      await scanAssignments({ ...input, activate: true });
      events.push(...assigned);
      const result = await scanAssignments({ ...input, now: baseline + 120000 });
      assert.equal(result.admitted, 1);
      const record = (await store.read())!.records[0]!;
      assert.equal(record.repository.owner.nodeId, repository.owner.nodeId);
      assert.equal(record.assignment.actor.nodeId, client.identity.nodeId);
      assert.equal((await scanAssignments({ ...input, now: baseline + 180000 })).admitted, 0);
    });
  }
  for (const runtime of ['codex', 'openclaw'] as const) {
    it(`should upgrade unchanged ${runtime} legacy policy during normal intake without duplicating admissions`, async () => {
      const { input, store } = setup(runtime);
      await scanAssignments({ ...input, activate: true, now: baseline + 120000 });
      const before = (await store.read())!;
      const next = {
        ...input,
        policyDigest: 'canonical',
        now: baseline + 180000,
      };
      await scanAssignments(next);
      const after = (await store.read())!;
      assert.equal(after.policyDigest, 'canonical');
      assert.equal(after.baselineAt, before.baselineAt);
      assert.deepEqual(
        after.records.map(({ id }) => id),
        before.records.map(({ id }) => id),
      );
      assert.equal((await scanAssignments({ ...next, policyDigest: 'changed' })).status, 'ready');
      assert.equal((await store.read())!.baselineAt, before.baselineAt);
    });
  }
  it('should admit only the selected issue without searching or advancing the global checkpoint', async () => {
    const { input, store, client, item, events } = setup('openclaw');
    const assigned = events.splice(0);
    await scanAssignments({ ...input, activate: true });
    events.push(...assigned);
    const checkpoint = (await store.read())!.checkpoint;
    const fetched: number[] = [];
    client.discoverAssigned = async () => {
      throw Error('targeted intake must not search');
    };
    client.getItem = async (owner, repo, number) => {
      assert.equal(owner, 'owner');
      assert.equal(repo, 'repo');
      fetched.push(number);
      return { ...item, number, nodeId: `I_${number}`, databaseId: number };
    };
    for (const number of [3, 4]) {
      const result = await scanAssignments({
        ...input,
        now: baseline + 120000,
        selector: { itemType: 'issue', repository: 'owner/repo', number },
      });
      assert.equal(result.admitted, 1);
      assert.deepEqual(
        (await store.read())!.records.map((record) => record.issue.number),
        number === 3 ? [3] : [3, 4],
      );
      assert.equal((await store.read())!.checkpoint, checkpoint);
    }
    assert.deepEqual(fetched, [3, 4]);
  });

  it('should reconsider a policy hold immediately after intake is reenabled', async () => {
    const { input, store, events } = setup();
    const assigned = events.splice(0);
    await scanAssignments({ ...input, activate: true });
    events.push(...assigned);
    const held = await scanAssignments({
      ...input,
      now: baseline + 120000,
      readPolicy: async () => {
        input.policy.issueAssignment!.paused = true;
        throw new IntakeError('intake-policy-disabled');
      },
    });
    assert.equal(held.code, 'intake-policy-disabled');
    input.policy.issueAssignment!.paused = false;
    const resumed = await scanAssignments({ ...input, now: baseline + 120001 });
    assert.equal(resumed.status, 'ready');
    assert.equal(resumed.admitted, 1);
    assert.equal((await store.read())!.blocker, undefined);
  });

  it('should retain unapproved assignments and admit them after a live policy update without activation', async () => {
    const { input, store, events } = setup();
    const assigned = events.splice(0);
    await scanAssignments({ ...input, activate: true });
    events.push(...assigned);
    const approved = input.policy.issueAssignment!.allowed;
    input.policy.issueAssignment!.allowed = [];
    assert.equal((await scanAssignments({ ...input, now: baseline + 120000 })).admitted, 0);
    const held = (await store.read())!;
    assert.equal(held.records.length, 0);
    assert.equal(held.observedAssignments?.length, 1);
    input.policy.issueAssignment!.allowed = approved;
    assert.equal(
      (await scanAssignments({ ...input, policyDigest: 'live-update', now: baseline + 180000 }))
        .admitted,
      1,
    );
    const resumed = (await store.read())!;
    assert.equal(resumed.baselineAt, held.baselineAt);
    assert.equal(resumed.records[0]!.id, held.observedAssignments![0]!.id);
    assert.equal((await scanAssignments({ ...input, now: baseline + 240000 })).admitted, 0);
  });

  it('should still require assignment, actor authorization and repository routing for selected intake', async () => {
    const { input, store, client, item, events, repository } = setup('openclaw');
    const assigned = events.splice(0);
    await scanAssignments({ ...input, activate: true });
    events.push(...assigned);
    client.discoverAssigned = async () => {
      throw Error('targeted intake must not search');
    };
    const selected = {
      ...input,
      now: baseline + 120000,
      selector: { itemType: 'issue' as const, repository: 'owner/repo', number: 3 },
    };
    const assignees = item.assignees;
    item.assignees = [];
    assert.equal((await scanAssignments(selected)).admitted, 0);
    item.assignees = assignees;
    const actor = events[0]!.actor;
    events[0]!.actor = { ...actor, nodeId: 'unapproved' };
    assert.equal((await scanAssignments(selected)).admitted, 0);
    events[0]!.actor = actor;
    repository.owner = { ...repository.owner, login: 'outside' };
    assert.equal((await scanAssignments(selected)).admitted, 0);
    assert.deepEqual((await store.read())!.records, []);
  });

  it('should preserve a filesystem denial during scan persistence without recording a provider failure', async () => {
    const { input, store } = setup();
    await scanAssignments({ ...input, activate: true });
    const before = await store.read();
    for (const code of ['EPERM', 'EACCES']) {
      const denial = Object.assign(new Error('denied'), { code });
      storage.agent.changeIntake = async () => {
        throw denial;
      };
      await assert.rejects(
        scanAssignments({ ...input, now: baseline + 120000 }),
        (error: unknown) => error === denial,
      );
      assert.deepEqual(await store.read(), before);
    }
  });
  it('should inspect six assigned issues with one repository read per scan', async () => {
    const { input, client, events, item } = setup('openclaw');
    const assignments = events.splice(0);
    await scanAssignments({ ...input, activate: true });
    events.push(...assignments);
    const numbers = [3, 4, 5, 6, 7, 8];
    client.discoverAssigned = async () => ({
      candidates: numbers.map((number) => ({
        repositoryPath: '/repos/owner/repo',
        itemType: 'issue' as const,
        number,
        updatedAt: item.updatedAt,
        nodeId: 'I_' + number,
        databaseId: number,
      })),
      totalCount: 6,
      truncated: false,
      incomplete: false,
    });
    const repository = client.getRepository;
    let reads = 0;
    client.getRepository = async (...args) => {
      reads++;
      return repository(...args);
    };
    const observed: number[] = [];
    client.getItem = async (_owner, _name, number) => {
      observed.push(number);
      return { ...item, number, nodeId: 'I_' + number, databaseId: number, assignees: [] };
    };
    await scanAssignments({ ...input, now: baseline + 120000 });
    assert.deepEqual(observed, numbers);
    assert.equal(reads, 1);
    await scanAssignments({ ...input, now: baseline + 240000 });
    assert.equal(reads, 2);
  });
  it('should refresh repository scope while resuming completed issue observations after its budget expires', async () => {
    const { input, store, client, events } = setup('openclaw');
    const assignments = events.splice(0);
    await scanAssignments({ ...input, activate: true });
    events.push(...assignments);
    let clock = 0;
    let reads = 0;
    const read = client.getRepository;
    client.getRepository = async (...args) => {
      reads++;
      return read(...args);
    };
    const readItem = client.getItem;
    let itemReads = 0;
    client.getItem = async (...args) => {
      itemReads++;
      clock = 20000;
      return readItem(...args);
    };
    const partial = await scanAssignments({
      ...input,
      now: baseline + 120000,
      budget: new DiscoveryBudget(20000, undefined, () => clock),
    });
    assert.equal(partial.more, true);
    assert.equal(partial.status, 'ready');
    const saved = (await store.read())!;
    assert.equal(saved.baselineAt, baseline);
    assert.equal(saved.records.length, 0);
    assert.ok(saved.discovery?.observations?.issue);
    clock = 0;
    const complete = await scanAssignments({
      ...input,
      store: bindIntakeStore(
        store.location,
        bindSqliteStorage(storage.sqliteInstallation, 'receiver').agent,
      ),
      now: baseline + 240000,
      budget: new DiscoveryBudget(20000, undefined, () => clock),
    });
    assert.equal(complete.admitted, 1);
    assert.equal(reads, 2);
    assert.equal(itemReads, 1);
    assert.equal((await store.read())!.records.length, 1);
  });

  for (const runtime of ['codex', 'openclaw'] as const) {
    it(`should retain ${runtime} discovery when connection expires before a mutable scan exists`, async () => {
      const { input, store, client, events } = setup(runtime);
      const assignments = events.splice(0);
      await scanAssignments({ ...input, activate: true });
      events.push(...assignments);
      const before = await store.read();
      const caller = new AbortController();
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<typeof client>();
      const scan = scanAssignments({
        ...input,
        budget: new DiscoveryBudget(20000, caller.signal),
        connect: async () => {
          entered.resolve();
          return release.promise;
        },
      });
      await entered.promise;
      caller.abort();
      const interrupted = await scan;
      assert.equal(interrupted.more, true);
      assert.equal(interrupted.diagnostic?.phase, 'assignment-connection');
      assert.deepEqual(await store.read(), before);
      release.resolve(client);
      await release.promise;
      assert.deepEqual(await store.read(), before);
      assert.equal((await scanAssignments({ ...input, now: baseline + 120000 })).admitted, 1);
      assert.equal((await scanAssignments({ ...input, now: baseline + 180000 })).admitted, 0);
    });
  }

  it('should resume from durable progress when the read deadline aborts during an issue lookup', async () => {
    const { input, store, client, events } = setup('openclaw');
    const assignments = events.splice(0);
    await scanAssignments({ ...input, activate: true });
    events.push(...assignments);
    const timer = new AbortController();
    const read = client.getItem;
    client.getItem = async (...args) => {
      timer.abort(new DOMException('fixture deadline', 'TimeoutError'));
      return read(...args);
    };
    const partial = await scanAssignments({
      ...input,
      now: baseline + 120000,
      budget: new DiscoveryBudget(20000, timer.signal),
    });
    assert.equal(partial.more, true);
    assert.equal(partial.diagnostic?.reason, 'discovery-budget-exhausted');
    assert.equal((await store.read())!.records.length, 0);
    client.getItem = read;
    assert.equal((await scanAssignments({ ...input, now: baseline + 240000 })).admitted, 1);
  });

  it('should propagate local save failures without inventing a provider outage', async () => {
    const { input, store } = setup();
    await scanAssignments({ ...input, activate: true });
    const before = await store.read();
    const failure = new Error('local persistence failed');
    let writes = 0;
    storage.agent.changeIntake = async () => {
      writes++;
      throw failure;
    };
    await assert.rejects(scanAssignments(input), (error: unknown) => error === failure);
    assert.equal(writes, 1);
    assert.deepEqual(await store.read(), before);
  });
  it('should require activation and persist one immutable record across polls and restart for both host mappings', async () => {
    for (const runtime of ['codex', 'openclaw'] as const) {
      const { input, store, events } = setup(runtime);
      await assert.rejects(scanAssignments(input), { code: 'intake-activation-required' });
      const future = events[0]!.createdAt;
      events[0]!.createdAt = new Date(baseline - 1000).toISOString();
      await scanAssignments({ ...input, activate: true });
      assert.equal((await store.read())!.records.length, 0);
      events[0]!.createdAt = future;
      const accepted = await scanAssignments({ ...input, now: baseline + 120_000 });
      assert.ok('admitted' in accepted);
      assert.equal(accepted.admitted, 1);
      const state = (await store.read())!;
      assert.equal(state.records[0]!.assignment.nodeId, 'E_assignment');
      assert.equal(state.records[0]!.assignment.actor.nodeId, 'U_receiver');
      assert.equal(state.records[0]!.requiresRevalidation, true);
      assert.equal(state.records[0]!.evidence.mode, 'plan');
      const restarted = bindIntakeStore(
        store.location,
        bindSqliteStorage(storage.sqliteInstallation, 'receiver').agent,
      );
      const repeated = await scanAssignments({
        ...input,
        store: restarted,
        now: baseline + 180_000,
      });
      assert.equal(repeated.changed, false);
      assert.equal((await restarted.read())!.records.length, 1);
      assert.equal((await restarted.read())!.baselineAt, baseline);
    }
  });
  it('should reject unauthorized actors, out-of-scope repositories, closed and unassigned issues, bots, and old events', async () => {
    const cases = [
      (f: ReturnType<typeof setup>) => {
        f.events[0]!.actor = { login: 'stranger', nodeId: 'U_stranger', type: 'User' };
      },
      (f: ReturnType<typeof setup>) => {
        f.repository.owner = { login: 'other', nodeId: 'O_other', type: 'Organization' };
      },
      (f: ReturnType<typeof setup>) => {
        f.item.state = 'closed';
      },
      (f: ReturnType<typeof setup>) => {
        f.item.assignees = [];
      },
      (f: ReturnType<typeof setup>) => {
        f.events[0]!.actor = { ...f.events[0]!.actor, type: 'Bot' };
      },
      (f: ReturnType<typeof setup>) => {
        f.events[0]!.createdAt = new Date(baseline).toISOString();
      },
      (f: ReturnType<typeof setup>) => {
        f.events.push({
          ...f.events[0]!,
          event: 'unassigned',
          databaseId: 31,
          nodeId: 'E_removed',
        });
      },
    ];
    for (const change of cases) {
      const fixture = setup();
      change(fixture);
      await scanAssignments({ ...fixture.input, activate: true });
      assert.equal((await fixture.store.read())!.records.length, 0);
    }
  });
  for (const failure of ['history', 'identity', 'permission', 'missing'] as const) {
    it(`should defer an issue with ${failure} failure and admit unrelated work before retrying after restart`, async () => {
      const { input, client, store, events, item } = setup();
      const assigned = events.splice(0);
      await scanAssignments({ ...input, activate: true });
      events.push(...assigned);
      let broken = true;
      let search = true;
      const candidate = (number: number) => ({
        repositoryPath: '/repos/owner/repo',
        itemType: 'issue' as const,
        updatedAt: item.updatedAt,
        number,
        nodeId: `I_${number}`,
        databaseId: number,
      });
      client.discoverAssigned = async () => ({
        candidates: search ? [candidate(3), candidate(4)] : [],
        totalCount: search ? 2 : 0,
        incomplete: false,
        truncated: false,
      });
      client.getItem = async (_owner, _repo, number) => {
        if (broken && number === 3 && ['permission', 'missing'].includes(failure))
          throw new GitHubWorkEventClientError(
            'github-denied',
            'denied',
            {},
            undefined,
            providerDiagnostic(
              'github',
              'api-request',
              failure === 'missing' ? 'unknown' : 'permission',
              { httpStatus: failure === 'missing' ? 404 : 403 },
            ),
          );
        return {
          ...item,
          number,
          databaseId: number,
          nodeId: broken && number === 3 && failure === 'identity' ? 'wrong' : `I_${number}`,
        };
      };
      client.listAssignmentEvents = async (_owner, _repo, number) => ({
        events,
        truncated: broken && number === 3 && failure === 'history',
      });
      const first = await scanAssignments({ ...input, now: baseline + 10000 });
      assert.equal(first.status, 'ready');
      assert.equal(first.admitted, 1);
      const held = (await store.read())!;
      assert.deepEqual(
        held.records.map((entry) => entry.issue.number),
        [4],
      );
      assert.equal(held.deferred?.length, 1);
      assert.equal(held.blocker, undefined);
      assert.equal(held.checkpoint, baseline + 10000);
      const again = await scanAssignments({ ...input, now: baseline + 11000 });
      assert.equal(again.changed, false);
      broken = false;
      search = false;
      const resumed = await scanAssignments({
        ...input,
        store: bindIntakeStore(
          store.location,
          bindSqliteStorage(storage.sqliteInstallation, 'receiver').agent,
        ),
        now: baseline + 12000,
      });
      assert.equal(resumed.status, 'ready');
      assert.equal(resumed.admitted, 1);
      const after = (await store.read())!;
      assert.deepEqual(
        after.records.map((entry) => entry.issue.number),
        [4, 3],
      );
      assert.deepEqual(after.deferred, []);
      assert.equal(after.baselineAt, baseline);
    });
  }

  for (const classification of ['authentication', 'rate-limit', 'transport'] as const) {
    it(`should retain scan-wide backoff for ${classification} failures`, async () => {
      const { input, client, store } = setup();
      await scanAssignments({ ...input, activate: true });
      client.getItem = async () => {
        throw new GitHubWorkEventClientError(
          'github-failed',
          'failed',
          {},
          undefined,
          providerDiagnostic('github', 'api-request', classification),
        );
      };
      const result = await scanAssignments({ ...input, now: baseline + 10000 });
      assert.equal(result.status, 'blocked');
      assert.equal(result.code, `intake-github-${classification}`);
      assert.equal((await store.read())!.deferred, undefined);
      assert.equal((await store.read())!.blocker?.retryAfter, baseline + 310000);
      assert.equal(
        (await store.read())!.blocker?.providerDiagnostic?.classification,
        classification,
      );
    });
  }

  it('should reject stale scan commits and refuse commits after policy changes', async () => {
    const { input, store, events } = setup();
    events[0]!.createdAt = new Date(baseline - 1).toISOString();
    await scanAssignments({ ...input, activate: true });
    let release!: () => void;
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = scanAssignments({
      ...input,
      now: baseline + 1000,
      assertCurrent: async () => {
        entered();
        await gate;
      },
    });
    await ready;
    try {
      const peer = bindIntakeStore(
        store.location,
        bindSqliteStorage(storage.sqliteInstallation, 'receiver').agent,
      );
      const second = await scanAssignments({ ...input, store: peer, now: baseline + 2000 });
      assert.equal(second.status, 'ready');
    } finally {
      release();
    }
    await assert.rejects(first, /private-state-snapshot-conflict/);
    assert.equal((await scanAssignments({ ...input, now: baseline + 3000 })).status, 'ready');
    const before = (await store.read())!.checkpoint;
    const failed = await scanAssignments({
      ...input,
      now: baseline + 4000,
      assertCurrent: async () => {
        throw new Error('changed');
      },
    });
    assert.equal(failed.status, 'blocked');
    assert.equal((await store.read())!.checkpoint, before);
  });
  it('should preserve corrupt evidence and reject identity or policy changes', async () => {
    const { input, store } = setup();
    await scanAssignments({ ...input, activate: true });
    assert.equal((await scanAssignments({ ...input, policyDigest: 'updated' })).status, 'ready');
    const raw = (await store.read())!;
    raw.agentId = '';
    await storage.agent.changeIntake(store.location.scope, false, () => ({
      state: raw,
      result: undefined,
    }));
    await assert.rejects(scanAssignments(input), { code: 'intake-state-invalid' });
    assert.deepEqual(await storage.agent.readIntake(store.location.scope), raw);
  });
});
