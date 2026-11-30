import NotificationResetStore, {
  type NotificationResetRecord,
} from '../agent/notification-reset-state.ts';
import { claimValue } from '../agent/storage/recovery-rows.ts';
import { codexAutomationMarker } from '../agent/automations/codex-automation-plan.ts';
import { automationHash } from '../agent/automation-hash.ts';
import { dispatchStateRow, dispatchStateValue } from '../agent/storage/journal-rows.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { captureStorageBackup } from '../agent/storage/backup.ts';
import { storageArchivePaths } from '../agent/backup/backup-types.ts';
import AutomationThreads from '../agent/automations/automation-threads.ts';
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import {
  pickupDispatchScope,
  sqliteDispatchPersistence,
} from '../agent/storage/dispatch-backend.ts';
import OpenClawDispatchStore from '../agent/tasks/dispatch/openclaw-dispatch-state.ts';
import { bindSqliteStorage } from '../agent/storage/agent-database.ts';
import type { IntakeState } from '../channels/github/intake/record-store.ts';
import { account, baseline, intakeFixture } from './github-intake-fixture.ts';

const schemaRoot = fileURLToPath(new URL('../agent/storage/', import.meta.url));

function bind(root: string, agentId: string, schemas = schemaRoot) {
  return bindSqliteStorage(
    {
      agentRoot: join(root, 'agents'),
      installationRoot: join(root, 'instance'),
      schemaRoot: schemas,
    },
    agentId,
  );
}

function scheduleFixture(agentId: string, id: string) {
  const binding = { agentId, workspace: '/' + agentId, codexHome: '/profile' };
  const scope = automationHash({
    runtime: 'codex',
    profile: binding.codexHome,
    workspaceDir: binding.workspace,
    agentId,
  });
  const definition = {
    name: 'saved',
    kind: 'heartbeat',
    destination: 'thread',
    targetThreadId: 'thread',
    status: 'ACTIVE',
    rrule: 'FREQ=DAILY',
    notificationPolicy: null,
    prompt: codexAutomationMarker(scope, id),
  } as const;
  return { binding, scope, definition };
}

function sampleDraft(id = 'a'.repeat(64)) {
  return {
    id,
    turnId: 'turn',
    inputId: 'input',
    target: '{}',
    privateText: 'keep me',
    authorNodeId: 'U_owner',
    authorLogin: 'owner',
    configuration: 'b'.repeat(64),
    selection: {
      version: 1 as const,
      requestedSkill: 'reply',
      defaultSkill: true,
      skill: { name: 'reply', path: '/reply', scope: 'fixture', digest: 'b'.repeat(64) },
      observedAt: 1,
    },
  };
}

function sampleIntake(agentId: string, checkpoint: number): IntakeState {
  const { repository, item, events } = intakeFixture();
  const workspaceDir = '/work/' + agentId;
  const scope = 'same-scope';
  return {
    version: 1,
    scope,
    agentId,
    workspaceDir,
    account,
    policyDigest: 'policy',
    baselineAt: baseline,
    checkpoint,
    records: [
      {
        version: 1,
        id: 'same-record',
        scope,
        workspaceDir,
        agentId,
        receiving: account,
        host: 'github.com',
        repository,
        issue: item,
        assignment: { ...events[0]!, event: 'assigned', actor: account, assignee: account },
        evidence: {
          policyDigest: 'policy',
          mode: 'plan',
          open: true,
          assigned: true,
          repositoryReadable: true,
          ownerPinned: true,
          actorPinned: true,
        },
        observedAt: baseline,
        admittedAt: checkpoint,
        status: 'admitted',
        requiresRevalidation: true,
      },
    ],
  };
}

function saveIntake(agent: ReturnType<typeof bind>['agent'], state: IntakeState) {
  return agent.changeIntake(state.scope, false, () => ({ state, result: undefined }));
}

