import NotificationResetStore, {
  type NotificationResetRecord,
} from '../agent/notification-reset-state.ts';
import { claimValue } from '../agent/storage/recovery-rows.ts';
import { automationHash } from '../agent/automation-hash.ts';
import {
  dispatchRecordValue,
  dispatchStateRow,
  dispatchStateValue,
} from '../agent/storage/journal-rows.ts';
import assert from 'node:assert/strict';
import AutomationThreads from '../agent/automations/automation-threads.ts';
import { cp, mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { mock } from 'node:test';
import { drizzle } from 'drizzle-orm/node-sqlite';
import { migrateSync } from 'drizzle-orm/sqlite-core';
import { readMigrationFiles } from 'drizzle-orm/migrator';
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

// Seed old databases from their SQL, without running current row readers against old columns.
async function seedPrior(root: string, schemas: string, chain: string) {
  const [directory, filename] =
    chain === 'migrations'
      ? (['agents', 'receiver.sqlite'] as const)
      : (['instance', 'agent-system.sqlite'] as const);
  await mkdir(join(root, directory), { mode: 0o700 });
  const path = join(root, directory, filename);
  await writeFile(path, '', { mode: 0o600 });
  using client = new DatabaseSync(path);
  migrateSync(
    readMigrationFiles({ migrationsFolder: join(schemas, chain) }),
    drizzle({ client })._.session,
  );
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

  it('should carry an unresolved removal across the checkout custody upgrade', async () => {
    const prior = join(root, 'prior');
    const baselineName = '20261130174450_sqlite_v1';
    await cp(
      join(schemaRoot, 'migrations', baselineName),
      join(prior, 'migrations', baselineName),
      { recursive: true },
    );
    await seedPrior(root, prior, 'migrations');
    const scope = 'issue-scope';
    const path = '/fixture/checkout';
    const id = 'a'.repeat(64);
    const record = { id, worktree: path, retirement: { worktreeRemovalAttemptedAt: 37 } };
    using db = new DatabaseSync(join(root, 'agents/receiver.sqlite'));
    db.prepare('INSERT INTO dispatch_state(scope,data) VALUES (?,?)').run(
      scope,
      JSON.stringify({ scope, version: 4 }),
    );
    db.prepare('INSERT INTO dispatch_records(scope,id,data) VALUES (?,?,?)').run(
      scope,
      id,
      JSON.stringify(record),
    );
    const { agent, installation } = bind(root, 'receiver');
    await installation.install();
    await agent.install();
    const row = db
      .prepare(
        'SELECT owner_key AS owner, operation_kind AS kind FROM checkout_claims WHERE checkout_path=?',
      )
      .get(path);
    assert.equal(row?.owner, JSON.stringify([scope, id, 37]));
    assert.equal(row?.kind, 'remove');
    await assert.rejects(
      agent.claimCheckoutPreparation(path, 'contender'),
      /worktree-custody-pending/,
    );
    assert.equal((await agent.install()).status, 'unchanged');
    assert.deepEqual(
      db
        .prepare(
          'SELECT owner_key AS owner, operation_kind AS kind FROM checkout_claims WHERE checkout_path=?',
        )
        .get(path),
      row,
    );
    assert.equal((await agent.inspect()).status, 'healthy');

    // A second agent on the same installation must honor the upgraded claim too.
    const peer = bind(root, 'peer');
    await peer.installation.install();
    await peer.agent.install();
    await peer.agent.claimCheckoutPreparation(join(root, 'elsewhere'), 'unrelated');
    await assert.rejects(
      peer.agent.claimCheckoutPreparation(path, 'contender'),
      /worktree-custody-pending/,
    );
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
      await seedPrior(root, prior, chain);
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

  it('should recheck the installation journal before saving a launcher verified by binding', async () => {
    const { installation } = bind(root, 'receiver');
    const record = { path: '/bin/original', sha256: 'a'.repeat(64) };
    assert.equal(await installation.readCodexLauncher(), undefined);
    await installation.saveCodexLauncher(record);
    assert.deepEqual(await installation.readCodexLauncher(), record);
    await installation.install();
    assert.deepEqual(await installation.readCodexLauncher(), record);

    using db = new DatabaseSync(join(root, 'instance', 'agent-system.sqlite'));
    db.prepare('UPDATE __drizzle_migrations SET name = ?').run('unpackaged');
    const unknown = { code: 'agent-system-storage-unknown-migration' };
    await assert.rejects(
      installation.saveCodexLauncher({ ...record, path: '/bin/replacement' }),
      unknown,
    );
    await assert.rejects(installation.readCodexLauncher(), unknown);
    assert.equal(
      db.prepare('SELECT launcher_path AS path FROM codex_launchers').get()?.path,
      record.path,
    );
  });

  it('should migrate shared checkout owners without changing retained task data', async () => {
    const { agent } = bind(root, 'owner');
    await mkdir(join(root, 'agents'), { mode: 0o700 });
    const path = join(root, 'agents/owner.sqlite');
    await writeFile(path, '', { mode: 0o600 });
    const tasks = [
      { id: 'a', worktree: '/shared/é', request: { cwd: '/shared/é', key: 'openclaw' } },
      { id: 'b', worktree: '/shared/é', receiptThreadId: 'codex' },
      { id: 'c' },
    ];
    {
      using db = new DatabaseSync(path);
      const migrations = readMigrationFiles({ migrationsFolder: join(schemaRoot, 'migrations') });
      const boundary = migrations.findIndex((m) => m.name?.endsWith('_dispatch_worktree'));
      assert.ok(boundary > 0);
      migrateSync(migrations.slice(0, boundary), drizzle({ client: db })._.session);
      db.prepare('INSERT INTO dispatch_state(scope,data) VALUES (?,?)').run(
        'scope',
        '{"scope":"scope","version":1}',
      );
      const insert = db.prepare(
        'INSERT INTO dispatch_records(scope,id,position,data) VALUES (?,?,?,?)',
      );
      tasks.forEach((task, position) =>
        insert.run('scope', task.id, position, JSON.stringify(task)),
      );
    }
    await agent.install();
    await agent.install();
    const { dispatchRecords } = await agent.read({ dispatchRecords: { scope: 'scope' } });
    const rows = dispatchRecords.sort((a, b) => a.position - b.position);
    assert.deepEqual(
      rows.map((row) => row.worktree),
      ['/shared/é', '/shared/é', null],
    );
    assert.ok(rows.every((row) => !Object.hasOwn(row.data, 'worktree')));
    assert.equal(rows[0]!.requestKey, 'openclaw');
    assert.equal(rows[1]!.receiptThreadId, 'codex');
    assert.deepEqual(rows.map(dispatchRecordValue), tasks);
  });

  it('should read one schema snapshot when another connection commits the first migration', async () => {
    const { agent } = bind(root, 'owner');
    const directory = join(root, 'agents');
    await mkdir(directory, { mode: 0o700 });
    const path = join(directory, 'owner.sqlite');
    await writeFile(path, '', { mode: 0o600 });
    {
      using setup = new DatabaseSync(path);
      setup.exec('PRAGMA journal_mode = WAL');
    }
    const migrations = readMigrationFiles({ migrationsFolder: join(schemaRoot, 'migrations') });
    // Commit after Install sees no journal, before it checks for existing schema objects.
    const get = StatementSync.prototype.get;
    let committed = false;
    const hook = mock.method(
      StatementSync.prototype,
      'get',
      function (this: StatementSync, ...args: Parameters<typeof get>) {
        const row = get.apply(this, args);
        if (!committed && args.includes('__drizzle_migrations') && !row) {
          committed = true;
          using writer = new DatabaseSync(path);
          migrateSync(migrations, drizzle({ client: writer })._.session);
        }
        return row;
      },
    );
    try {
      assert.equal((await agent.install()).status, 'unchanged');
      assert.equal(committed, true);
      assert.equal((await agent.inspect()).status, 'healthy');
    } finally {
      hook.mock.restore();
    }
  });

  it('should apply forward drizzle migrations and reject reordered current history', async () => {
    const { agent } = bind(root, 'owner');
    await agent.install();
    const draft = sampleDraft();
    await agent.saveReplies('chat', new Map(), [draft], [], false);
    const schema = join(root, 'next-schema');
    await cp(join(schemaRoot, 'migrations'), join(schema, 'migrations'), { recursive: true });
    const next = join(schema, 'migrations', '20990101000000_forward');
    await mkdir(next);
    await writeFile(join(next, 'migration.sql'), 'CREATE TABLE representative (id INTEGER);');
    const updated = bind(root, 'owner', schema).agent;
    assert.equal((await updated.inspect()).code, 'agent-storage-migrations-pending');
    const installs = await Promise.all([updated.install(), updated.install()]);
    assert.deepEqual(installs.map(({ status }) => status).sort(), ['unchanged', 'updated']);
    assert.equal((await updated.install()).status, 'unchanged');
    assert.deepEqual(await updated.readReplies('chat'), [draft]);
    using db = new DatabaseSync(join(root, 'agents/owner.sqlite'));
    assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='representative'").get());
    db.exec('UPDATE __drizzle_migrations SET id = -id');
    const journal = () => db.prepare('SELECT * FROM __drizzle_migrations ORDER BY id').all();
    const reordered = journal();
    const code = 'agent-storage-migration-order-mismatch';
    assert.equal((await updated.inspect()).code, code);
    await assert.rejects(updated.install(), { code });
    assert.deepEqual(journal(), reordered);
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

  it('should merge overlapping caller and owner matches once in journal order', async () => {
    const { agent } = bind(root, 'emori');
    await agent.install();
    const scope = 'one';
    using db = new DatabaseSync(join(root, 'agents/emori.sqlite'));
    db.prepare('INSERT INTO dispatch_state(scope,data) VALUES (?,?)').run(
      scope,
      JSON.stringify({ scope, version: 4 }),
    );
    const insert = db.prepare(
      'INSERT INTO dispatch_records(scope,id,position,issue_key,thread_id,receipt_thread_id,data) VALUES (?,?,?,?,?,?,?)',
    );
    insert.run(scope, 'last', 8, 'issue', 'caller', 'caller', '{"id":"last"}');
    insert.run(scope, 'first', 2, 'issue', null, 'caller', '{"id":"first"}');
    insert.run(scope, 'other', 4, 'other', 'other', null, 'invalid');
    const owners = await agent.readOwnerSnapshot(scope, {
      threadId: 'caller',
      alternate: 'receiptThreadId',
    });
    const issue = await agent.readIssueOwners(scope, 'last');
    for (const result of [owners, issue])
      assert.deepEqual(
        result?.records.map((record) => record.id),
        ['first', 'last'],
      );
    await agent.changeDispatchRecord(scope, scope, 'last', 'caller', ({ records }) => {
      assert.deepEqual(
        records.map((record) => record.id),
        ['last'],
      );
      return records[0]!;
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

  it('should identify and preserve agent registrations without headers', async () => {
    const { agent } = bind(root, 'owner');
    await agent.install();
    using db = new DatabaseSync(join(root, 'agents/owner.sqlite'));
    db.prepare(
      'INSERT INTO automation_registrations(scope,id,data,is_removed,position) VALUES (?,?,?,0,0)',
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
  });

  it('should diagnose unreadable thread records without losing their scope or key', async () => {
    const id = 'reader',
      { agent } = bind(root, id);
    await agent.install();
    const db = new DatabaseSync(join(root, 'agents', id + '.sqlite'));
    const scope = 'project';
    try {
      const insert = db.prepare(
        "INSERT INTO automation_threads(scope,thread_key,phase,data) VALUES(?,?,?,'{}')",
      );
      insert.run(scope, 'new', 'creating');
      insert.run(scope, 'saved', 'ready');
      async function checkBlocked() {
        const before = db.prepare('SELECT * FROM automation_threads ORDER BY thread_key').all();
        const finding = await agent.inspect();
        assert.equal(finding.code, 'automation-thread-ownership-invalid');
        assert.match(finding.message, /scope=project, key=saved/);
        await assert.rejects(agent.install(), { code: 'automation-thread-ownership-invalid' });
        assert.deepEqual(
          db.prepare('SELECT * FROM automation_threads ORDER BY thread_key').all(),
          before,
        );
      }
      await checkBlocked();
      db.exec(`UPDATE automation_threads SET native_thread_id='thread' WHERE thread_key='saved'`);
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
        "UPDATE automation_threads SET phase='materializing',native_thread_id=NULL WHERE thread_key='saved'",
      );
      await checkBlocked();
    } finally {
      db.close();
    }
  });

  it('should roll back invalid upgrades and preserve both databases on retry', async () => {
    const prior = join(root, 'prior');
    for (const chain of ['migrations', 'installation-migrations']) {
      for (const name of (await readdir(join(schemaRoot, chain))).sort()) {
        if (name.endsWith('_integrity')) break;
        await cp(join(schemaRoot, chain, name), join(prior, chain, name), { recursive: true });
      }
      await seedPrior(root, prior, chain);
    }
    const current = bind(root, 'receiver');
    const sharedPath = join(root, 'instance/agent-system.sqlite');
    const agentPath = join(root, 'agents/receiver.sqlite');
    {
      using shared = new DatabaseSync(sharedPath);
      shared.exec(`
        INSERT INTO instances VALUES ('a','first','{}'), ('b','duplicate','{}');
        INSERT INTO codex_launchers VALUES ('launcher','/bin/tool','hash');
        INSERT INTO google_activations VALUES ('home','{"generation":"old"}');
        INSERT INTO checkout_custody VALUES ('path','receiver','owner','remove');
        INSERT INTO codex_schedule_owners VALUES ('scope',NULL,7);
      `);
      using agent = new DatabaseSync(agentPath);
      agent.exec(`
        INSERT INTO checkout_claims VALUES ('path','owner','remove');
        INSERT INTO publication_destinations VALUES ('dest','attempt','owner');
        INSERT INTO direct_entries (scope,kind,id,implementation_target,repository_id,subject_id,data)
          VALUES ('scope','implementation','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','issue','repo','subject',
            '{"scope":"local","checkout":{"path":"/work","revision":"rev","dirty":false},
              "authorization":{"turnId":"turn","inputId":"input"},"scopeSource":{"turnId":"turn","inputId":"input"},
              "caller":{"turnId":"turn","inputId":"input"}}');
        INSERT INTO direct_entries (scope,kind,id,attempted_at,archived,data)
          VALUES ('scope','native-retirement','retire',42.5,1,'{"source":"chat","turnId":"turn","inputId":"input"}');
        INSERT INTO reply_drafts (scope,id,turn_id,input_id,author_login,author_node_id,attempted,receipt_node_id,data)
          VALUES ('scope','draft','turn','input','author','node',1,'receipt','{"privateText":"café"}');
      `);
    }
    for (const [store, path, repair, tables] of [
      [
        current.installation,
        sharedPath,
        "DELETE FROM instances WHERE id='b'",
        [
          'instances',
          'codex_launchers',
          'google_activations',
          'checkout_custody',
          'codex_schedule_owners',
        ],
      ],
      [
        current.agent,
        agentPath,
        'UPDATE reply_drafts SET receipt_database_id=42',
        ['checkout_claims', 'publication_destinations', 'reply_drafts', 'direct_entries'],
      ],
    ] as const) {
      function snapshot(renamed = false) {
        using db = new DatabaseSync(path);
        const names: Record<string, string> = {
          instances: 'installation_identity',
          checkout_custody: 'checkout_owners',
          publication_destinations: 'publication_claims',
          direct_entries: 'direct_operations',
        };
        const columns: Record<string, Record<string, string>> = {
          instances: { id: 'instance_id' },
          checkout_custody: {
            path: 'checkout_path',
            agent: 'agent_id',
            owner: 'owner_key',
            kind: 'operation_kind',
          },
          codex_launchers: { path: 'launcher_path' },
          google_activations: { home: 'gog_home', value: 'receipt' },
          checkout_claims: { path: 'checkout_path', owner: 'owner_key', kind: 'operation_kind' },
          publication_destinations: {
            destination: 'destination_key',
            attempt: 'attempt_id',
            owner: 'owner_key',
          },
          direct_entries: {
            implementation_target: 'implementation_target_url',
            repository_id: 'repository_node_id',
            subject_id: 'subject_node_id',
            archived: 'is_archived',
          },
        };
        return tables.map((table) => {
          const name = renamed ? (names[table] ?? table) : table;
          const rows = db.prepare('SELECT * FROM ' + name + ' ORDER BY rowid').all();
          return rows.map((row) =>
            Object.fromEntries(
              Object.entries(row).map(([key, value]) => [
                renamed ? key : (columns[table]?.[key] ?? key),
                value,
              ]),
            ),
          );
        });
      }
      const before = snapshot();
      await assert.rejects(store.install(), /constraint|failed query/i);
      assert.deepEqual(snapshot(), before);
      assert.match((await store.inspect()).code, /migrations-pending/);
      {
        using db = new DatabaseSync(path);
        db.exec(repair);
      }
      const repaired = snapshot();
      assert.equal((await store.install()).status, 'updated');
      assert.deepEqual(snapshot(true), repaired);
      assert.equal((await store.install()).status, 'unchanged');
    }
  });

  it('should enforce exclusive keys and reject ambiguous identities and partial receipts', async () => {
    const pair = bind(root, 'receiver');
    await pair.agent.install();
    await pair.installation.install();
    using agent = new DatabaseSync(join(root, 'agents/receiver.sqlite'));
    using shared = new DatabaseSync(join(root, 'instance/agent-system.sqlite'));
    for (const [db, statement] of [
      [shared, "INSERT INTO checkout_owners VALUES (NULL,'agent','owner','prepare')"],
      [shared, "INSERT INTO codex_launchers VALUES (NULL,'path','digest')"],
      [shared, "INSERT INTO google_activations VALUES (NULL,'{}')"],
      [shared, "INSERT INTO codex_schedule_owners VALUES (NULL,'agent',1)"],
      [agent, "INSERT INTO checkout_claims VALUES (NULL,'owner','remove')"],
      [agent, "INSERT INTO publication_claims VALUES (NULL,'attempt','owner')"],
    ] as const)
      assert.throws(() => db.exec(statement), /NOT NULL/);
    shared.exec("INSERT INTO installation_identity VALUES ('a','first','{}')");
    assert.throws(
      () => shared.exec("INSERT INTO installation_identity VALUES ('b','second','{}')"),
      /UNIQUE/,
    );
    assert.throws(
      () => agent.exec("INSERT INTO checkout_claims VALUES ('path','owner','other')"),
      /CHECK/,
    );
    assert.throws(
      () =>
        agent.exec(`INSERT INTO reply_drafts
      (scope,id,turn_id,input_id,author_login,author_node_id,receipt_node_id,data)
      VALUES ('s','d','t','i','author','node','receipt','{}')`),
      /CHECK/,
    );
    assert.throws(
      () =>
        agent.exec(`INSERT INTO direct_operations
      (scope,kind,id,implementation_target_url,attempted_at,data)
      VALUES ('s','native-retirement','r','issue',1,'{}')`),
      /CHECK/,
    );
  });

  it('should preserve current enrollment ownership and pending receipts during install', async () => {
    const pair = bind(root, 'receiver');
    await pair.agent.install();
    await pair.installation.install();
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
        .prepare(
          'INSERT INTO installation_identity (instance_id, display_name, data) VALUES (?, ?, ?)',
        )
        .run(
          identity.instanceId,
          identity.displayName,
          JSON.stringify({
            version: identity.version,
            retiredInstanceIds: identity.retiredInstanceIds,
          }),
        );
      shared
        .prepare(
          'INSERT INTO codex_sidebar_placements (scope, section_name, section_id, data) VALUES (?,?,?,?)',
        )
        .run('sidebar', 'Sidebar', 'group', JSON.stringify({ version: 1, pending }));
      a.prepare(
        `INSERT INTO issue_pickup_enrollments
        (runtime, scope, enrollment_id, instance_id, timezone, started_at, data) VALUES (?,?,?,?,?,?,?)`,
      ).run(
        'openclaw',
        'scope',
        enrollment.enrollment.id,
        enrollment.instanceId,
        enrollment.timezone,
        enrollment.enrollment.startedAt,
        JSON.stringify({ enrollment: { agentId: enrollment.enrollment.agentId } }),
      );
      await pair.agent.saveDirectEntries('scope', 'implementation', [implementation], []);
      await pair.agent.saveDirectEntries('scope', 'native-retirement', [retirement], []);
      const checkDirectEntries = async () => {
        for (const [kind, id, key, damage] of [
          ['implementation', implementation.id, 'checkout', `json_remove(data, '$.checkout')`],
          [
            'implementation',
            implementation.id,
            'checkout.revision',
            `json_remove(data, '$.checkout.revision')`,
          ],
          ['native-retirement', retirement.digest, 'source', `json_remove(data, '$.source')`],
          ['native-retirement', retirement.digest, 'source', `json_set(data, '$.source', '')`],
        ] as const) {
          const get = () =>
            a.prepare(`SELECT data AS payload FROM direct_operations WHERE id=?`).get(id)!.payload;
          const original = get();
          assert(typeof original === 'string');
          const history = a.prepare('SELECT * FROM __drizzle_migrations').all();
          a.prepare(`UPDATE direct_operations SET data=${damage} WHERE id=?`).run(id);
          const damaged = get();
          const finding = await pair.agent.inspect();
          assert.equal(finding.status, 'blocked');
          const diagnostic = new RegExp('scope=scope, kind=' + kind + ', id=' + id + '.*' + key);
          assert.match(finding.message, diagnostic);
          await assert.rejects(pair.agent.install(), diagnostic);
          assert.equal(get(), damaged);
          assert.deepEqual(a.prepare('SELECT * FROM __drizzle_migrations').all(), history);
          a.prepare(`UPDATE direct_operations SET data=? WHERE id=?`).run(original, id);
        }
      };
      await checkDirectEntries();
      assert.equal((await pair.agent.install()).status, 'unchanged');
      assert.equal((await pair.installation.install()).status, 'unchanged');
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
          .prepare('SELECT implementation_target_url FROM direct_operations WHERE id=?')
          .get(implementation.id)?.implementation_target_url,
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
    } finally {
      a.close();
      shared.close();
    }
  });

  it('should preserve reset custody, child order and claim recovery during install', async () => {
    const current = bind(root, 'receiver');
    await current.agent.install();
    await current.installation.install();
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
      await store.exclusive(async (_saved, save) => save(record));
      shared
        .prepare(
          `INSERT INTO assignment_claims
        (claim_key,instance_id,first_pass_id,attempted,comment_database_id,winner_comment_database_id,cleanup_pending,is_cleaned,data)
        VALUES (?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          automationHash('claim'),
          claim.instanceId,
          claim.firstPass,
          1,
          42,
          43,
          0,
          0,
          JSON.stringify({ nativeReceipt: claim.nativeReceipt, recovery: claim.recovery }),
        );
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
