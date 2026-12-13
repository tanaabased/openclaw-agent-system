import { sqliteDispatchPersistence } from '../agent/storage/dispatch-backend.ts';
import { bindIntakeStore } from '../agent/storage/backend.ts';
import { bindSqliteStorage } from '../agent/storage/agent-database.ts';
import sqliteAgentFixture from './sqlite-agent-fixture.ts';
import notificationResetPickup from '../agent/notification-reset-pickup.ts';
import selectionFixture from './issue-pickup-selection-fixture.ts';
import { notificationResetDiagnostic } from '../agent/notification-reset-diagnostic.ts';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import resetNotifications, {
  previewNotificationReset,
  type NotificationResetAdapter,
  type NotificationResetSnapshot,
} from '../agent/notification-reset.ts';
import NotificationResetStore, {
  assertNotificationManagement,
} from '../agent/notification-reset-state.ts';
import CodexDispatchStore from '../agent/tasks/dispatch/codex-dispatch-state.ts';
import waitForCodexWorktreeRemoval from '../agent/tasks/retirement/codex-worktree-removal.ts';
import IntakeRecordStore from '../channels/github/intake/record-store.ts';

describe('agent/notification reset recovery', () => {
  let sqlite: Awaited<ReturnType<typeof sqliteAgentFixture>>;
  let root: string;
  let store: NotificationResetStore;
  let events: string[];
  let snapshot: NotificationResetSnapshot;
  let adapter: NotificationResetAdapter;
  const scope = 'a'.repeat(64);
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'notification-reset-'));
    sqlite = await sqliteAgentFixture(root, 'tester');
    store = new NotificationResetStore(scope, sqlite.agent);
    events = [];
    snapshot = {
      runtime: 'codex',
      agentId: 'tester',
      workspace: '/workspace',
      scope,
      automation: '{"status":"ACTIVE"}',
      inventory: '{"records":[]}',
      resources: [],
    };
    adapter = {
      fence: (run) => run(),
      snapshot: async () => structuredClone(snapshot),
      pause: async () => {
        events.push('pause');
        return { status: 'done' };
      },
      idle: async () => {
        events.push('idle');
        return { status: 'done' };
      },
      clear: async () => {
        events.push('clear');
      },
      purge: async (_record, resource) => {
        events.push(resource.id);
        return { status: 'done' };
      },
      baseline: async () => {
        events.push('baseline');
      },
      coordinator: async () => ({ status: 'done' }),
      restore: async () => {
        events.push('restore');
        return { status: 'done' };
      },
    };
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const run = async (purge = false) =>
    resetNotifications({
      store,
      adapter,
      preview: await previewNotificationReset(store, adapter, purge),
      now: () => 100,
    });

  it('should stop an in-flight sqlite intake write once reset has committed its inventory', async () => {
    const { agent, sqliteInstallation } = await sqliteAgentFixture(root, 'tester');
    store = new NotificationResetStore(scope, agent);
    const peer = bindIntakeStore(
      { root, scope },
      bindSqliteStorage(sqliteInstallation, 'tester').agent,
    );
    await peer.reset(100, {
      scope,
      agentId: 'tester',
      workspaceDir: root,
      account: { login: 'receiver', nodeId: 'U_receiver' },
      policyDigest: 'policy',
    });
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const writer = assert.rejects(
      peer.exclusive(async (state, save) => {
        started.resolve();
        await resume.promise;
        await save({ ...state!, checkpoint: 101 });
      }),
      /notification-reset-in-progress/,
    );
    await started.promise;
    adapter.pause = async () => {
      resume.resolve();
      await writer;
      return { status: 'done' };
    };
    try {
      assert.equal((await run()).status, 'complete');
    } finally {
      resume.resolve();
    }
    assert.equal((await peer.read())!.checkpoint, undefined);
  });

  it('should preview an active sqlite reset without letting a second executor repeat its native pause', async () => {
    const { agent, sqliteInstallation } = await sqliteAgentFixture(root, 'tester');
    store = new NotificationResetStore(scope, agent);
    const peer = new NotificationResetStore(
      scope,
      bindSqliteStorage(sqliteInstallation, 'tester').agent,
    );
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let pauses = 0;
    adapter.pause = async () => {
      pauses++;
      entered.resolve();
      await resume.promise;
      return { status: 'done' };
    };
    const active = run();
    try {
      await entered.promise;
      const preview = await previewNotificationReset(peer, adapter, false);
      assert.equal(preview.continuing, true);
      await assert.rejects(resetNotifications({ store: peer, adapter, preview }), {
        code: 'private-state-file-lock-busy',
      });
    } finally {
      resume.resolve();
      await active;
    }
    assert.equal(pauses, 1);
    assert.equal(await peer.read(), undefined);
  });

  it('should require a new reset preview when intake changes while recording sqlite inventory', async () => {
    const { agent, sqliteInstallation } = await sqliteAgentFixture(root, 'tester');
    store = new NotificationResetStore(scope, agent);
    const peer = bindIntakeStore(
      { root, scope },
      bindSqliteStorage(sqliteInstallation, 'tester').agent,
    );
    const preview = await previewNotificationReset(store, adapter, false);
    adapter.snapshot = async () => {
      await peer.reset(100, {
        scope,
        agentId: 'tester',
        workspaceDir: root,
        account: { login: 'receiver', nodeId: 'U_receiver' },
        policyDigest: 'policy',
      });
      return structuredClone(snapshot);
    };
    await assert.rejects(
      resetNotifications({ store, adapter, preview }),
      /notification-reset-preview-changed/,
    );
    assert.equal(await store.read(), undefined);
    assert.deepEqual(events, []);
    assert.equal((await peer.read())!.baselineAt, 100);
  });

  it('rejects an already prepared dispatch write while the reset owns its inventory', async () => {
    const persistence = sqliteDispatchPersistence(
      bindSqliteStorage(sqlite.sqliteInstallation, 'tester').agent,
      scope,
    );
    const journal = new CodexDispatchStore(scope, persistence);
    const before = await journal.read();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    adapter.pause = async () => {
      entered.resolve();
      await release.promise;
      return { status: 'done' };
    };
    const reset = run();
    try {
      await entered.promise;
      await assert.rejects(
        persistence.save({ ...before, intakeHealth: 'stale' }, before),
        /notification-reset-in-progress/,
      );
    } finally {
      release.resolve();
      await reset;
    }
    assert.equal((await journal.read()).intakeHealth, undefined);
  });

  it('rejects a reset inventory if a dispatch claim commits before reset admission', async () => {
    const peer = new CodexDispatchStore(
      scope,
      sqliteDispatchPersistence(
        bindSqliteStorage(sqlite.sqliteInstallation, 'tester').agent,
        scope,
      ),
    );
    const preview = await previewNotificationReset(store, adapter, false);
    adapter.snapshot = async () => {
      await peer.transaction(async (state, save) => {
        const id = 'b'.repeat(64);
        state.records.push({
          id,
          intakeId: id,
          issueKey: id,
          sourceThreadId: 'coordinator',
          createdAt: 1,
          manifestDigest: 'manifest',
        });
        await save();
      });
      return structuredClone(snapshot);
    };
    await assert.rejects(
      resetNotifications({ store, adapter, preview }),
      /notification-reset-preview-changed/,
    );
    assert.equal(await store.read(), undefined);
    assert.deepEqual(events, []);
    assert.equal((await peer.read()).records.length, 1);
  });

  it('should preserve independent pickup receipts across a lost pause and partial coordinator replacement', async () => {
    let paused = false;
    let pauses = 0;
    let primaryReplacements = 0;
    let pickupReplacements = 0;
    let interruption = true;
    const primary = {
      ...adapter,
      coordinator: async () => {
        primaryReplacements++;
        return { status: 'done' as const, automation: 'primary-replaced' };
      },
    };
    const secondary: NotificationResetAdapter = {
      ...adapter,
      snapshot: async () => ({ ...snapshot, automation: 'pickup-before' }),
      pause: async (record) => {
        if (paused) return { status: 'done' };
        assert.equal(record.pauseAttempted, undefined);
        assert.equal((await store.read())?.pickup?.pauseAttempted, true);
        pauses++;
        paused = true;
        throw new Error('pause response lost');
      },
      coordinator: async (record, save) => {
        if (!record.coordinatorArchiveAttempted) {
          pickupReplacements++;
          record.coordinatorArchiveAttempted = true;
          await save(record);
        }
        if (interruption) {
          interruption = false;
          throw new Error('replacement interrupted');
        }
        return { status: 'done', automation: 'pickup-replaced' };
      },
      restore: async (record) => {
        assert.equal(record.automation, 'pickup-replaced');
        return { status: 'done' };
      },
    };
    adapter = notificationResetPickup(primary, secondary, secondary.snapshot);
    await assert.rejects(run(), /pause response lost/);
    await assert.rejects(run(), /replacement interrupted/);
    assert.equal((await store.read())?.automation, 'primary-replaced');
    assert.equal((await store.read())?.pickup?.coordinatorArchiveAttempted, true);
    const preview = await previewNotificationReset(store, adapter, false, true);
    assert.equal((await resetNotifications({ store, adapter, preview })).status, 'complete');
    assert.equal(pauses, 1);
    assert.equal(primaryReplacements, 1);
    assert.equal(pickupReplacements, 1);
  });

  it('should identify pickup when intake has been restored but pickup still needs action', async () => {
    const pickup: NotificationResetAdapter = {
      ...adapter,
      restore: async () => ({
        status: 'native-action',
        request: { tool: 'automation_update', arguments: { id: 'pickup', status: 'ACTIVE' } },
      }),
    };
    adapter = notificationResetPickup(adapter, pickup, pickup.snapshot);
    const result = await run();
    assert.equal(result.status, 'native-action');
    assert.ok('pendingJob' in result && result.pendingJob === 'pickup');
    assert.ok(!('intakePaused' in result));
    const retry = await run();
    assert.equal(retry.status, 'incomplete');
    assert.ok('pendingJob' in retry && retry.pendingJob === 'pickup');
    assert.ok(!('request' in retry));
  });

  it('should reset while a prior dispatch writer holds the lock and reject its stale save', async () => {
    const journal = new CodexDispatchStore(scope, sqliteDispatchPersistence(sqlite.agent, scope));
    const resetter = new CodexDispatchStore(scope, sqliteDispatchPersistence(sqlite.agent, scope));
    await journal.exclusive(async (state, save) => {
      await resetter.reset('replacement');
      state.resetGeneration = 'stale';
      await assert.rejects(save(), { message: 'notification-reset-stale-operation' });
    });
    assert.equal((await journal.read()).resetGeneration, 'replacement');
  });

  it('should atomically keep the latest pickup evidence and retain it when clear is replayed', async () => {
    const f = selectionFixture();
    await f.run({ selection: await f.select() });
    const journal = new CodexDispatchStore(scope, sqliteDispatchPersistence(sqlite.agent, scope));
    await journal.exclusive(async (state, save) => {
      state.issuePickup = structuredClone(f.state.issuePickup);
      await save();
    });
    await journal.reset('reset-generation');
    assert.deepEqual((await journal.read()).issuePickup?.charges, f.state.issuePickup!.charges);
    assert.equal((await journal.read()).issuePickup?.operations.length, 1);
    await journal.reset('reset-generation');
    assert.equal((await journal.read()).issuePickup?.operations.length, 1);
    assert.deepEqual((await journal.read()).records, []);
  });

  it('should retain intent before effects and delete it only after baseline and restoration', async () => {
    adapter.pause = async () => {
      assert.equal((await store.read())?.phase, 'pause');
      events.push('pause');
      return { status: 'done' };
    };
    adapter.restore = async (record) => {
      assert.equal(record.baselineAt, 100);
      assert.equal((await store.read())?.phase, 'restore');
      events.push('restore');
      return { status: 'done' };
    };
    assert.equal((await run()).status, 'complete');
    assert.deepEqual(events, ['pause', 'idle', 'clear', 'baseline', 'restore']);
    assert.equal(await store.read(), undefined);
  });

  it('should hold without clearing active turns and continue on the same command', async () => {
    adapter.idle = async () => ({ status: 'waiting', code: 'notification-reset-turns-active' });
    assert.equal((await run()).status, 'waiting');
    assert.deepEqual(events, ['pause']);
    await assert.rejects(
      assertNotificationManagement(scope, sqlite.agent),
      /notification-reset-in-progress/u,
    );
    const operation = (await store.read())!.id;
    adapter.idle = async () => ({ status: 'done' });
    adapter.clear = async (record) => {
      assert.equal(record.id, operation);
      events.push('clear');
    };
    assert.equal((await run()).status, 'complete');
    assert.equal(events.filter((event) => event === 'pause').length, 2);
    await assertNotificationManagement(scope, sqlite.agent);
  });

  it('should reject confirmation drift before writing a recovery record', async () => {
    const preview = await previewNotificationReset(store, adapter, false);
    adapter.fence = async (run) => {
      snapshot.inventory = '{"records":["new"]}';
      return run();
    };
    await assert.rejects(
      resetNotifications({ store, adapter, preview }),
      /notification-reset-preview-changed/u,
    );
    assert.equal(await store.read(), undefined);
    assert.deepEqual(events, []);
  });

  it('should resume a partial purge without repeating completed effects or losing identity', async () => {
    snapshot.resources = ['first', 'second'].map((id) => ({
      id,
      kind: 'chat',
      description: id,
      identity: id,
      details: [],
      state: 'pending',
    }));
    adapter.purge = async (_record, resource) => {
      events.push(resource.id);
      if (resource.id === 'second') throw new Error('connection lost');
      return { status: 'done' };
    };
    await assert.rejects(run(true), (error) => {
      assert.deepEqual(notificationResetDiagnostic(error), {
        code: 'notification-reset-failed',
        phase: 'purge',
        operation: 'purge-resource',
        resource: { kind: 'chat', description: 'second' },
      });
      return true;
    });
    assert.deepEqual(
      (await store.read())!.resources.map(({ state }) => state),
      ['done', 'attempted'],
    );
    await assert.rejects(run(false), /notification-reset-mode-conflict/u);
    adapter.purge = async (_record, resource) => {
      assert.equal(resource.state, 'attempted');
      events.push(resource.id);
      return { status: 'done' };
    };
    assert.equal((await run(true)).status, 'complete');
    assert.equal(events.filter((event) => event === 'first').length, 1);
    assert.equal(events.filter((event) => event === 'clear').length, 1);
  });

  it('should retain a timed out checkout and finish recovery without archiving the chat again', async () => {
    snapshot.resources = [
      {
        id: 'chat',
        kind: 'chat',
        description: 'chat',
        identity: 'owner',
        details: [],
        state: 'pending',
      },
      {
        id: 'checkout',
        kind: 'worktree',
        description: '/managed',
        identity: 'owner',
        details: [],
        state: 'pending',
      },
    ];
    let removed = false;
    let elapsed = 0;
    adapter.purge = async (_record, resource) => {
      events.push(resource.id);
      if (resource.kind === 'chat') return { status: 'done' };
      const done = await waitForCodexWorktreeRemoval('/managed', {
        stat: async () => {
          if (removed) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        },
        now: () => elapsed,
        sleep: async (ms) => {
          assert.equal((await store.read())?.phase, 'purge');
          assert.ok(!events.includes('restore'));
          elapsed += ms;
        },
      });
      return done ? { status: 'done' } : { status: 'incomplete' };
    };
    assert.equal((await run(true)).status, 'incomplete');
    const retained = (await store.read())!;
    assert.equal(retained.phase, 'purge');
    assert.deepEqual(
      retained.resources.map(({ state }) => state),
      ['done', 'attempted'],
    );
    removed = true;
    assert.equal((await run(true)).status, 'complete');
    assert.equal(events.filter((event) => event === 'chat').length, 1);
    assert.equal(events.filter((event) => event === 'clear').length, 1);
    assert.equal(await store.read(), undefined);
  });

  it('should not reissue an unverified native mutation', async () => {
    adapter.pause = async () => ({
      status: 'native-action',
      request: { tool: 'automation_update', arguments: { id: 'job', status: 'PAUSED' } },
    });
    assert.equal((await run()).status, 'native-action');
    const repeated = await run();
    assert.equal(repeated.status, 'incomplete');
    assert.equal('request' in repeated, false);
    adapter.pause = async () => ({ status: 'done' });
    assert.equal((await run()).status, 'complete');
  });

  it('should start fresh checks without losing inventory, completed effects or the prior schedule', async () => {
    snapshot.resources = ['first', 'second'].map((id) => ({
      id,
      kind: 'chat',
      description: id,
      identity: id,
      details: [],
      state: 'pending',
    }));
    adapter.purge = async (_record, resource) => {
      events.push(resource.id);
      if (resource.id === 'second') throw new Error('interrupted');
      return { status: 'done' };
    };
    await assert.rejects(run(true), /interrupted/u);
    const original = (await store.read())!;
    const preview = await previewNotificationReset(store, adapter, true, true);
    assert.equal((await store.read())!.id, original.id);
    assert.equal(preview.restarting, true);
    adapter.snapshot = async () => {
      throw new Error('cleared live tracking is not the cleanup inventory');
    };
    adapter.purge = async (record, resource) => {
      assert.notEqual(record.id, original.id);
      assert.equal(record.fresh, true);
      assert.equal(record.inventory, original.inventory);
      assert.equal(record.automation, original.automation);
      assert.equal(resource.id, 'second');
      assert.equal(resource.state, 'attempted');
      return { status: 'done' };
    };
    assert.equal((await resetNotifications({ store, adapter, preview })).status, 'complete');
    assert.equal(events.filter((event) => event === 'first').length, 1);
    assert.equal(events.filter((event) => event === 'clear').length, 2);
  });

  it('should retain uncertain native actions even when explicitly starting fresh', async () => {
    adapter.pause = async () => ({
      status: 'native-action',
      request: { tool: 'automation_update', arguments: { id: 'job', status: 'PAUSED' } },
    });
    await run();
    const result = await resetNotifications({
      store,
      adapter,
      preview: await previewNotificationReset(store, adapter, false, true),
    });
    assert.equal(result.status, 'incomplete');
    assert.equal('request' in result, false);
  });

  it('should report preserved cleanup targets without deleting them or claiming they were purged', async () => {
    snapshot.resources = [
      {
        id: 'checkout',
        kind: 'worktree',
        description: '/managed',
        identity: 'owner',
        details: [],
        state: 'pending',
      },
    ];
    adapter.idle = async (record) => {
      record.resources[0]!.state = 'preserved';
      record.warnings = ['notification-reset-unresolved-session-preserved: /managed'];
      return { status: 'done' };
    };
    adapter.purge = async () => {
      throw new Error('preserved checkout must not be removed');
    };
    const result = await run(true);
    assert.equal(result.status, 'complete');
    assert.equal(result.resources[0]!.state, 'preserved');
    assert.deepEqual(result.warnings, [
      'notification-reset-unresolved-session-preserved: /managed',
    ]);
  });

  it('should retain a failed coordinator replacement and restore only after verified retargeting', async () => {
    adapter.coordinator = async () => {
      throw new Error('replacement failed');
    };
    await assert.rejects(run(), /replacement failed/u);
    assert.equal((await store.read())?.phase, 'coordinator');
    assert.ok(!events.includes('restore'));
    adapter.coordinator = async () => ({ status: 'done', automation: '{"target":"fresh"}' });
    adapter.restore = async (record) => {
      assert.equal(record.automation, '{"target":"fresh"}');
      return { status: 'done' };
    };
    assert.equal((await run()).status, 'complete');
    assert.equal(events.filter((value) => value === 'clear').length, 1);
    assert.equal(events.filter((value) => value === 'baseline').length, 1);
  });

  it('should discard remote effects from an old purge recovery without calling the provider', async () => {
    snapshot.resources = [
      {
        id: 'pr',
        kind: 'pull-request',
        description: 'old PR',
        identity: 'old',
        details: [],
        state: 'attempted',
      },
    ];
    adapter.purge = async () => {
      throw new Error('remote mutation forbidden');
    };
    assert.equal((await run(true)).status, 'complete');
  });

  it('should preserve a finished baseline across a failed restore', async () => {
    adapter.restore = async () => {
      throw new Error('restore failed');
    };
    await assert.rejects(run(), /restore failed/u);
    assert.equal((await store.read())!.phase, 'restore');
    adapter.restore = async () => ({ status: 'done' });
    await run();
    assert.equal(events.filter((event) => event === 'baseline').length, 1);
  });

  it('should recheck inactivity when recovering after the drain checkpoint', async () => {
    adapter.clear = async () => {
      events.push('clear');
      throw new Error('interrupted');
    };
    await assert.rejects(run(), /interrupted/u);
    adapter.idle = async () => ({ status: 'waiting' });
    adapter.clear = async () => {
      events.push('clear');
    };
    assert.equal((await run()).status, 'waiting');
    assert.equal(events.filter((event) => event === 'clear').length, 1);
    adapter.idle = async () => ({ status: 'done' });
    assert.equal((await run()).status, 'complete');
  });

  it(`should reject old dispatch transactions after the reset journal is removed`, async () => {
    const open = () =>
      new CodexDispatchStore(
        scope,
        sqliteDispatchPersistence(
          bindSqliteStorage(sqlite.sqliteInstallation, 'tester').agent,
          scope,
        ),
      );
    const dispatch = open();
    const resetDispatch = open();
    store = new NotificationResetStore(scope, sqlite.agent);
    adapter.fence = (run) => resetDispatch.exclusive(() => run());
    let release!: () => void;
    let ready!: () => void;
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stale = dispatch.transaction(async (state, save) => {
      ready();
      await blocked;
      state.intakeHealth = 'stale';
      await save();
    });
    await started;
    adapter.clear = async (record) => {
      await resetDispatch.reset(record.id);
    };
    await run();
    release();
    await assert.rejects(stale, /notification-reset-stale-operation/u);
    assert.equal((await dispatch.read()).intakeHealth, undefined);
  });

  it('should block intake writes while retaining read-only inspection', async () => {
    const intake = new IntakeRecordStore({ root, scope }, sqlite.agent);
    await intake.exclusive(async (_state, save) =>
      save({
        version: 1,
        scope,
        workspaceDir: '/workspace',
        agentId: 'tester',
        account: { login: 'tester', nodeId: 'user' },
        policyDigest: 'policy',
        baselineAt: 1,
        records: [],
        checkpoint: 2,
        discovery: { page: 1, pending: [], nextPage: 2 },
      }),
    );
    adapter.idle = async () => ({ status: 'waiting' });
    await run();
    assert.equal((await intake.read())!.checkpoint, 2);
    await assert.rejects(intake.reset(10), /notification-reset-in-progress/u);
    adapter.idle = async () => ({ status: 'done' });
    adapter.baseline = async (record) => {
      await intake.reset(record.baselineAt!);
    };
    await run();
    const after = (await intake.read())!;
    assert.equal(after.baselineAt, 100);
    assert.equal(after.checkpoint, undefined);
    assert.equal(after.discovery, undefined);
  });
});