describe('agent database', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'agent-storage-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('should keep two codex installs independent even with the same agent, workspace and record ids', async () => {
    const laptopA = bind(join(root, 'laptop-a'), 'pirog');
    const laptopB = bind(join(root, 'laptop-b'), 'pirog');
    const a = sampleIntake('pirog', baseline + 1);
    const b = sampleIntake('pirog', baseline + 2);
    await assert.rejects(laptopA.agent.readIntake(a.scope), { code: 'ENOENT' });
    assert.match((await laptopA.agent.inspect()).message, /`pirog\.sqlite`/);
    assert.match((await laptopA.installation.inspect()).message, /`agent-system\.sqlite`/);
    await laptopA.agent.install();
    await laptopB.agent.install();
    await saveIntake(laptopA.agent, a);
    await saveIntake(laptopB.agent, b);
    assert.deepEqual(await laptopA.agent.readIntake(a.scope), a);
    await laptopA.agent.clearIntake(a.scope);
    assert.equal(await laptopA.agent.readIntake(a.scope), undefined);
    assert.equal((await laptopB.agent.install()).status, 'unchanged');
    assert.deepEqual(await laptopB.agent.readIntake(b.scope), b);
    await laptopA.installation.install();
    await laptopB.installation.install();
    const repo = {
      version: 1 as const,
      repositoryId: 'repo',
      source: 'origin',
      path: '/work/repo',
    };
    await laptopA.installation.saveRepository('/work', repo);
    assert.equal(await laptopB.installation.readRepository('/work', repo.repositoryId), undefined);
  });

  it('should preserve intake evidence when a row key or its header disagrees with the journal', async () => {
    const { agent } = bind(root, 'receiver');
    await agent.install();
    const state = sampleIntake('receiver', baseline);
    await saveIntake(agent, state);
    const db = new DatabaseSync(join(root, 'agents/receiver.sqlite'));
    try {
      for (const damage of [
        "UPDATE intake_records SET id='different'",
        "UPDATE intake_records SET data=json_set(data,'$.scope','different')",
        "UPDATE intake_state SET data=json_set(data,'$.scope','different')",
        'DELETE FROM intake_state',
      ]) {
        db.exec(damage);
        const before = db.prepare('SELECT * FROM intake_records').all();
        assert.equal((await agent.inspect()).status, 'blocked');
        await assert.rejects(agent.install(), /intake-state-invalid.*same-scope/);
        await assert.rejects(agent.readIntake(state.scope), { code: 'intake-state-invalid' });
        await assert.rejects(saveIntake(agent, state), { code: 'intake-state-invalid' });
        assert.deepEqual(db.prepare('SELECT * FROM intake_records').all(), before);
        if (damage.startsWith('DELETE')) {
          assert.equal(db.prepare('SELECT * FROM intake_state').get(), undefined);
        } else {
          db.prepare("UPDATE intake_records SET id=?, data=json_set(data,'$.scope',?)").run(
            state.records[0]!.id,
            state.scope,
          );
          db.prepare("UPDATE intake_state SET data=json_set(data,'$.scope',?)").run(state.scope);
        }
      }
    } finally {
      db.close();
    }
  });

  it('should refuse dispatch records without their own header on an installed database', async () => {
    const { agent } = bind(root, 'receiver');
    await agent.install();
    const db = new DatabaseSync(join(root, 'agents/receiver.sqlite'));
    try {
      db.prepare("INSERT INTO dispatch_state (scope,data) VALUES ('other',?)").run(
        JSON.stringify({ scope: 'other', version: 4 }),
      );
      db.prepare("INSERT INTO dispatch_records (scope,id,data) VALUES ('orphan','item',?)").run(
        JSON.stringify({ id: 'item' }),
      );
      const finding = await agent.inspect();
      assert.equal(finding.status, 'blocked');
      assert.equal(finding.code, 'dispatch-state-invalid');
      assert.match(finding.message, /orphan/);
      await assert.rejects(agent.install(), /dispatch-state-invalid.*orphan/);
      await assert.rejects(agent.readDispatch('orphan'), /dispatch-state-invalid/);
      assert.equal(
        db.prepare("SELECT id FROM dispatch_records WHERE scope='orphan'").get()?.id,
        'item',
      );
    } finally {
      db.close();
    }
  });

  it('should block inspection and install for unknown migrations and checksum mismatches', async () => {
    for (const [owner, chain, filename] of [
      ['agent', 'migrations', 'agents/receiver.sqlite'],
      ['installation', 'installation-migrations', 'instance/agent-system.sqlite'],
    ] as const) {
      const prior = join(root, 'prior');
      const [first] = (await readdir(join(schemaRoot, chain))).sort();
      await cp(join(schemaRoot, chain, first!), join(prior, chain, first!), { recursive: true });
      const installed = bind(root, 'receiver', prior)[owner];
      await installed.install();
      const db = new DatabaseSync(join(root, filename));
      try {
        for (const [name, hash, diagnostic] of [
          ['unpackaged', 'future', /unknown applied migration.*unpackaged/],
          [first!, 'altered', /migration checksum mismatch/],
        ] as const) {
          if (name === first)
            db.prepare('UPDATE __drizzle_migrations SET hash=? WHERE name=?').run(hash, name);
          else
            db.prepare(
              'INSERT INTO __drizzle_migrations (name, hash, created_at) VALUES (?, ?, ?)',
            ).run(name, hash, Date.now());
          const schema = db.prepare('SELECT * FROM sqlite_schema ORDER BY name').all();
          const history = db.prepare('SELECT * FROM __drizzle_migrations').all();
          for (const store of [installed, bind(root, 'receiver')[owner]]) {
            const inspection = await store.inspect();
            assert.equal(inspection.status, 'blocked');
            assert.match(inspection.message, diagnostic);
            await assert.rejects(store.install(), diagnostic);
            assert.deepEqual(db.prepare('SELECT * FROM __drizzle_migrations').all(), history);
            assert.deepEqual(db.prepare('SELECT * FROM sqlite_schema ORDER BY name').all(), schema);
          }
          if (name !== first) db.prepare('DELETE FROM __drizzle_migrations WHERE name=?').run(name);
        }
      } finally {
        db.close();
      }
    }
  });

  it('should share installation records between openclaw agents and keep their intake private', async () => {
    const emori = bind(root, 'emori');
    const smutlord = bind(root, 'smutlord');
    const state = sampleIntake('emori', baseline + 1);
    for (const store of [emori, smutlord]) await store.agent.install();
    assert.equal((await emori.installation.install()).status, 'created');
    assert.equal((await smutlord.installation.install()).status, 'unchanged');
    assert.equal((await stat(join(root, 'agents/emori.sqlite'))).mode & 0o777, 0o600);
    await saveIntake(emori.agent, state);
    assert.equal(await smutlord.agent.readIntake(state.scope), undefined);
    const repo = {
      version: 1 as const,
      repositoryId: 'repo',
      source: 'origin',
      path: '/work/repo',
    };
    await emori.installation.saveRepository('/work', repo);
    assert.deepEqual(await smutlord.installation.readRepository('/work', repo.repositoryId), repo);
  });

  it('should let an independent writer finish before committing runtime state', async () => {
    const { agent } = bind(root, 'emori');
    await agent.install();
    const worker = new Worker(
      `
      const {parentPort, workerData} = require('node:worker_threads');
      const {DatabaseSync} = require('node:sqlite');
      const client = new DatabaseSync(workerData);
      client.exec('BEGIN IMMEDIATE');
      parentPort.once('message', () => setTimeout(() => { client.exec('COMMIT'); client.close(); }, 200));
      parentPort.postMessage('locked');
    `,
      { eval: true, workerData: join(root, 'agents/emori.sqlite') },
    );
    try {
      await once(worker, 'message');
      worker.postMessage('release');
      const state = sampleIntake('emori', baseline);
      await saveIntake(agent, state);
      assert.deepEqual(await agent.readIntake(state.scope), state);
    } finally {
      await worker.terminate();
    }
  });

  it('should preserve an older sqlite pickup enrollment across the next checkpoint', async () => {
    const { agent } = bind(root, 'receiver');
    await agent.install();
    const scope = 'a'.repeat(64);
    const key = pickupDispatchScope(scope);
    const pickup = {
      enrollment: {
        id: 'enrollment',
        scope,
        runtime: 'openclaw',
        workspaceDir: root,
        agentId: 'receiver',
        account: { login: 'receiver', nodeId: 'U1' },
        repositoryNodeId: 'R1',
        policyDigest: 'policy',
        startedAt: 1,
      },
      timezone: 'UTC',
      operations: [],
    };
    const value = { version: 4 as const, scope, resetGeneration: 'saved', projectPickup: pickup };
    await agent.write([
      { table: 'dispatchState', action: 'insert', row: { scope: key, ...dispatchStateRow(value) } },
    ]);
    assert.equal((await agent.inspect()).status, 'healthy');
    assert.equal((await agent.install()).status, 'unchanged');
    const journal = new OpenClawDispatchStore(scope, sqliteDispatchPersistence(agent, key));
    assert.deepEqual((await journal.readEnvelope()).issuePickup, pickup);
    await journal.observeIntake(async (_state, save) => save());
    const reopened = bind(root, 'receiver').agent;
    const saved = await reopened.readDispatch(key);
    assert.deepEqual(saved?.issuePickup, pickup);
    assert.ok(saved && !Object.hasOwn(saved, 'projectPickup'));
    assert.equal(await reopened.readDispatch(scope), undefined);
    const db = new DatabaseSync(join(root, 'agents/receiver.sqlite'));
    try {
      db.prepare("UPDATE dispatch_state SET data=json_set(data,'$.scope',?) WHERE scope=?").run(
        key,
        key,
      );
      assert.equal((await agent.inspect()).code, 'dispatch-state-invalid');
      await assert.rejects(agent.install(), /dispatch-state-invalid.*pickup:/);
    } finally {
      db.close();
    }
  });

  it('should reject a competing dispatch checkpoint and fence an old generation after reopening', async () => {
    const { agent } = bind(root, 'emori');
    await agent.install();
    const peer = bind(root, 'emori').agent;
    const scope = 'one';
    const initial = { version: 4 as const, scope, resetGeneration: 'initial', records: [] };
    const first = { ...initial, discoveryCheckedAt: 1 };
    await agent.saveDispatch(scope, first, initial);
    await assert.rejects(
      peer.saveDispatch(scope, { ...initial, discoveryCheckedAt: 2 }, initial),
      /private-state-snapshot-conflict/,
    );
    const reset = { ...initial, resetGeneration: 'reset' };
    await peer.saveDispatch(scope, reset, first);
    await assert.rejects(
      agent.saveDispatch(scope, first, first),
      /notification-reset-stale-operation/,
    );
    const rows = await bind(root, 'emori').agent.read({ dispatchState: { scope } });
    assert.deepEqual(dispatchStateValue(rows.dispatchState[0]!), {
      version: 4,
      scope,
      resetGeneration: 'reset',
    });
  });

  it('should preserve untouched journal rows and return records in workflow order', async () => {
    const { agent } = bind(root, 'emori');
    await agent.install();
    const state = sampleIntake('emori', baseline);
    const [first] = state.records;
    const second = { ...first!, id: 'later' };
    state.records.push(second);
    await saveIntake(agent, state);
    const db = new DatabaseSync(join(root, 'agents/emori.sqlite'));
    try {
      db.exec(`CREATE TRIGGER keep_first BEFORE DELETE ON intake_records WHEN old.id = 'same-record'
        BEGIN SELECT RAISE(ABORT, 'unrelated delete'); END`);
      second.admittedAt++;
      await saveIntake(agent, state);
      db.exec('DROP TRIGGER keep_first');
    } finally {
      db.close();
    }
    state.records.reverse();
    await saveIntake(agent, state);
    assert.deepEqual(await agent.readIntake(state.scope), state);
  });

  it('should roll back the checkpoint and records together on a failed replacement', async () => {
    const { agent } = bind(root, 'emori');
    await agent.install();
    const state = sampleIntake('emori', baseline + 1);
    await saveIntake(agent, state);
    await assert.rejects(
      saveIntake(agent, {
        ...state,
        checkpoint: baseline + 2,
        records: [...state.records, ...state.records],
      }),
    );
    assert.deepEqual(await agent.readIntake(state.scope), state);
  });

  it('should report the packaged upgrade without changing the database and apply it on install', async () => {
    const initial = '20261123213730_agent_records';
    const oldSchemas = join(root, 'old');
    await cp(join(schemaRoot, 'migrations', initial), join(oldSchemas, 'migrations', initial), {
      recursive: true,
    });
    const database = bind(root, 'first').agent;
    const path = join(root, 'agents/first.sqlite');
    assert.equal((await database.inspect()).code, 'agent-storage-missing');
    await assert.rejects(stat(path), { code: 'ENOENT' });
    await bind(root, 'first', oldSchemas).agent.install();
    const db = new DatabaseSync(path);
    try {
      db.prepare('INSERT INTO reply_drafts VALUES (?, ?, ?)').run(
        'chat',
        sampleDraft().id,
        JSON.stringify(sampleDraft()),
      );
    } finally {
      db.close();
    }
    const before = await readFile(path);
    const finding = await database.inspect();
    assert.equal(finding.code, 'agent-storage-migrations-pending');
    assert.match(finding.message, /workflow_state/);
    assert.ok(!finding.message.includes(initial));
    assert.deepEqual(await readFile(path), before);
    assert.equal((await database.install()).status, 'updated');
    assert.equal((await database.inspect()).status, 'healthy');
    const upgraded = new DatabaseSync(path, { readOnly: true });
    try {
      assert.deepEqual(await database.readReplies('chat'), [sampleDraft()]);
      assert.equal(
        upgraded.prepare('SELECT count(*) AS n FROM automation_registrations').get()?.n,
        0,
      );
      assert.equal(
        upgraded
          .prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name = 'assignment_claims'")
          .get()?.n,
        0,
      );
    } finally {
      upgraded.close();
    }
  });

  it('should upgrade scoped github identity pins without losing or rebinding a reference', async () => {
    const oldSchemas = join(root, 'old');
    for (const name of await readdir(join(schemaRoot, 'migrations'))) {
      if (name <= '20261124214334_promote-report-state')
        await cp(join(schemaRoot, 'migrations', name), join(oldSchemas, 'migrations', name), {
          recursive: true,
        });
    }
    await bind(root, 'receiver', oldSchemas).agent.install();
    const { agent } = bind(root, 'receiver');
    const actor = { login: 'old-name', nodeId: 'U_actor', type: 'User' };
    const org = { login: 'team', nodeId: 'O_team', type: 'Organization' };
    const db = new DatabaseSync(join(root, 'agents/receiver.sqlite'));
    try {
      const insert = db.prepare(
        'INSERT INTO github_identity_pins (scope, id, value) VALUES (?, ?, ?)',
      );
      insert.run('first', '@alias', JSON.stringify(actor));
      insert.run('first', actor.nodeId, JSON.stringify(actor));
      insert.run('second', '@alias', JSON.stringify(org));
      const invalid = JSON.stringify({ ...actor, nodeId: 42 });
      insert.run('bad', '@invalid', invalid);
      await assert.rejects(agent.install(), (error: Error) =>
        String(error.cause).includes('github_identity_pin_payload_invalid'),
      );
      assert.equal(
        db.prepare("SELECT value FROM github_identity_pins WHERE scope = 'bad'").get()?.value,
        invalid,
      );
      db.prepare("DELETE FROM github_identity_pins WHERE scope = 'bad'").run();
      assert.equal((await agent.install()).status, 'updated');
      assert.equal((await agent.install()).status, 'unchanged');
      assert.deepEqual(await agent.readIdentityPins('first'), {
        '@alias': actor,
        [actor.nodeId]: actor,
      });
      assert.deepEqual(await agent.readIdentityPins('second'), { '@alias': org });
      const renamed = { ...actor, login: 'new-name' };
      await agent.retainIdentityPin({ scope: 'first', id: '@alias', value: renamed }, () => {});
      await assert.rejects(
        agent.retainIdentityPin({ scope: 'first', id: '@alias', value: org }, () => {}),
        /github-identity-conflict/,
      );
      const row = db
        .prepare('SELECT * FROM github_identity_pins WHERE scope = ? AND id = ?')
        .get('first', '@alias');
      assert.deepEqual(
        { ...row },
        {
          scope: 'first',
          id: '@alias',
          node_id: actor.nodeId,
          login: renamed.login,
          type: actor.type,
        },
      );
    } finally {
      db.close();
    }
  });

  it('should recover codex schedules from agents on both sides of the payload rename', async () => {
    const prior = join(root, 'prior');
    for (const name of await readdir(join(schemaRoot, 'migrations'))) {
      if (name < '20261130003325')
        await cp(join(schemaRoot, 'migrations', name), join(prior, 'migrations', name), {
          recursive: true,
        });
    }
    // This installation predates shared schedules; its journal proves the agent copies are authoritative.
    for (const name of await readdir(join(schemaRoot, 'installation-migrations')))
      if (name < '20261128163537')
        await cp(
          join(schemaRoot, 'installation-migrations', name),
          join(prior, 'installation-migrations', name),
          { recursive: true },
        );
    await bind(root, 'older', prior).installation.install();
    for (const id of ['older', 'upgraded']) {
      const { scope, binding, definition } = scheduleFixture(id, 'job');
      const payload = JSON.stringify({ definition }, null, 2);
      await bind(root, id, prior).agent.install();
      const agent = new DatabaseSync(join(root, 'agents', id + '.sqlite'));
      try {
        agent
          .prepare('INSERT INTO automation_state(scope,value) VALUES (?,?)')
          .run(scope, JSON.stringify({ scope, binding, version: 1 }));
        agent
          .prepare(
            'INSERT INTO automation_registrations(scope,id,native_id,removed,position,value) VALUES (?,?,?,0,0,?)',
          )
          .run(scope, 'job', 'native', payload);
        if (id === 'upgraded') {
          await bind(root, id).agent.install();
          assert.equal(
            agent.prepare('SELECT data FROM automation_registrations').get()?.data,
            payload,
          );
        }
      } finally {
        agent.close();
      }
    }
    const { installation } = bindSqliteStorage(
      {
        agentRoot: join(root, 'agents'),
        installationRoot: join(root, 'instance'),
        schemaRoot,
        migrateCodexSchedules: true,
      },
      'upgraded',
    );
    await installation.install();
    for (const id of ['older', 'upgraded']) {
      const { scope, binding, definition } = scheduleFixture(id, 'job');
      assert.deepEqual(await bind(root, id).agent.readAutomationLedger(scope), {
        version: 1,
        scope,
        binding,
        records: [{ id: 'job', nativeId: 'native', removed: false, definition }],
      });
    }
    assert.equal((await installation.install()).status, 'unchanged');
  });

  it('should preserve and identify agent registrations without headers before and after the upgrade', async () => {
    const old = join(root, 'batch-five');
    for (const name of await readdir(join(schemaRoot, 'migrations')))
      if (name < '20261130020651')
        await cp(join(schemaRoot, 'migrations', name), join(old, 'migrations', name), {
          recursive: true,
        });
    for (const id of ['legacy', 'current']) {
      await bind(root, id, id === 'legacy' ? old : schemaRoot).agent.install();
      const { agent } = bind(root, id);
      const db = new DatabaseSync(join(root, 'agents', id + '.sqlite'));
      try {
        db.prepare(
          'INSERT INTO automation_registrations(scope,id,data,removed,position) VALUES (?,?,?,0,0)',
        ).run('test-scope', 'lost-owner', '{}');
        const history = db.prepare('SELECT name,hash FROM __drizzle_migrations ORDER BY id').all();
        const finding = await agent.inspect();
        assert.equal(finding.code, 'automation-ownership-invalid');
        assert.match(finding.message, /lost-owner.*test-scope/);
        await assert.rejects(agent.install(), { code: 'automation-ownership-invalid' });
        assert.deepEqual(
          db.prepare('SELECT name,hash FROM __drizzle_migrations ORDER BY id').all(),
          history,
        );
        assert.equal(db.prepare('SELECT id FROM automation_registrations').get()?.id, 'lost-owner');
      } finally {
        db.close();
      }
    }
  });

  it('should back up authoritative codex schedules on either side of a concurrent handoff', async () => {
    const old = join(root, 'prior');
    for (const chain of ['migrations', 'installation-migrations'])
      for (const name of await readdir(join(schemaRoot, chain)))
        if (name < '20261130020651')
          await cp(join(schemaRoot, chain, name), join(old, chain, name), { recursive: true });
    const location = {
      schemaRoot,
      agentRoot: join(root, 'agents'),
      installationRoot: join(root, 'shared'),
      migrateCodexSchedules: true,
    };
    const id = 'receiver',
      previous = bindSqliteStorage({ ...location, schemaRoot: old }, id),
      current = bindSqliteStorage(location, id);
    await previous.agent.install();
    await previous.installation.install();
    const { scope, binding, definition } = scheduleFixture(id, 'job');
    const header = { scope, version: 1 },
      db = new DatabaseSync(join(location.installationRoot, 'agent-system.sqlite'));
    try {
      db.prepare(
        'INSERT INTO automation_state(scope,agent_id,codex_home,workspace,data) VALUES(?,?,?,?,?)',
      ).run(scope, id, binding.codexHome, binding.workspace, JSON.stringify(header));
      db.prepare(
        'INSERT INTO automation_registrations(scope,id,native_id,removed,position,data) VALUES(?,?,?,0,0,?)',
      ).run(scope, 'job', 'authoritative', JSON.stringify({ definition }));
    } finally {
      db.close();
    }
    await current.agent.install();
    await current.agent.saveAutomationLedger(
      'codex',
      {
        ...header,
        version: 1,
        binding,
        records: [{ id: 'job', nativeId: 'stale', definition, removed: false }],
      },
      { version: 1, scope, records: [] },
    );
    for (const mode of ['before', 'during', 'after']) {
      const stage = join(root, mode);
      await mkdir(stage);
      let transferred = false;
      const paths = storageArchivePaths(id),
        artifacts = new Set<string>();
      const capture = await captureStorageBackup(
        { sqliteInstallation: location },
        id,
        stage,
        async (path) => {
          assert(!artifacts.has(path));
          artifacts.add(path);
          if (
            mode === 'during' &&
            !transferred &&
            basename(dirname(path)) === dirname(paths.agent)
          ) {
            transferred = true;
            await current.installation.install();
          }
        },
      );
      assert.equal(transferred, mode === 'during');
      for (const role of ['agent', 'installation'] as const) {
        const bytes = await readFile(join(stage, paths[role]));
        assert.deepEqual(capture[role], {
          size: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex'),
        });
      }
      const restored = bindSqliteStorage(
        {
          ...location,
          agentRoot: join(stage, dirname(paths.agent)),
          installationRoot: join(stage, dirname(paths.installation)),
        },
        id,
      );
      const priorFinding = await restored.installation.inspect();
      assert.equal(priorFinding.status, mode === 'before' ? 'drift' : 'healthy');
      await restored.agent.install();
      await restored.installation.install();
      assert.deepEqual(await restored.agent.readAutomationLedger(scope), {
        ...header,
        binding,
        records: [{ id: 'job', nativeId: 'authoritative', definition, removed: false }],
      });
    }
  });

  it('should diagnose unreadable thread records without losing their scope or key across schema versions', async () => {
    const old = join(root, 'prior'),
      chain = 'migrations';
    for (const name of await readdir(join(schemaRoot, chain)))
      if (name < '20261129172354')
        await cp(join(schemaRoot, chain, name), join(old, chain, name), { recursive: true });
    const id = 'reader',
      { agent } = bind(root, id);
    await bind(root, id, old).agent.install();
    const db = new DatabaseSync(join(root, 'agents', id + '.sqlite'));
    const scope = 'project';
    try {
      const insert = db.prepare('INSERT INTO automation_threads(scope,id,value) VALUES(?,?,?)');
      insert.run(scope, 'new', JSON.stringify({ key: 'new', phase: 'creating' }));
      insert.run(scope, 'saved', JSON.stringify({ key: 'saved', phase: 'ready' }));
      async function checkBlocked() {
        const before = db.prepare('SELECT * FROM automation_threads ORDER BY id').all();
        const finding = await agent.inspect();
        assert.equal(finding.code, 'automation-thread-ownership-invalid');
        assert.match(finding.message, /scope=project, key=saved/);
        await assert.rejects(agent.install(), { code: 'automation-thread-ownership-invalid' });
        assert.deepEqual(db.prepare('SELECT * FROM automation_threads ORDER BY id').all(), before);
      }
      await checkBlocked();
      db.exec(
        `UPDATE automation_threads SET value=json_set(value,'$.nativeId','thread') WHERE id='saved'`,
      );
      await agent.install();
      for (const runtime of ['codex', 'openclaw'] as const) {
        const store = new AutomationThreads(
          { scope, runtime },
          {
            lookup: async () => null,
            create: async () => '',
            rename: async () => {},
            setGroup: async () => {},
          },
          agent,
        );
        assert.deepEqual(
          (await store.read()).records.sort((a, b) => a.key.localeCompare(b.key)),
          [
            { key: 'new', phase: 'creating' },
            { key: 'saved', phase: 'ready', nativeId: 'thread' },
          ],
        );
      }
      db.exec(
        "UPDATE automation_threads SET phase='materializing',native_id=NULL WHERE id='saved'",
      );
      await checkBlocked();
    } finally {
      db.close();
    }
  });

  it('should keep authoritative schedules recoverable across an interrupted multi-agent cutover', async () => {
    const old = join(root, 'batch-five');
    for (const chain of ['migrations', 'installation-migrations'])
      for (const name of await readdir(join(schemaRoot, chain)))
        if (name < '20261130020651')
          await cp(join(schemaRoot, chain, name), join(old, chain, name), { recursive: true });
    const location = {
      agentRoot: join(root, 'agents'),
      installationRoot: join(root, 'instance'),
      schemaRoot,
      migrateCodexSchedules: true,
    };
    const pair = bindSqliteStorage(location, 'first');
    await bind(root, 'first', old).installation.install();
    const source = new DatabaseSync(join(location.installationRoot, 'agent-system.sqlite'));
    const jobs = ['first', 'second'];
    const openclaw = { version: 1, scope: 'openclaw-scope' };
    try {
      for (const id of jobs) {
        await bind(root, id, old).agent.install();
        const { scope, binding, definition } = scheduleFixture(id, 'job');
        source
          .prepare(
            'INSERT INTO automation_state (scope,codex_home,workspace,agent_id,data) VALUES (?,?,?,?,?)',
          )
          .run(
            scope,
            binding.codexHome,
            binding.workspace,
            id,
            JSON.stringify({ version: 1, scope, retired: [] }),
          );
        source
          .prepare(
            'INSERT INTO automation_registrations(scope,id,native_id,position,removed,data) VALUES (?,?,?,0,0,?)',
          )
          .run(scope, 'job', 'authoritative', JSON.stringify({ definition }));
        const destination = new DatabaseSync(join(location.agentRoot, id + '.sqlite'));
        try {
          destination
            .prepare('INSERT INTO automation_state(scope,data) VALUES (?,?)')
            .run(scope, JSON.stringify({ version: 1, scope, binding }));
          destination
            .prepare(
              'INSERT INTO automation_registrations(scope,id,native_id,position,removed,data) VALUES (?,?,?,0,0,?)',
            )
            .run(scope, 'obsolete', 'stale', JSON.stringify({ definition }));
          destination
            .prepare('INSERT INTO automation_state(scope,data) VALUES (?,?)')
            .run(openclaw.scope, JSON.stringify(openclaw));
          if (id === 'second')
            destination.exec(
              "CREATE TRIGGER interrupt_copy BEFORE INSERT ON automation_registrations BEGIN SELECT RAISE(ABORT,'interrupted transfer'); END",
            );
        } finally {
          destination.close();
        }
      }
      await assert.rejects(
        bind(root, 'first').installation.install(),
        /unexpected installation schedule owner/,
      );
      await pair.agent.install();
      await assert.rejects(pair.installation.install(), (error: Error) =>
        String(error.cause).includes('interrupted transfer'),
      );
      assert.equal(source.prepare('SELECT count(*) n FROM automation_registrations').get()?.n, 2);
      await assert.rejects(pair.installation.checkCodexScheduleCutover(), /migration pending/);
      const sharedFile = join(location.installationRoot, 'agent-system.sqlite');
      await rename(sharedFile, sharedFile + '.backup');
      try {
        await assert.rejects(pair.installation.checkCodexScheduleCutover(), {
          code: 'automation-storage-source-missing',
        });
        const finding = await pair.installation.inspect();
        assert.equal(finding.status, 'blocked');
        assert.match(finding.remediation ?? '', /restore.*agent-system.sqlite/i);
        await assert.rejects(pair.installation.install(), {
          code: 'automation-storage-source-missing',
        });
        await assert.rejects(stat(sharedFile), { code: 'ENOENT' });
      } finally {
        await rename(sharedFile + '.backup', sharedFile);
      }
      const second = new DatabaseSync(join(location.agentRoot, 'second.sqlite'));
      try {
        assert.equal(
          second.prepare('SELECT native_id FROM automation_registrations').get()?.native_id,
          'stale',
        );
        second.exec('DROP TRIGGER interrupt_copy');
      } finally {
        second.close();
      }
      assert.equal((await pair.installation.install()).status, 'updated');
      assert.equal(
        source
          .prepare(
            "SELECT count(*) n FROM sqlite_schema WHERE name IN ('automation_state','automation_registrations')",
          )
          .get()?.n,
        0,
      );
      for (const id of jobs) {
        const agent = bind(root, id).agent;
        const { scope, binding, definition } = scheduleFixture(id, 'job');
        assert.deepEqual(await agent.readAutomationLedger(scope), {
          version: 1,
          scope,
          binding,
          retired: [],
          records: [{ id: 'job', nativeId: 'authoritative', removed: false, definition }],
        });
        assert.deepEqual(await agent.readAutomationLedger(openclaw.scope), {
          ...openclaw,
          records: [],
        });
      }
      await pair.installation.checkCodexScheduleCutover();
      assert.equal((await pair.installation.install()).status, 'unchanged');
    } finally {
      source.close();
    }
  });

  it('should carry attempted, observed and retired replies into the shared installation on upgrade', async () => {
    const oldSchemas = join(root, 'prior');
    for (const migration of [
      '20261123221502_installation_state',
      '20261124015723_remove_shared_pickup_enrollments',
    ]) {
      await cp(
        join(schemaRoot, 'installation-migrations', migration),
        join(oldSchemas, 'installation-migrations', migration),
        { recursive: true },
      );
    }
    await bind(root, 'first', oldSchemas).installation.install();
    const first = bind(root, 'first');
    const second = bind(root, 'second');
    for (const name of await readdir(join(schemaRoot, 'migrations'))) {
      if (name < '20261129233106')
        await cp(join(schemaRoot, 'migrations', name), join(oldSchemas, 'migrations', name), {
          recursive: true,
        });
    }
    for (const name of ['first', 'second']) await bind(root, name, oldSchemas).agent.install();
    const publication = (id: string) =>
      JSON.stringify({
        item: { lifecycleId: 'issue', repositoryNodeId: 'R_fixture', number: 1 },
        intent: 'manual-response',
        publicationId: id,
        text: 'private fixture text',
      });
    const publisher = 'U_owner';
    for (const name of ['first', 'second']) {
      const db = new DatabaseSync(join(root, 'agents', name + '.sqlite'));
      try {
        const add = db.prepare('INSERT INTO reply_drafts VALUES (?, ?, ?)');
        for (const [id, state] of Object.entries({
          pending: { attempted: true },
          observed: { receipt: { nodeId: 'C_one', databaseId: 1 } },
          ready: {},
          rejected: { attempted: false },
        }))
          add.run(
            'scope',
            automationHash(id),
            JSON.stringify({
              ...sampleDraft(automationHash(id)),
              ...state,
              authorNodeId: publisher,
              publication: publication(name + id),
            }),
          );
        db.prepare('INSERT INTO dispatch_state(scope,value) VALUES (?, ?)').run(
          'scope',
          JSON.stringify({
            scope: 'scope',
            retirementEffects: [
              { kind: 'comment', accountId: publisher, publication: publication(name + 'retired') },
            ],
          }),
        );
      } finally {
        db.close();
      }
    }
    await first.agent.install();
    assert.equal((await first.installation.install()).status, 'updated');
    const read = async () =>
      (await second.installation.read({ replyPublications: { publisher } })).replyPublications;
    const rows = await read();
    assert.equal(rows.length, 6);
    const ids = [
      'firstpending',
      'secondpending',
      'firstobserved',
      'secondobserved',
      'firstretired',
      'secondretired',
    ];
    const draft = (id: string, authorNodeId = publisher) => ({
      authorNodeId,
      publication: publication(id),
    });
    for (const id of ids) {
      assert.equal(await second.agent.hasReplyPublication(draft(id)), true);
      assert.equal(await second.agent.hasReplyPublication(draft(id, 'U_other')), false);
    }
    for (const id of ['firstready', 'secondready', 'firstrejected', 'secondrejected'])
      assert.equal(await second.agent.hasReplyPublication(draft(id)), false);
    assert.equal((await first.installation.install()).status, 'unchanged');
    assert.deepEqual(await read(), rows);
  });

  it('should catch up both databases from the pilot while preserving pins, repositories and enrollment ownership', async () => {
    const oldSchemas = join(root, 'pilot');
    for (const [chain, migration] of [
      ['migrations', '20261123213730_agent_records'],
      ['migrations', '20261123221501_workflow_state'],
      ['installation-migrations', '20261123221502_installation_state'],
    ] as const) {
      await cp(join(schemaRoot, chain, migration), join(oldSchemas, chain, migration), {
        recursive: true,
      });
    }
    const pilot = bind(root, 'pirog', oldSchemas);
    await pilot.agent.install();
    await pilot.installation.install();
    const identity = { login: 'owner', nodeId: 'U_owner', type: 'User' };
    const legacyAgent = new DatabaseSync(join(root, 'agents/pirog.sqlite'));
    try {
      legacyAgent
        .prepare('INSERT INTO github_identity_pins VALUES (?, ?, ?)')
        .run('scope', '@owner', JSON.stringify(identity));
    } finally {
      legacyAgent.close();
    }
    const current = bind(root, 'pirog');
    assert.equal((await current.agent.inspect()).code, 'agent-storage-migrations-pending');
    assert.equal(
      (await current.installation.inspect()).code,
      'agent-system-storage-migrations-pending',
    );
    assert.equal((await current.agent.install()).status, 'updated');
    assert.deepEqual(await current.agent.readIdentityPins('scope'), { '@owner': identity });
    const path = join(root, 'instance/agent-system.sqlite');
    const shared = new DatabaseSync(path);
    try {
      const ready = {
        version: 1,
        repositoryId: 'repo',
        source: 'https://github.com/owner/repo.git',
        path: '/first/repo',
      } as const;
      const preparing = {
        ...ready,
        path: '/second/repo',
        temporaryPath: '/second/repo.12345678-1234-1234-1234-123456789012.tmp',
      };
      const add = shared.prepare(
        'INSERT INTO managed_repositories (root, id, value) VALUES (?, ?, ?)',
      );
      add.run('/first', 'repo', JSON.stringify(ready));
      add.run('/second', 'repo', JSON.stringify(preparing));
      shared.prepare('INSERT INTO pickup_enrollments VALUES (?, ?, ?)').run('codex', 'test', '{}');
      await assert.rejects(current.installation.install());
      assert.equal(shared.prepare('SELECT scope FROM pickup_enrollments').get()?.scope, 'test');
      shared.exec('DELETE FROM pickup_enrollments');
      const invalid = JSON.stringify({ ...ready, repositoryId: 'different' });
      add.run('/bad', 'repo', invalid);
      await assert.rejects(current.installation.install(), (error: Error) =>
        String(error.cause).includes('managed_repository_payload_invalid'),
      );
      assert.equal(
        shared.prepare("SELECT value FROM managed_repositories WHERE root = '/bad'").get()?.value,
        invalid,
      );
      shared.exec("DELETE FROM managed_repositories WHERE root = '/bad'");
      assert.equal((await current.installation.install()).status, 'updated');
      assert.deepEqual(await current.installation.readRepository('/first', 'repo'), ready);
      assert.deepEqual(await current.installation.readRepository('/second', 'repo'), preparing);
      assert.equal(
        shared.prepare("SELECT name FROM sqlite_schema WHERE name = 'pickup_enrollments'").get(),
        undefined,
      );
    } finally {
      shared.close();
    }
    const agent = new DatabaseSync(join(root, 'agents/pirog.sqlite'), { readOnly: true });
    try {
      assert.equal(agent.prepare('SELECT count(*) AS n FROM pickup_enrollments').get()?.n, 0);
    } finally {
      agent.close();
    }
    assert.equal((await current.agent.install()).status, 'unchanged');
    assert.equal((await current.installation.install()).status, 'unchanged');
  });

  it('should preserve both schedule owners, registration order and pending thread recovery across the upgrade', async () => {
    const oldSchemas = join(root, 'before-automations');
    for (const chain of ['migrations', 'installation-migrations'])
      for (const name of await readdir(join(schemaRoot, chain)))
        if (name <= '20261129154845_extract-managed-repositories')
          await cp(join(schemaRoot, chain, name), join(oldSchemas, chain, name), {
            recursive: true,
          });
    const prior = bind(root, 'receiver', oldSchemas);
    await prior.agent.install();
    await prior.installation.install();
    const scope = 'same-scope';
    const header = { version: 1, scope };
    const { binding, scope: codexScope, definition } = scheduleFixture('receiver', 'a');
    const pending = {
      id: 'z',
      removed: false,
      marker: 'marker',
      generation: 1,
      anchorMs: 0,
      pending: { kind: 'create', nativeHash: 'hash' },
    };
    const active = {
      id: 'a',
      nativeId: 'native',
      removed: false,
      marker: 'marker',
      generation: 2,
      anchorMs: 123.5,
    };
    const retired = {
      id: 'a',
      nativeId: 'native',
      removed: true,
      definition,
      retired: { atMs: 0, reason: 'native-job-absent' },
    };
    const thread = {
      key: 'chat',
      nativeId: 'thread',
      phase: 'ready',
      retiredId: 'old',
      generation: 'generation',
      settingsUpdate: {
        phase: 'uncertain',
        nativeId: 'thread',
        desired: { model: 'wanted' },
        baseline: { model: 'original' },
      },
    };
    const db = new DatabaseSync(join(root, 'agents/receiver.sqlite'));
    const shared = new DatabaseSync(join(root, 'instance/agent-system.sqlite'));
    try {
      db.prepare('INSERT INTO automation_state VALUES (?,?)').run(scope, JSON.stringify(header));
      shared
        .prepare('INSERT INTO automation_state VALUES (?,?)')
        .run(codexScope, JSON.stringify({ version: 1, scope: codexScope, binding }));
      const insert = db.prepare(
        'INSERT INTO automation_registrations(scope,id,value) VALUES (?,?,?)',
      );
      insert.run(scope, pending.id, JSON.stringify(pending));
      insert.run(scope, active.id, JSON.stringify(active));
      shared
        .prepare('INSERT INTO automation_registrations(scope,id,value) VALUES (?,?,?)')
        .run(codexScope, retired.id, JSON.stringify(retired));
      db.prepare('INSERT INTO automation_threads VALUES (?,?,?)').run(
        scope,
        thread.key,
        JSON.stringify(thread),
      );
      const { agent, installation } = bindSqliteStorage(
        {
          agentRoot: join(root, 'agents'),
          installationRoot: join(root, 'instance'),
          schemaRoot,
          migrateCodexSchedules: true,
        },
        'receiver',
      );
      insert.run(scope, 'invalid', JSON.stringify({ ...active, id: 'invalid', removed: null }));
      await assert.rejects(agent.install(), (error: Error) =>
        String(error.cause).includes('automation_registrations_payload_invalid'),
      );
      assert.deepEqual(
        JSON.parse(
          String(
            db.prepare('SELECT value FROM automation_registrations WHERE id=?').get(active.id)
              ?.value,
          ),
        ),
        active,
      );
      db.prepare('DELETE FROM automation_registrations WHERE id=?').run('invalid');
      assert.equal((await agent.install()).status, 'updated');
      assert.equal((await installation.install()).status, 'updated');
      assert.deepEqual(await agent.readAutomationLedger(scope), {
        ...header,
        records: [pending, active],
      });
      assert.deepEqual(await agent.readAutomationLedger(scope, 'native'), {
        ...header,
        records: [active],
      });
      assert.deepEqual(await agent.readAutomationLedger(codexScope), {
        version: 1,
        scope: codexScope,
        binding,
        records: [retired],
      });
      assert.deepEqual((await agent.read({ automationThreads: { scope } })).automationThreads, [
        {
          scope,
          id: thread.key,
          nativeId: thread.nativeId,
          generation: thread.generation,
          retiredId: thread.retiredId,
          phase: thread.phase,
          data: { settingsUpdate: thread.settingsUpdate },
        },
      ]);
      assert.equal((await agent.install()).status, 'unchanged');
      assert.equal((await installation.install()).status, 'unchanged');
    } finally {
      shared.close();
      db.close();
    }
  });

  it('should backfill ordered intake and dispatch journals and preserve isolated record evidence', async () => {
    const oldSchemas = join(root, 'before-journals');
    for (const name of await readdir(join(schemaRoot, 'migrations')))
      if (name <= '20261129172355_extract-automation-reports')
        await cp(join(schemaRoot, 'migrations', name), join(oldSchemas, 'migrations', name), {
          recursive: true,
        });
    await bind(root, 'receiver', oldSchemas).agent.install();
    const { agent } = bind(root, 'receiver');
    const state = sampleIntake('receiver', baseline);
    const { records, ...header } = state;
    const { scope } = state;
    const entries = [
      { ...records[0]!, id: 'z' },
      { ...records[0]!, id: 'a' },
    ];
    const dispatch = {
      version: 4 as const,
      scope,
      resetGeneration: 'initial',
      discoveryCheckedAt: 0,
    };
    const saved = [
      {
        id: 'z',
        issueKey: 'issue',
        threadId: 'thread',
        retryAfter: 0,
        retirement: { at: 0, reason: 'issue-closed', extra: { untouched: true } },
      },
      { id: 'a', issueKey: 'other', retryAfter: 'malformed', retirement: null },
    ];
    const db = new DatabaseSync(join(root, 'agents/receiver.sqlite'));
    try {
      db.prepare('INSERT INTO intake_state VALUES (?,?)').run(scope, JSON.stringify(header));
      db.prepare('INSERT INTO dispatch_state VALUES (?,?)').run(scope, JSON.stringify(dispatch));
      for (const value of entries)
        db.prepare('INSERT INTO intake_records VALUES (?,?,?)').run(
          scope,
          value.id,
          JSON.stringify(value),
        );
      for (const value of saved)
        db.prepare('INSERT INTO dispatch_records VALUES (?,?,?)').run(
          scope,
          value.id,
          JSON.stringify(value),
        );
      db.prepare("UPDATE intake_records SET id='wrong-key' WHERE id='z'").run();
      const history = db.prepare('SELECT * FROM __drizzle_migrations').all();
      const before = db.prepare('SELECT * FROM intake_records').all();
      const inspection = await agent.inspect();
      assert.equal(inspection.status, 'blocked');
      assert.ok(inspection.message.includes(scope));
      await assert.rejects(agent.install(), /intake-state-invalid/);
      assert.deepEqual(db.prepare('SELECT * FROM __drizzle_migrations').all(), history);
      assert.deepEqual(db.prepare('SELECT * FROM intake_records').all(), before);
      db.prepare("UPDATE intake_records SET id='z' WHERE id='wrong-key'").run();
      db.prepare("UPDATE dispatch_records SET id='wrong-key' WHERE id='z'").run();
      const damaged = db.prepare('SELECT * FROM dispatch_records').all();
      assert.equal((await agent.inspect()).code, 'dispatch-state-invalid');
      await assert.rejects(agent.install(), /dispatch-state-invalid.*same-scope/);
      assert.deepEqual(db.prepare('SELECT * FROM __drizzle_migrations').all(), history);
      assert.deepEqual(db.prepare('SELECT * FROM dispatch_records').all(), damaged);
      db.prepare("UPDATE dispatch_records SET id='z' WHERE id='wrong-key'").run();
      await agent.install();
      assert.deepEqual(await agent.readIntake(scope), { ...header, records: entries });
      assert.deepEqual(await agent.readDispatch(scope), { ...dispatch, records: saved });
      assert.equal(
        db
          .prepare(
            'SELECT thread_id FROM dispatch_records WHERE scope=? AND issue_key=? AND retry_after<=?',
          )
          .get(scope, 'issue', 0)?.thread_id,
        'thread',
      );
      assert.equal(
        db
          .prepare(
            "SELECT json_type(data,'$.retirement.at') AS extracted FROM dispatch_records WHERE id='z'",
          )
          .get()?.extracted,
        null,
      );
      assert.equal(
        db
          .prepare(
            'SELECT issue_node_id FROM intake_records WHERE scope=? AND assignment_node_id=?',
          )
          .get(scope, entries[0]!.assignment.nodeId)?.issue_node_id,
        entries[0]!.issue.nodeId,
      );
      // Reimport in a different physical order. The positions own the order after reopening.
      db.exec('UPDATE dispatch_records SET rowid = -rowid');
      assert.deepEqual(await bind(root, 'receiver').agent.readDispatch(scope), {
        ...dispatch,
        records: saved,
      });
      assert.equal((await agent.install()).status, 'unchanged');
    } finally {
      db.close();
    }
  });

  it('should upgrade local operations without changing enrollment ownership or pending receipts', async () => {
    const oldSchemas = join(root, 'batch-two');
    for (const chain of ['migrations', 'installation-migrations'])
      for (const name of await readdir(join(schemaRoot, chain)))
        if (name < '20261129220855')
          await cp(join(schemaRoot, chain, name), join(oldSchemas, chain, name), {
            recursive: true,
          });
    const prior = bind(root, 'receiver', oldSchemas);
    await prior.agent.install();
    await prior.installation.install();
    const pair = bind(root, 'receiver');
    const a = new DatabaseSync(join(root, 'agents/receiver.sqlite'));
    const shared = new DatabaseSync(join(root, 'instance/agent-system.sqlite'));
    const identity = {
      version: 1,
      instanceId: 'first',
      displayName: 'laptop',
      retiredInstanceIds: ['earlier'],
    };
    const pending = {
      owner: 'owner',
      threadId: 'thread',
      digest: 'digest',
      kind: 'move',
      beforeIds: [],
      sectionId: 'dest',
    };
    const enrollment = {
      instanceId: 'first',
      timezone: 'UTC',
      enrollment: {
        agentId: 'receiver',
        scope: 'scope',
        runtime: 'openclaw',
        id: 'job',
        startedAt: 0,
      },
    };
    const source = { turnId: 'turn', inputId: 'input' };
    const implementation = {
      id: 'a'.repeat(64),
      target: 'issue',
      repositoryId: 'repo',
      subjectId: 'subject',
      scope: 'local' as const,
      checkout: { path: '/work', revision: 'rev', dirty: false },
      authorization: source,
      scopeSource: source,
      caller: source,
    };
    const retirement = {
      digest: 'retire',
      at: 1.5,
      archived: true as const,
      source: 'chat',
      ...source,
    };
    try {
      shared
        .prepare('INSERT INTO instances (id,value) VALUES (?,?)')
        .run('wrong', JSON.stringify(identity));
      shared
        .prepare('INSERT INTO sidebar_placements (scope,value) VALUES (?,?)')
        .run(
          'sidebar',
          JSON.stringify({ version: 1, name: 'Sidebar', sectionId: 'group', pending }),
        );
      a.prepare('INSERT INTO pickup_enrollments (runtime,scope,value) VALUES (?,?,?)').run(
        'codex',
        'scope',
        JSON.stringify(enrollment),
      );
      const insert = a.prepare('INSERT INTO direct_entries (kind,scope,id,value) VALUES (?,?,?,?)');
      insert.run('implementation', 'scope', implementation.id, JSON.stringify(implementation));
      insert.run('native-retirement', 'scope', retirement.digest, JSON.stringify(retirement));
      const checkDirectEntries = async (column: 'value' | 'data') => {
        for (const [kind, id, key, damage] of [
          ['implementation', implementation.id, 'checkout', `json_remove(${column}, '$.checkout')`],
          [
            'implementation',
            implementation.id,
            'checkout.revision',
            `json_remove(${column}, '$.checkout.revision')`,
          ],
          ['native-retirement', retirement.digest, 'source', `json_remove(${column}, '$.source')`],
          ['native-retirement', retirement.digest, 'source', `json_set(${column}, '$.source', '')`],
        ] as const) {
          const get = () =>
            a.prepare(`SELECT ${column} AS payload FROM direct_entries WHERE id=?`).get(id)!
              .payload;
          const original = get();
          assert(typeof original === 'string');
          const history = a.prepare('SELECT * FROM __drizzle_migrations').all();
          a.prepare(`UPDATE direct_entries SET ${column}=${damage} WHERE id=?`).run(id);
          const damaged = get();
          const finding = await pair.agent.inspect();
          assert.equal(finding.status, 'blocked');
          const diagnostic = new RegExp('scope=scope, kind=' + kind + ', id=' + id + '.*' + key);
          assert.match(finding.message, diagnostic);
          await assert.rejects(pair.agent.install(), diagnostic);
          assert.equal(get(), damaged);
          assert.deepEqual(a.prepare('SELECT * FROM __drizzle_migrations').all(), history);
          a.prepare(`UPDATE direct_entries SET ${column}=? WHERE id=?`).run(original, id);
        }
      };
      await checkDirectEntries('value');
      for (const [db, store] of [
        [a, pair.agent],
        [shared, pair.installation],
      ] as const) {
        const history = db.prepare('SELECT * FROM __drizzle_migrations').all();
        const schema = db.prepare('SELECT * FROM sqlite_schema ORDER BY name').all();
        await assert.rejects(
          store.install(),
          (error: unknown) =>
            error instanceof Error &&
            error.cause instanceof Error &&
            /payload_invalid/.test(error.cause.message),
        );
        assert.deepEqual(db.prepare('SELECT * FROM __drizzle_migrations').all(), history);
        assert.deepEqual(db.prepare('SELECT * FROM sqlite_schema ORDER BY name').all(), schema);
      }
      a.exec("UPDATE pickup_enrollments SET runtime='openclaw'");
      shared.exec("UPDATE instances SET id='first'");
      assert.equal((await pair.agent.install()).status, 'updated');
      assert.equal((await pair.installation.install()).status, 'updated');
      await checkDirectEntries('data');
      assert.deepEqual(await pair.agent.readDirectEntries('scope', 'implementation'), [
        implementation,
      ]);
      assert.deepEqual(await pair.agent.readDirectEntries('scope', 'native-retirement'), [
        retirement,
      ]);
      const conflictingReceipts = [retirement, { ...retirement, digest: 'second' }];
      await pair.agent.saveDirectEntries('scope', 'native-retirement', conflictingReceipts, [
        retirement,
      ]);
      await assert.rejects(
        pair.agent.install(),
        /scope=scope, kind=native-retirement, id=second.*maximum 1/,
      );
      assert.deepEqual(
        await pair.agent.readDirectEntries('scope', 'native-retirement'),
        conflictingReceipts,
      );
      await pair.agent.saveDirectEntries(
        'scope',
        'native-retirement',
        [retirement],
        conflictingReceipts,
      );
      await pair.agent.saveDirectEntries(
        'scope',
        'implementation',
        [{ ...implementation, target: 'new' }],
        [implementation],
      );
      await assert.rejects(
        pair.agent.saveDirectEntries('scope', 'implementation', [], [implementation]),
        /entry-conflict/,
      );
      assert.equal(
        a
          .prepare('SELECT implementation_target FROM direct_entries WHERE id=?')
          .get(implementation.id)?.implementation_target,
        'new',
      );
      const [pickup] = (
        await pair.agent.read({ pickupEnrollments: { runtime: 'openclaw', scope: 'scope' } })
      ).pickupEnrollments;
      assert.deepEqual(pickup, {
        runtime: 'openclaw',
        scope: 'scope',
        instanceId: 'first',
        timezone: 'UTC',
        nativeId: null,
        enrollmentId: 'job',
        startedAt: 0,
        data: { enrollment: { agentId: 'receiver' } },
      });
      const rows = await pair.installation.read({ instances: {}, sidebarPlacements: {} });
      assert.deepEqual(rows.instances, [
        {
          id: 'first',
          displayName: 'laptop',
          data: { version: 1, retiredInstanceIds: ['earlier'] },
        },
      ]);
      assert.deepEqual(rows.sidebarPlacements, [
        { scope: 'sidebar', name: 'Sidebar', sectionId: 'group', data: { version: 1, pending } },
      ]);
      assert.equal((await pair.agent.install()).status, 'unchanged');
      assert.equal((await pair.installation.install()).status, 'unchanged');
    } finally {
      a.close();
      shared.close();
    }
  });

  it('should preserve reset custody, child order and claim recovery across the upgrade', async () => {
    const priorSchemas = join(root, 'batch-three');
    for (const chain of ['migrations', 'installation-migrations'])
      for (const name of await readdir(join(schemaRoot, chain))) {
        if (name < '20261129233106')
          await cp(join(schemaRoot, chain, name), join(priorSchemas, chain, name), {
            recursive: true,
          });
      }
    const prior = bind(root, 'receiver', priorSchemas),
      current = bind(root, 'receiver');
    await prior.agent.install();
    await prior.installation.install();
    const record: NotificationResetRecord = {
      version: 1,
      id: 'reset',
      runtime: 'openclaw',
      agentId: 'receiver',
      workspace: '/work',
      scope: 'scope',
      purge: true,
      fresh: false,
      createdAt: 0,
      baselineAt: 0,
      phase: 'purge',
      automation: 'schedule',
      inventory: 'inventory',
      resources: [
        {
          id: 'z',
          kind: 'chat',
          state: 'attempted',
          description: 'first',
          identity: 'thread',
          custody: 'receipt',
          details: ['keep'],
        },
        {
          id: 'a',
          kind: 'worktree',
          state: 'preserved',
          description: 'second',
          identity: 'checkout',
          details: [],
        },
      ],
    };
    const claim = {
      instanceId: '79eb8e2a-c567-4f4b-a7f2-a080cb7ea694',
      firstPass: 'first',
      attempted: true,
      commentId: 42,
      winnerId: 43,
      cleanupPending: false,
      cleaned: false,
      nativeReceipt: 'receipt',
      recovery: { id: 'recover', predecessorReceipt: 'prior' },
    };
    const db = new DatabaseSync(join(root, 'agents/receiver.sqlite')),
      shared = new DatabaseSync(join(root, 'instance/agent-system.sqlite'));
    const store = new NotificationResetStore(record.scope, current.agent);
    try {
      db.prepare('INSERT INTO notification_resets(scope,value) VALUES (?,?)').run(
        record.scope,
        JSON.stringify(record),
      );
      shared
        .prepare('INSERT INTO assignment_claims(id,value) VALUES (?,?)')
        .run(automationHash('claim'), JSON.stringify(claim));
      db.exec("UPDATE notification_resets SET value=json_remove(value,'$.resources[0].identity')");
      const history = db.prepare('SELECT * FROM __drizzle_migrations').all();
      await assert.rejects(
        current.agent.install(),
        /invalid legacy notification_resets.*scope=scope/,
      );
      assert.deepEqual(db.prepare('SELECT * FROM __drizzle_migrations').all(), history);
      assert.equal(
        JSON.parse(String(db.prepare('SELECT value FROM notification_resets').get()!.value))
          .resources.length,
        2,
      );
      db.prepare('UPDATE notification_resets SET value=?').run(JSON.stringify(record));
      await current.agent.install();
      await current.installation.install();
      assert.deepEqual(await store.read(), record);
      assert.deepEqual(
        db
          .prepare('SELECT resource_id FROM notification_reset_resources ORDER BY position')
          .all()
          .map((r) => r.resource_id),
        ['z', 'a'],
      );
      assert.equal(
        db.prepare("SELECT json_type(data,'$.resources') AS nested FROM notification_resets").get()!
          .nested,
        null,
      );
      assert.deepEqual(
        (await current.installation.read({ assignmentClaims: {} })).assignmentClaims.map(
          claimValue,
        ),
        [claim],
      );
      // Shrinking the inventory and removing the reset must release only its own custody.
      await store.exclusive(async (saved, save) => {
        saved!.resources = saved!.resources.slice(1);
        await save(saved!);
      });
      assert.deepEqual((await store.read())!.resources, record.resources.slice(1));
      await store.exclusive(async (_record, _save, remove) => remove());
      assert.equal(
        db.prepare('SELECT count(*) AS count FROM notification_reset_resources').get()!.count,
        0,
      );
    } finally {
      db.close();
      shared.close();
    }
  });

  it('should refuse to initialize another agent through a linked database', async () => {
    await bind(root, 'first').agent.install();
    await symlink(join(root, 'agents/first.sqlite'), join(root, 'agents/second.sqlite'));
    await assert.rejects(bind(root, 'second').agent.install(), { code: 'ELOOP' });
  });
});
