import NotificationResetStore, {
  type NotificationResetRecord,
} from '../agent/notification-reset-state.ts';
import { claimValue } from '../agent/storage/recovery-rows.ts';
import { codexAutomationMarker } from '../agent/automations/codex-automation-plan.ts';
import { automationHash } from '../agent/automation-hash.ts';
import { dispatchStateRow, dispatchStateValue } from '../agent/storage/journal-rows.ts';
import assert from 'node:assert/strict';
import AutomationThreads from '../agent/automations/automation-threads.ts';
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
import { seedPilotJournal } from './sqlite-agent-fixture.ts';
import { sqlitePilotHistory, sqlitePilotTag } from '../agent/storage/sqlite-pilot-history.ts';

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

  it('should cut a paired final-pilot backup over without changing application data or schema', async () => {
    const source = bind(root, 'owner');
    await source.agent.install();
    await source.installation.install();
    const { scope, binding, definition } = scheduleFixture('owner', 'job');
    const schedule = {
      version: 1 as const,
      scope,
      binding,
      records: [{ id: 'job', nativeId: 'native-job', removed: false, definition }],
    };
    await source.agent.saveAutomationLedger('codex', schedule, { version: 1, scope, records: [] });
    await source.agent.saveReplies('chat', new Map(), [sampleDraft()], [], false);
    const launcher = { path: '/opt/agent-system', sha256: 'a'.repeat(64) };
    const receipt = {
      agentId: 'owner',
      account: 'agent@example.test',
      generation: '109aa7a7-91ed-4eef-8a7a-4dc5db0edbe5',
      fingerprint: 'b'.repeat(64),
      contents: 'c'.repeat(64),
    };
    {
      using agent = new DatabaseSync(join(root, 'agents/owner.sqlite'));
      using shared = new DatabaseSync(join(root, 'instance/agent-system.sqlite'));
      shared
        .prepare('INSERT INTO codex_launchers VALUES (?,?,?)')
        .run('launcher', launcher.path, launcher.sha256);
      shared
        .prepare('INSERT INTO google_activations VALUES (?,?)')
        .run('/gog-home', JSON.stringify(receipt));
      seedPilotJournal(agent, 'agent');
      seedPilotJournal(shared, 'installation');
    }
    const copy = join(root, 'copy');
    const restored = bind(copy, 'owner');
    await mkdir(join(copy, 'agents'), { recursive: true, mode: 0o700 });
    await mkdir(join(copy, 'instance'), { mode: 0o700 });
    for (const [role, before, after, filename] of [
      ['agent', source.agent, restored.agent, 'agents/owner.sqlite'],
      ['installation', source.installation, restored.installation, 'instance/agent-system.sqlite'],
    ] as const) {
      const path = join(copy, filename);
      await before.exportSnapshot(path);
      using db = new DatabaseSync(path, { readOnly: true });
      const schema = () => db.prepare('SELECT * FROM sqlite_schema ORDER BY name').all();
      const application = () =>
        db
          .prepare(
            "SELECT name FROM sqlite_schema WHERE type='table' AND name <> '__drizzle_migrations' ORDER BY name",
          )
          .all()
          .map(({ name }) => db.prepare('SELECT * FROM "' + name + '" ORDER BY rowid').all());
      const originalSchema = schema();
      const originalRows = application();
      assert.deepEqual(
        db
          .prepare('SELECT name,hash FROM __drizzle_migrations ORDER BY id')
          .all()
          .map((entry) => ({ ...entry })),
        sqlitePilotHistory[role],
      );
      assert.equal((await after.inspect()).code, (await after.inspect(true)).code);
      const attempts = await Promise.all([after.install(), after.install()]);
      assert.deepEqual(attempts.map(({ status }) => status).sort(), ['unchanged', 'updated']);
      assert.equal((await after.inspect()).status, 'healthy');
      assert.deepEqual(schema(), originalSchema);
      assert.deepEqual(application(), originalRows);
      assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
      assert.equal(
        db.prepare('SELECT count(*) AS count FROM __drizzle_migrations').get()?.count,
        1,
      );
    }
    assert.deepEqual(await restored.agent.readAutomationLedger(scope), schedule);
    assert.deepEqual(await restored.agent.readReplies('chat'), [sampleDraft()]);
    assert.deepEqual(await restored.installation.readCodexLauncher(), launcher);
    assert.deepEqual(
      (await restored.installation.read({ googleActivations: {} })).googleActivations,
      [{ home: '/gog-home', value: receipt }],
    );
  });

  it('should refuse older, reordered, and mismatching pilot backups before writing and allow a verified retry', async () => {
    const { installation } = bind(root, 'owner');
    await installation.install();
    const path = join(root, 'instance/agent-system.sqlite');
    using db = new DatabaseSync(path);
    const check = async (code: string) => {
      const before = await readFile(path);
      const inspected = await installation.inspect();
      assert.equal(inspected.code, code);
      await assert.rejects(installation.install(), { code });
      assert.deepEqual(await readFile(path), before);
      return inspected;
    };
    seedPilotJournal(db, 'installation', sqlitePilotHistory.installation.length - 2);
    const old = await check('agent-system-storage-pilot-recovery-required');
    assert.equal(old.storageMigration?.recoveryTag, sqlitePilotTag);
    assert.match(old.remediation ?? '', /install from sqlite-pilot-final/i);
    seedPilotJournal(db, 'installation');
    db.exec('UPDATE __drizzle_migrations SET id = -id');
    await check('agent-system-storage-migration-order-mismatch');
    seedPilotJournal(db, 'installation');
    db.exec("UPDATE __drizzle_migrations SET hash='wrong' WHERE id = 1");
    await check('agent-system-storage-checksum-mismatch');
    seedPilotJournal(db, 'installation');
    db.exec(
      'CREATE TRIGGER journal_write AFTER DELETE ON __drizzle_migrations BEGIN DELETE FROM codex_launchers; END',
    );
    await check('agent-system-storage-schema-mismatch');
    db.exec('DROP TRIGGER journal_write');
    assert.equal((await installation.install()).status, 'updated');
    assert.equal((await installation.install()).status, 'unchanged');
  });

  it('should apply forward drizzle migrations from the v1 baseline', async () => {
    const { agent } = bind(root, 'owner');
    await agent.install();
    const schema = join(root, 'next-schema');
    await cp(join(schemaRoot, 'migrations'), join(schema, 'migrations'), { recursive: true });
    const next = join(schema, 'migrations', '20990101000000_forward');
    await mkdir(next);
    await writeFile(join(next, 'migration.sql'), 'CREATE TABLE representative (id INTEGER);');
    const updated = bind(root, 'owner', schema).agent;
    assert.equal((await updated.inspect()).code, 'agent-storage-migrations-pending');
    assert.equal((await updated.install()).status, 'updated');
    assert.equal((await updated.install()).status, 'unchanged');
    using db = new DatabaseSync(join(root, 'agents/owner.sqlite'), { readOnly: true });
    assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='representative'").get());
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

  it('should preserve and identify agent registrations without headers before and after the upgrade', async () => {
    for (const id of ['pilot', 'current']) {
      await bind(root, id).agent.install();
      const { agent } = bind(root, id);
      const db = new DatabaseSync(join(root, 'agents', id + '.sqlite'));
      try {
        if (id === 'pilot') seedPilotJournal(db, 'agent');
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

  it('should diagnose unreadable thread records without losing their scope or key across schema versions', async () => {
    const id = 'reader',
      { agent } = bind(root, id);
    await agent.install();
    const db = new DatabaseSync(join(root, 'agents', id + '.sqlite'));
    const scope = 'project';
    try {
      seedPilotJournal(db, 'agent');
      const insert = db.prepare(
        "INSERT INTO automation_threads(scope,id,phase,data) VALUES(?,?,?,'{}')",
      );
      insert.run(scope, 'new', 'creating');
      insert.run(scope, 'saved', 'ready');
      async function checkBlocked() {
        const before = db.prepare('SELECT * FROM automation_threads ORDER BY id').all();
        const finding = await agent.inspect();
        assert.equal(finding.code, 'automation-thread-ownership-invalid');
        assert.match(finding.message, /scope=project, key=saved/);
        await assert.rejects(agent.install(), { code: 'automation-thread-ownership-invalid' });
        assert.deepEqual(db.prepare('SELECT * FROM automation_threads ORDER BY id').all(), before);
      }
      await checkBlocked();
      db.exec(`UPDATE automation_threads SET native_id='thread' WHERE id='saved'`);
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

  it('should upgrade local operations without changing enrollment ownership or pending receipts', async () => {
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
      seedPilotJournal(shared, 'installation');
      seedPilotJournal(a, 'agent');
      shared.prepare('INSERT INTO instances (id, display_name, data) VALUES (?, ?, ?)').run(
        identity.instanceId,
        identity.displayName,
        JSON.stringify({
          version: identity.version,
          retiredInstanceIds: identity.retiredInstanceIds,
        }),
      );
      shared
        .prepare('INSERT INTO sidebar_placements (scope, name, section_id, data) VALUES (?,?,?,?)')
        .run('sidebar', 'Sidebar', 'group', JSON.stringify({ version: 1, pending }));
      a.prepare(
        `INSERT INTO pickup_enrollments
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
            a.prepare(`SELECT data AS payload FROM direct_entries WHERE id=?`).get(id)!.payload;
          const original = get();
          assert(typeof original === 'string');
          const history = a.prepare('SELECT * FROM __drizzle_migrations').all();
          a.prepare(`UPDATE direct_entries SET data=${damage} WHERE id=?`).run(id);
          const damaged = get();
          const finding = await pair.agent.inspect();
          assert.equal(finding.status, 'blocked');
          const diagnostic = new RegExp('scope=scope, kind=' + kind + ', id=' + id + '.*' + key);
          assert.match(finding.message, diagnostic);
          await assert.rejects(pair.agent.install(), diagnostic);
          assert.equal(get(), damaged);
          assert.deepEqual(a.prepare('SELECT * FROM __drizzle_migrations').all(), history);
          a.prepare(`UPDATE direct_entries SET data=? WHERE id=?`).run(original, id);
        }
      };
      await checkDirectEntries();
      assert.equal((await pair.agent.install()).status, 'updated');
      assert.equal((await pair.installation.install()).status, 'updated');
      await checkDirectEntries();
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
      seedPilotJournal(db, 'agent');
      seedPilotJournal(shared, 'installation');
      await store.exclusive(async (_saved, save) => save(record));
      shared
        .prepare(
          `INSERT INTO assignment_claims
        (id,instance_id,first_pass,attempted,comment_id,winner_id,cleanup_pending,cleaned,data)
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
