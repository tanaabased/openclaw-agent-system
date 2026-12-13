import NotificationResetStore from '../agent/notification-reset-state.ts';
import discoveryCheckpoint from '../agent/discovery-checkpoint.ts';
import feedbackDiscoveryOwner from '../agent/tasks/feedback/feedback-discovery-owner.ts';
import { seedDispatchRows, readDispatchRows } from './dispatch-record-fixture.ts';
import { reconcileStoredRetirementEffects } from '../agent/tasks/retirement/reconcile-retirement-effects.ts';
import sqliteAgentFixture from './sqlite-agent-fixture.ts';
import { bindSqliteStorage } from '../agent/storage/agent-database.ts';
import {
  sqliteDispatchPersistence,
  pickupDispatchScope,
} from '../agent/storage/dispatch-backend.ts';
import { checkpointOpenClawDispatchFailure } from '../agent/tasks/dispatch/openclaw-dispatch.ts';
import codexCapacity from '../agent/tasks/dispatch/codex-capacity.ts';
import openClawCapacity from '../agent/tasks/dispatch/openclaw-capacity.ts';
import { issueKey } from '../agent/tasks/dispatch/dispatch-pending.ts';
import { withDispatchInvocation } from '../agent/tasks/dispatch/dispatch-snapshot-conflict.ts';
import { withDispatchTask } from '../agent/tasks/dispatch/dispatch-task-scope.ts';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import codexCommit from '../agent/codex-commit.ts';

import CodexDispatchStore from '../agent/tasks/dispatch/codex-dispatch-state.ts';
import OpenClawDispatchStore, {
  type OpenClawDispatchRecord,
} from '../agent/tasks/dispatch/openclaw-dispatch-state.ts';

function pending(id = 'a'.repeat(64)) {
  return {
    id,
    intakeId: id,
    issueKey: id,
    sourceThreadId: 'agent:receiver:automation:intake',

    createdAt: 1,
    manifestDigest: 'manifest',
  } satisfies OpenClawDispatchRecord;
}
function prepared(): OpenClawDispatchRecord {
  return {
    ...pending(),

    context: '{}',
    routing: '{}',
    worktree: '/worktree',
    request: {
      key: 'agent:receiver:issue:one',
      idempotencyKey: 'creation',
      agentId: 'receiver',
      cwd: '/worktree',
      label: '#1: ASSESS',
      category: 'issues',
      model: 'provider/model',
      thinkingLevel: 'high',
    },
    sessionCreation: {
      attempted: true,
      sourceSessionId: 'source',
      sourceRunId: 'run',
      sourceToolCallId: 'call',
    },
  };
}

describe('agent/shared dispatch state', () => {
  let root: string;
  let codexDb: Awaited<ReturnType<typeof sqliteAgentFixture>>['agent'];
  let openclawDb: typeof codexDb;
  const codexStore = (key: string) =>
    new CodexDispatchStore(key, sqliteDispatchPersistence(codexDb, key));
  const openclawStore = (key: string) =>
    new OpenClawDispatchStore(key, sqliteDispatchPersistence(openclawDb, key));
  const rawState = (store: CodexDispatchStore | OpenClawDispatchStore) =>
    readDispatchRows(store.contract.persistence.agentStorage, store.scope);
  const seedState = (
    store: CodexDispatchStore | OpenClawDispatchStore,
    value: { records: unknown[] },
  ) => seedDispatchRows(store.contract.persistence.agentStorage, store.scope, value);
  const scope = 'b'.repeat(64);
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'shared-dispatch-'));
    codexDb = (await sqliteAgentFixture(root, 'codex')).agent;
    openclawDb = (await sqliteAgentFixture(root, 'openclaw')).agent;
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('registers, observes and checkpoints discovery without decoding task payloads', async () => {
    const journal = openclawStore(scope);
    const before = await journal.read();
    await seedState(journal, { ...before, records: [pending()] });
    using db = new DatabaseSync(join(root, 'agent-system-storage', 'openclaw.sqlite'));
    db.exec("UPDATE dispatch_records SET data='broken'");
    const occurrence = { sessionKey: 'coordinator', sessionId: 'session', runId: 'one' };
    await journal.registerOccurrence(before, occurrence);
    await journal.observeIntake(async (state, save) => {
      state.checked = { at: 1, digest: 'a'.repeat(64) };
      await save();
    });
    await journal.saveDiscovery({
      scope,
      resetGeneration: 'initial',
      pending: true,
      cycleAt: 1,
      sources: 1,
      timings: { assignmentMs: 1, lifecycleMs: 1, feedbackMs: 1 },
    });
    const { dispatchState } = await openclawDb.read({ dispatchState: { scope } });
    assert.deepEqual(dispatchState[0]?.data.openclawOccurrence, occurrence);
    assert.equal(dispatchState[0]?.data.discoveryRevision, 1);
    assert.ok(dispatchState[0]?.data.checked);
  });

  it('checkpoints feedback without decoding sibling tasks', async () => {
    const journal = openclawStore(scope);
    const record = pending();
    await seedState(journal, {
      ...(await journal.read()),
      records: [record, pending('c'.repeat(64))],
    });
    using db = new DatabaseSync(join(root, 'agent-system-storage', 'openclaw.sqlite'));
    db.prepare("UPDATE dispatch_records SET data='broken' WHERE id <> ?").run(record.id);
    const feedback = { baseline: {}, events: [] };
    await discoveryCheckpoint(journal, {
      id: record.id,
      resetGeneration: 'initial',
      before: feedbackDiscoveryOwner(record),
      feedback,
    });
    assert.deepEqual(
      (await journal.readOwnerSnapshot({ id: record.id })).records[0]?.feedback,
      feedback,
    );
  });

  it('keeps lifecycle observations through unrelated retry notes but rejects a changed owner', async () => {
    const store = openclawStore(scope);
    const record = pending();
    await seedState(store, { ...(await store.read()), records: [record] });
    for (const ownerChanged of [false, true]) {
      const before = await store.read();
      await store.checkpointObservedRecords(
        before,
        async () => {
          await store.transaction(async (state, save) => {
            if (ownerChanged) state.records[0]!.sourceThreadId = 'replacement';
            else state.records[0]!.blocker = 'transient';
            await save();
          });
          return [{ record: before.records[0]!, value: ownerChanged ? 20 : 10 }];
        },
        (live, unchanged, value) => {
          if (live && unchanged) live.lifecycleCheckedAt = value;
        },
      );
      assert.equal((await store.read()).records[0]?.lifecycleCheckedAt, 10);
    }
  });

  it('updates a task without writing the dispatch header', async () => {
    const journal = openclawStore(scope);
    await seedState(journal, { ...(await journal.read()), records: [pending()] });
    using db = new DatabaseSync(join(root, 'agent-system-storage', 'openclaw.sqlite'));
    db.exec(
      "CREATE TRIGGER protect_header BEFORE UPDATE ON dispatch_state BEGIN SELECT RAISE(ABORT,'unexpected header mutation'); END",
    );
    await journal.transaction(async (state, save) => {
      state.records[0]!.blocker = 'retry';
      await save();
    });
    assert.equal((await journal.read()).records[0]?.blocker, 'retry');
  });

  it('commits local task progress while an unrelated record is unreadable', async () => {
    const journal = openclawStore(scope);
    await seedState(journal, {
      ...(await journal.read()),
      records: [pending(), pending('c'.repeat(64))],
    });
    using db = new DatabaseSync(join(root, 'agent-system-storage', 'openclaw.sqlite'));
    db.prepare("UPDATE dispatch_records SET data='broken' WHERE id=?").run('c'.repeat(64));
    await journal.transaction(
      async (state, save) => {
        state.records[0]!.blocker = 'owner-only';
        await save();
      },
      { taskId: pending().id },
    );
    assert.equal(
      (await journal.readOwnerSnapshot({ id: pending().id })).records[0]?.blocker,
      'owner-only',
    );
  });

  it('records a failure without decoding a damaged sibling task', async () => {
    const journal = openclawStore(scope);
    await seedState(journal, {
      version: 4,
      scope,
      resetGeneration: 'initial',
      records: [pending(), pending('c'.repeat(64))],
    } as Parameters<typeof seedState>[1]);
    using db = new DatabaseSync(join(root, 'agent-system-storage', 'openclaw.sqlite'));
    db.prepare("UPDATE dispatch_records SET data='broken' WHERE id=?").run('c'.repeat(64));
    await journal.checkpointFailure(pending().id, (r) => {
      r.lifecycleCheckedAt = 17;
    });
    assert.equal((await journal.readIssueOwners(pending().id)).records.length, 1);
    assert.equal(
      (await journal.readOwnerSnapshot({ id: pending().id })).records[0]?.lifecycleCheckedAt,
      17,
    );
    assert.equal(
      db
        .prepare('SELECT lifecycle_checked_at AS at FROM dispatch_records WHERE id=?')
        .get(pending().id)?.at,
      17,
    );
  });

  it('commits local dispatch and failure checkpoints during an installation write', async () => {
    using writer = new DatabaseSync(join(root, 'instance', 'agent-system.sqlite'));
    writer.exec('BEGIN IMMEDIATE');
    const journal = openclawStore(scope);
    await journal.transaction(async (state, save) => {
      state.records.push(pending());
      await save();
    });
    await journal.checkpointFailure(pending().id, (record) => {
      record.lifecycleCheckedAt = 42;
    });
    assert.equal((await journal.read()).records[0]?.lifecycleCheckedAt, 42);
  });

  it('should share journal semantics across isolated runtime databases', async () => {
    const codex = codexStore(scope);
    const openclaw = openclawStore(scope);
    for (const store of [codex, openclaw]) {
      await store.exclusive(async (state, save) => {
        state.records.push(pending());
        await save();
      });
    }
    assert.deepEqual(await codex.read(), await openclaw.read());
    assert.equal((await openclawStore(scope).read()).records.length, 1);
    assert.equal((await openclawStore('c'.repeat(64)).read()).records.length, 0);
  });

  it('should fence the same sqlite dispatch journal across connections while pickup can proceed', async () => {
    const { sqliteInstallation } = await sqliteAgentFixture(root, 'receiver');
    const open = (key: string) =>
      new OpenClawDispatchStore(
        scope,
        sqliteDispatchPersistence(bindSqliteStorage(sqliteInstallation, 'receiver').agent, key),
      );
    const issue = open(scope);
    const peer = open(scope);
    const pickup = open(pickupDispatchScope(scope));
    await issue.exclusive(async (state, save) => {
      await assert.rejects(
        peer.exclusive(async () => {}, false),
        { code: 'private-state-file-lock-busy' },
      );
      await pickup.exclusive(async (independent, commit) => {
        independent.resetGeneration = 'pickup';
        await commit();
      }, false);
      state.resetGeneration = 'issue';
      await save();
    });
    assert.equal((await peer.read()).resetGeneration, 'issue');
    assert.equal((await pickup.read()).resetGeneration, 'pickup');
  });

  it('keeps review lifecycle moving across independent assignment feedback and discovery writes', async () => {
    const lifecycle = openclawStore(scope);
    const assignment = openclawStore(scope);
    const other = pending('c'.repeat(64));
    await lifecycle.transaction(async (state, save) => {
      state.records.push(pending(), other);
      await save();
    });
    const update = (changeOwner: boolean) =>
      lifecycle.exclusive(
        async (state, save) => {
          await assignment.transaction(async (latest, commit) => {
            latest.discoveryRevision = (latest.discoveryRevision ?? 0) + 1;
            latest.records[1]!.feedback = { baseline: {}, events: [] };
            if (changeOwner) latest.records[0]!.context = 'changed';
            await commit();
          });
          state.records[0]!.lifecycleCheckedAt = changeOwner ? 2 : 1;
          await save();
        },
        true,
        'assignment-lifecycle',
        undefined,
        pending().id,
      );
    await update(false);
    await assert.rejects(update(true), /private-state-snapshot-conflict/);
    const latest = await lifecycle.read();
    assert.equal(latest.discoveryRevision, 2);
    assert.deepEqual(latest.records[1]!.feedback, { baseline: {}, events: [] });
    assert.equal(latest.records[0]!.lifecycleCheckedAt, 1);
    assert.equal(latest.records[0]!.context, 'changed');
  });

  for (const runtime of ['openclaw', 'codex'] as const)
    it(`isolates ${runtime} lifecycle leases while fencing reset and competing retirement`, async () => {
      const store = runtime === 'codex' ? codexStore(scope) : openclawStore(scope);
      const first = pending();
      const second = pending('c'.repeat(64));
      await seedState(store, { ...(await store.read()), records: [first, second] });
      await store.exclusive(
        async (state, save) => {
          await store.exclusive(
            async (other, commit) => {
              assert.deepEqual(
                other.records.map((r) => r.id),
                [second.id],
              );
              other.records[0]!.lifecycleCheckedAt = 20;
              await commit();
            },
            false,
            'assignment-lifecycle',
            undefined,
            second.id,
          );
          await assert.rejects(
            store.exclusive(async () => {}, false, 'assignment-lifecycle', undefined, first.id),
            { code: 'private-state-file-lock-busy' },
          );
          await assert.rejects(
            store.exclusive(async () => {}, false, 'notification-reset-fence'),
            { code: 'private-state-file-lock-busy' },
          );
          state.records[0]!.lifecycleCheckedAt = 10;
          await save();
        },
        true,
        'assignment-lifecycle',
        undefined,
        first.id,
      );
      assert.deepEqual(
        (await store.read()).records.map((r) => r.lifecycleCheckedAt),
        [10, 20],
      );
      const reset = new NotificationResetStore(scope, store.contract.persistence.agentStorage);
      await reset.exclusive(async () => {
        await assert.rejects(
          store.exclusive(async () => {}, false, 'assignment-lifecycle', undefined, second.id),
          { code: 'private-state-file-lock-busy' },
        );
      });
    });

  for (const operation of ['review', 'dispatch'] as const)
    it(`accepts matching idle observations when ${operation} commits last`, async () => {
      const store = codexStore(scope);
      const task = { ...pending(), nativeInactive: false };
      await seedState(store, { ...(await store.read()), records: [task] });
      await store.transaction(
        async (state, save) => {
          state.records[0]!.nativeInactive = true;
          await store.transaction(
            async (other, commit) => {
              other.records[0]!.nativeInactive = true;
              await commit();
            },
            codexCommit(undefined, undefined, operation === 'review' ? 'dispatch' : 'review'),
          );
          await save();
          assert.equal(state.records[0]!.nativeInactive, true);
        },
        codexCommit(undefined, undefined, operation),
      );
      assert.equal((await store.read()).records[0]!.nativeInactive, true);
    });

  it('retires a task without decoding unrelated task payloads', async () => {
    const store = openclawStore(scope);
    const task = prepared();
    await seedState(store, { ...(await store.read()), records: [task, pending('c'.repeat(64))] });
    using db = new DatabaseSync(join(root, 'agent-system-storage', 'openclaw.sqlite'));
    db.prepare("UPDATE dispatch_records SET data='broken' WHERE id <> ?").run(task.id);
    assert.deepEqual(
      (await store.read(task.id)).records.map((record) => record.id),
      [task.id],
    );
    await store.exclusive(
      async (state, save) => {
        await store.dispose(state, state.records[0]!);
        await save();
      },
      true,
      'assignment-lifecycle',
      undefined,
      task.id,
    );
    assert.deepEqual(
      db
        .prepare('SELECT data FROM dispatch_records')
        .all()
        .map((r) => r.data),
      ['broken'],
    );
  });

  it('preserves unrelated admissions during lifecycle saves but guards shared checkouts', async () => {
    const store = openclawStore(scope);
    const target = prepared();
    await store.transaction(async (state, save) => {
      state.records.push(target);
      await save();
    });
    const observe = (shared: boolean) =>
      store.exclusive(
        async (state, save) => {
          await store.transaction(async (latest, commit) => {
            latest.records.push({
              ...pending((shared ? 'd' : 'c').repeat(64)),
              ...(shared ? { worktree: target.worktree } : {}),
            });
            latest.discoveryCheckedAt = shared ? 2 : 1;
            await commit();
          });
          state.records[0]!.lifecycleCheckedAt = shared ? 2 : 1;
          await save();
        },
        true,
        'assignment-lifecycle',
        undefined,
        target.id,
      );
    await observe(false);
    await assert.rejects(observe(true), /private-state-snapshot-conflict/);
    const latest = await store.read();
    assert.equal(latest.records.length, 3);
    assert.equal(latest.records[0]!.lifecycleCheckedAt, 1);
    assert.equal(latest.discoveryCheckedAt, 2);
  });

  for (const runtime of ['openclaw', 'codex'] as const)
    it(`keeps unrelated ${runtime} observations when a fenced effect commits`, async () => {
      const store = runtime === 'codex' ? codexStore(scope) : openclawStore(scope);
      await store.transaction(async (state, save) => {
        state.records.push(pending(), pending('c'.repeat(64)));
        await save();
      });
      await store.exclusive(
        async (state, save) => {
          await store.transaction(async (latest, commit) => {
            latest.records[1]!.lifecycleCheckedAt = 42;
            await commit();
          });
          state.records[0]!.context = 'selected';
          await save();
        },
        true,
        'issue-launch',
      );
      const { records } = await store.read();
      assert.equal(records[0]!.context, 'selected');
      assert.equal(records[1]!.lifecycleCheckedAt, 42);
    });

  it('should preserve discovery progress during locked review publication but reject competing record changes', async () => {
    const store = openclawStore(scope);
    await store.transaction(async (state, save) => {
      state.records.push(pending());
      await save();
    });
    const publish = (race: boolean) =>
      store.exclusive(
        async (state, save) => {
          await store.transaction(async (latest, commit) => {
            latest.discoveryRevision = (latest.discoveryRevision ?? 0) + 1;
            if (race) latest.records[0]!.context = 'new owner context';
            await commit();
          });
          state.records[0]!.lifecycleCheckedAt = race ? 2 : 1;
          await save();
        },
        true,
        'review-dispatch',
      );
    await publish(false);
    await assert.rejects(publish(true), /private-state-snapshot-conflict/);
    const result = await store.read();
    assert.equal(result.discoveryRevision, 2);
    assert.equal(result.records[0]!.context, 'new owner context');
    assert.equal(result.records[0]!.lifecycleCheckedAt, 1);
  });

  it('lets assignment proceed during retirement observation and does not resurrect a settled receipt', async () => {
    const store = openclawStore(scope);
    const receipt = {
      id: 'c'.repeat(64),
      kind: 'delivery' as const,
      accountId: 'account',
      publication: '{}',
    };
    const seed = () =>
      store.transaction(async (state, save) => {
        state.retirementEffects = [receipt];
        await save();
      });
    const observe = (read: () => Promise<boolean>) =>
      reconcileStoredRetirementEffects(
        store,
        {
          comments: async () => {
            throw new Error('unexpected-comment');
          },
          delivery: async () =>
            ({
              client: {
                identity: { nodeId: 'account', login: 'receiver' },
                execute: async () => {
                  throw new Error('unexpected-write');
                },
              },
              retirementOutcome: read,
            }) as Awaited<
              ReturnType<Parameters<typeof reconcileStoredRetirementEffects>[1]['delivery']>
            >,
        },
        new AbortController().signal,
      );
    await seed();
    let peerFinished = false;
    await observe(async () => {
      await store.exclusive(
        async (state, save) => {
          state.records.push(pending());
          await save();
        },
        false,
        'assignment-next',
      );
      await observe(async () => true);
      peerFinished = true;
      return false;
    });
    assert.ok(peerFinished);
    assert.deepEqual((await store.read()).records, [pending()]);
    assert.equal((await store.read()).retirementEffects?.length ?? 0, 0);
    await seed();
    await assert.rejects(
      observe(async () => {
        await store.exclusive(async (state, save) => {
          state.resetGeneration = 'new';
          await save();
        });
        return true;
      }),
      /notification-reset-stale-operation/,
    );
    assert.deepEqual((await store.read()).retirementEffects, [receipt]);
    using db = new DatabaseSync(join(root, 'agent-system-storage', 'openclaw.sqlite'));
    db.exec("UPDATE dispatch_records SET data='broken'");
    await observe(async () => true);
    assert.equal((await store.readHeader()).retirementEffects, undefined);
  });

  it('should register a scan without the journal lock and preserve an overlapping record checkpoint', async () => {
    const { sqliteInstallation } = await sqliteAgentFixture(root, 'receiver');
    const persistence = () =>
      sqliteDispatchPersistence(bindSqliteStorage(sqliteInstallation, 'receiver').agent, scope);
    const store = new OpenClawDispatchStore(scope, persistence());
    const peer = new OpenClawDispatchStore(scope, persistence());
    const before = await store.read();
    const occurrence = { sessionKey: 'coordinator', sessionId: 'session', runId: 'one' };
    await store.exclusive(async (state, save) => {
      await peer.registerOccurrence(before, occurrence);
      await peer.registerOccurrence(before, occurrence);
      await assert.rejects(
        peer.registerOccurrence(before, { ...occurrence, runId: 'two' }),
        /dispatch-occurrence-mismatch/,
      );
      state.records.push(pending());
      await save();
    });
    assert.deepEqual((await store.read()).records, [pending()]);
    assert.deepEqual((await store.read()).openclawOccurrence, occurrence);
    await store.exclusive(async (state, save) => {
      state.resetGeneration = 'new';
      await save();
    });
    await assert.rejects(
      peer.registerOccurrence(before, occurrence),
      /notification-reset-stale-operation/,
    );
  });

  it('commits pending progress before observing and skips only the stale member of a batch', async () => {
    const { sqliteInstallation } = await sqliteAgentFixture(root, 'receiver');
    const open = () =>
      new OpenClawDispatchStore(
        scope,
        sqliteDispatchPersistence(bindSqliteStorage(sqliteInstallation, 'receiver').agent, scope),
      );
    const worker = open();
    const peer = open();
    await seedState(worker, {
      ...(await worker.read()),
      records: [pending(), pending('b'.repeat(64))],
    });
    await worker.transaction(async (state, save) => {
      state.records[0]!.intakeReportedAt = 1;
      await worker.checkpointObservedRecords(
        state,
        async () => {
          assert.equal((await peer.read()).records[0]!.intakeReportedAt, 1);
          await peer.transaction(async (latest, commit) => {
            latest.records[1]!.sourceThreadId = 'replacement-owner';
            await commit();
          });
          return state.records.map((record) => ({ record, value: 2 }));
        },
        (live, unchanged, value) => {
          if (live && unchanged) live.lifecycleCheckedAt = value;
        },
        undefined,
        save,
      );
      assert.deepEqual(
        state.records.map((r) => r.lifecycleCheckedAt),
        [2, undefined],
      );
      assert.equal(state.records[1]!.sourceThreadId, 'replacement-owner');
    });
  });

  it('rejects a stale task checkpoint after a peer records retirement', async () => {
    const { sqliteInstallation } = await sqliteAgentFixture(root, 'receiver');
    const open = () =>
      new OpenClawDispatchStore(
        scope,
        sqliteDispatchPersistence(bindSqliteStorage(sqliteInstallation, 'receiver').agent, scope),
      );
    const worker = open();
    const peer = open();
    const task = pending();
    await seedState(worker, { ...(await worker.read()), records: [task] });
    await worker.transaction(async (state, save) => {
      state.records[0]!.blocker = 'stale checkpoint';
      await withDispatchInvocation('dispatch:retire', 'run-a', 'call-a', () =>
        peer.exclusive(async (latest, commit) => {
          latest.records[0]!.retirement = {
            reason: 'issue-closed',
            at: 1,
            intakeId: task.intakeId,
            checkedAt: 1,
            eligibleAt: 1,
          };
          await commit();
        }),
      );
      // A later writer of an unrelated field must not be blamed for the retirement.
      await withDispatchInvocation('dispatch:report', 'run-b', 'call-b', () =>
        open().transaction(async (s, commit) => {
          s.records[0]!.intakeReportedAt = 42;
          await commit();
        }),
      );
      await assert.rejects(save(), {
        code: 'private-state-snapshot-conflict',
        conflictReason: 'dispatch-snapshot-changed',
        committedChanges: [
          'task:' + task.id.slice(0, 12) + ':retirement ← dispatch:retire run=run-a call=call-a',
        ],
      });
    });
    const [record] = (await peer.read()).records;
    assert.equal(record?.retirement?.reason, 'issue-closed');
    assert.equal(record?.blocker, undefined);
  });

  it('preserves an unrelated SQLite checkpoint when recording retirement', async () => {
    const { sqliteInstallation } = await sqliteAgentFixture(root, 'receiver');
    const persistence = () =>
      sqliteDispatchPersistence(bindSqliteStorage(sqliteInstallation, 'receiver').agent, scope);
    const owner = new OpenClawDispatchStore(scope, persistence());
    const peer = new OpenClawDispatchStore(scope, persistence());
    const task = pending();
    await seedState(owner, { ...(await owner.read()), records: [task, pending('c'.repeat(64))] });
    await owner.exclusive(async (state) => {
      const retirement = {
        reason: 'issue-closed' as const,
        at: 1,
        intakeId: task.intakeId,
        checkedAt: 1,
        eligibleAt: 1,
      };
      const block = (id: string) =>
        checkpointOpenClawDispatchFailure(
          peer,
          id,
          new Error('dispatch-project-inventory-unavailable'),
          () => 1,
        );
      await peer.transaction(async (latest, save) => {
        latest.records[0]!.intakeReportedAt = 42;
        latest.records[1]!.context = 'independent checkpoint';
        await save();
      });
      await block('c'.repeat(64));
      await owner.recordRetirement(state, { ...task, retirement }, 'operator');
      await assert.rejects(block(task.id), /private-state-snapshot-conflict/);
      await assert.rejects(
        owner.recordRetirement(state, { ...task, retirement }, 'operator'),
        /private-state-snapshot-conflict/,
      );
    });
    const { records } = await owner.read();
    assert.equal(records[0]?.intakeReportedAt, 42);
    assert.equal(records[1]?.context, 'independent checkpoint');
    assert.equal(records[1]?.blocker, 'dispatch-project-inventory-unavailable');
    assert.equal(records[0]?.blocker, undefined);
    assert.equal(records[0]?.retirement?.reason, 'issue-closed');
  });

  it('should retain valid native turn receipts across restart', async () => {
    const store = openclawStore(scope);
    const turns: NonNullable<OpenClawDispatchRecord['nativeTurns']> = [
      { role: 'assessment', turn: { runId: 'attempted', status: 'attempted', message: 'plan' } },
      { role: 'assessment', turn: { runId: 'accepted', status: 'accepted', message: 'plan' } },
      {
        role: 'assessment',
        turn: {
          runId: 'consumed',
          status: 'consumed',
          message: 'plan',
          consumedByEventId: 'input',
        },
      },
      {
        role: 'assessment',
        turn: {
          runId: 'completed',
          status: 'completed',
          consumedByEventId: 'input',
          replyEventId: 'reply',
          executionModel: 'provider/model',
        },
      },
      {
        role: 'assessment',
        turn: { runId: 'failed', status: 'completed', consumedByEventId: 'input', failed: true },
      },
    ];
    await store.exclusive(async (state, save) => {
      state.records.push({ ...pending(), nativeTurns: turns });
      await save();
    });
    assert.deepEqual((await openclawStore(scope).read()).records[0]!.nativeTurns, turns);
  });

  it('should reject inconsistent native turn receipts without replacing committed evidence', async () => {
    const store = openclawStore(scope);
    await store.exclusive(async (state, save) => {
      state.records.push(pending());
      await save();
    });
    const before = await rawState(store);
    const accepted = { runId: 'run', status: 'accepted' as const, message: 'plan' };
    const completed = {
      runId: 'run',
      status: 'completed' as const,
      consumedByEventId: 'input',
      replyEventId: 'reply',
    };
    const invalid: NonNullable<OpenClawDispatchRecord['nativeTurns']>[] = [
      [
        { role: 'assessment', turn: accepted },
        { role: 'assessment', turn: accepted },
      ],
      [{ role: 'feedback', turn: accepted }],
      [{ role: 'assessment', turn: { ...accepted, message: undefined } }],
      [{ role: 'assessment', turn: { ...accepted, consumedByEventId: 'input' } }],
      [{ role: 'assessment', turn: { ...accepted, status: 'consumed' } }],
      [{ role: 'assessment', turn: { ...accepted, replyEventId: 'reply' } }],
      [{ role: 'assessment', turn: { ...accepted, executionModel: 'provider/model' } }],
      [{ role: 'assessment', turn: { ...accepted, failed: true } }],
      [{ role: 'assessment', turn: { ...completed, message: 'plan' } }],
      [{ role: 'assessment', turn: { ...completed, consumedByEventId: undefined } }],
      [{ role: 'assessment', turn: { ...completed, replyEventId: undefined } }],
    ];
    for (const nativeTurns of invalid) {
      await assert.rejects(
        store.exclusive(async (state, save) => {
          state.records[0]!.nativeTurns = nativeTurns;
          await save();
        }),
        /dispatch-state-invalid/,
      );
      assert.deepEqual(await rawState(store), before);
    }
  });

  it('should preserve native-run bounds across restart and reject malformed passes', async () => {
    const store = openclawStore(scope);
    const pass = {
      sessionKey: pending().sourceThreadId,
      sessionId: 'coordinator',
      runId: 'run-1',
      limit: 3,
      allowance: 2,
      candidates: [pending().intakeId],
      recovery: [],
      selected: [pending().id],
    };
    await store.exclusive(async (state, save) => {
      state.records.push(pending());
      state.openclawPasses = [pass];
      await save();
    });
    assert.deepEqual((await openclawStore(scope).read()).openclawPasses, [pass]);
    const before = await rawState(store);
    for (const passes of [
      [pass, pass],
      [{ ...pass, allowance: 4 }],
      [{ ...pass, allowance: 0 }],
      [{ ...pass, selected: [pending().id, pending().id] }],
      [{ ...pass, selected: ['d'.repeat(64)] }],
      [{ ...pass, recovery: ['d'.repeat(64)] }],
    ]) {
      await assert.rejects(
        store.exclusive(async (state, save) => {
          state.openclawPasses = passes;
          await save();
        }),
        /dispatch-state-invalid/,
      );
      assert.deepEqual(await rawState(store), before);
    }
    const codex = codexStore(scope);
    await seedState(codex, before!);
    await assert.rejects(codex.read(), /dispatch-state-invalid/);
  });

  it('should retain an uncertain creation across restart', async () => {
    const store = openclawStore(scope);
    await store.exclusive(async (state, save) => {
      state.records.push(prepared());
      await save();
    });
    const restarted = openclawStore(scope);
    const state = await restarted.read();
    assert.deepEqual(state.records[0], prepared());
  });

  it('should preserve recorded blockers without repairing workflow state on read', async () => {
    const store = codexStore(scope);
    const original = {
      ...pending(),
      threadId: 'native-chat',
      worktree: '/worktree',
      blocker: 'native-approval-denied',
      context: '{}',
      routing: '{}',
      effective: { status: 'verified' as const },
      project: {
        id: 'project',
        path: '/repo',
        commonDir: '/common',
        ref: 'main',
        commit: 'a'.repeat(40),
      },
      request: {
        title: 'issue',
        prompt: 'assess',
        model: 'model',
        thinking: 'high',
        target: {
          type: 'project' as const,
          projectId: 'project',
          environment: {
            type: 'worktree' as const,
            startingState: { type: 'branch' as const, branchName: 'main' },
          },
        },
      },
    };
    await store.exclusive(async (state, save) => {
      state.records.push(original);
      await save();
    });
    const before = await rawState(store);
    const restarted = codexStore(scope);
    const recovered = (await restarted.read()).records[0]!;

    assert.deepEqual(recovered.request, original.request);
    assert.equal(recovered.threadId, original.threadId);
    assert.equal(recovered.worktree, original.worktree);
    assert.deepEqual(await rawState(store), before);
    await restarted.exclusive(async (_state, save) => {
      await save();
    });
    assert.deepEqual((await codexStore(scope).read()).records[0], recovered);
    assert.deepEqual(await rawState(store), before);
  });

  it('should reject duplicate task identities and unverified creation bindings without replacing evidence', async () => {
    const store = openclawStore(scope);
    await store.exclusive(async (state, save) => {
      state.records.push(pending());
      await save();
    });
    const before = await rawState(store);
    for (const mutate of [
      (records: OpenClawDispatchRecord[]) => {
        records.push(pending());
      },
      (records: OpenClawDispatchRecord[]) => {
        records.push({ ...pending('d'.repeat(64)), issueKey: records[0]!.issueKey });
      },
      (records: OpenClawDispatchRecord[]) => {
        records[0] = { ...prepared(), worktree: '/different' };
      },
      (records: OpenClawDispatchRecord[]) => {
        records[0] = prepared();
        records[0].sessionCreation!.verified = true;
      },
    ]) {
      await assert.rejects(
        store.exclusive(async (state, save) => {
          mutate(state.records);
          await save();
        }),
        /dispatch-state-invalid/,
      );
      assert.deepEqual(await rawState(store), before);
    }
  });

  it('should reject foreign scope and invalid native requests without resetting evidence', async () => {
    const store = openclawStore(scope);
    for (const value of [
      {
        version: 4,
        scope: 'c'.repeat(64),
        records: [],
      },
      {
        version: 4,
        scope,
        resetGeneration: 'current',
        records: [{ ...prepared(), request: { ...prepared().request, agentId: 42 } }],
      },
      {
        version: 4,
        scope,
        resetGeneration: 'current',
        records: [
          { ...prepared(), request: { ...prepared().request, workspaceOverride: '/other' } },
        ],
      },
    ]) {
      await seedState(store, value);
      if (value.scope !== scope) await assert.rejects(store.read(), /dispatch-state-invalid/);
      else {
        const state = await store.read();
        assert.equal(state.records.length, 0);
        assert.equal(state.isolatedRecords?.[0]?.code, 'dispatch-task-record-invalid');
      }
      assert.deepEqual(await rawState(store), value);
    }
  });

  for (const runtime of ['codex', 'openclaw'] as const) {
    const makeStore = () => (runtime === 'codex' ? codexStore(scope) : openclawStore(scope));
    const healthy = (): OpenClawDispatchRecord => ({
      ...pending(),
      threadId: 'healthy-chat',
      worktree: '/healthy',
    });
    const damaged = () => ({
      ...pending('d'.repeat(64)),
      threadId: 'damaged-chat',
      worktree: '/damaged',
      createdAt: 'invalid',
      feedback: { unresolved: { destination: 'original', attempted: true } },
    });
    const write = async (store: ReturnType<typeof makeStore>, records: unknown[], extra = {}) => {
      const raw = { version: 4, scope, resetGeneration: 'initial', records, ...extra };
      await seedState(store, raw);
      return raw;
    };
    const task = <T>(session: string, run: () => T) => withDispatchTask(runtime, session, run);

    it(`should preserve unused ${runtime} fields while reading and saving current task data`, async () => {
      const store = makeStore();
      const record = {
        ...healthy(),
        routingNote: { obsolete: true },
        reservationVersion: 7,
        reset: { at: 1, by: 'operator', retiredDisplayHint: 'unused' },
      };
      await write(store, [record], { oldReport: 'unused' });
      assert.deepEqual((await store.read()).records, [record]);
      await store.transaction(async (state, save) => {
        state.records[0]!.context = 'current context';
        await save();
      });
      const saved = (await rawState(store))!;
      assert.deepEqual(saved.records, [{ ...record, context: 'current context' }]);
      assert.equal(Reflect.get(saved, 'oldReport'), 'unused');
      assert.equal((await store.inspectIntake()).storage.level, 'normal');
      await write(store, [{ ...record, reset: { at: 'not-a-time', by: 'operator' } }]);
      assert.equal((await store.read()).isolatedRecords?.length, 1);
    });

    it(`should checkpoint ${runtime} intake without blocking independent dispatch writes`, async () => {
      const store = makeStore();
      await write(store, [healthy()]);
      const checked = { at: 1, digest: 'a'.repeat(64) };
      await store.observeIntake(async (state, save) => {
        await store.exclusive(async (current, commit) => {
          current.records[0]!.context = 'independent work';
          await commit();
        }, false);
        state.checked = checked;
        await save();
      });
      assert.equal((await store.read()).records[0]!.context, 'independent work');
      await store.observeIntake(async (state, save) => {
        await store.observeIntake(async (winner, commit) => {
          winner.checked = { ...checked, at: 2 };
          await commit();
        });
        delete state.checked;
        await assert.rejects(save(), /private-state-snapshot-conflict/);
      });
      assert.equal((await store.read()).checked?.at, 2);
      await store.observeIntake(async (_state, save) => {
        await store.reset('new-generation');
        await assert.rejects(save(), /notification-reset-stale-operation/);
      });
    });

    it(`should inspect ${runtime} intake without interpreting another task's damaged effects`, async () => {
      const store = makeStore();
      await write(store, [healthy(), damaged()]);
      const before = await rawState(store);
      const result = await store.inspectIntake();
      assert.equal(result.storage.level, 'normal');
      assert.equal(result.storage.protectedRecords['active-workflow'], 2);
      assert.equal(result.issuePickup, undefined);
      assert.deepEqual(await rawState(store), before);
      await store.observeIntake(async (state, save) => {
        state.run = {
          id: 'scan',
          automationId: 'assignments',
          currentTimeIso: '2026-11-11T12:00:00Z',
          actions: 0,
        };
        await save();
      });
      assert.deepEqual((await rawState(store))!.records, [healthy(), damaged()]);
      await assert.rejects(
        store.exclusive(
          async (state, save) => {
            state.records = [];
            await save();
          },
          true,
          'intake-observation',
        ),
        /dispatch-intake-isolation-required/,
      );
      await task('healthy-chat', async () => {
        await store.transaction(async (state, save) => {
          state.records[0]!.context = 'independent work';
          await save();
        });
      });
      await assert.rejects(
        task('damaged-chat', () => store.read()),
        /dispatch-task-record-invalid/,
      );
      assert.deepEqual((await rawState(store))!.records[1], damaged());
      for (const extra of [{ scope: 'e'.repeat(64) }, { issuePickup: { invalid: true } }]) {
        await write(store, [healthy(), damaged()], extra);
        await assert.rejects(store.inspectIntake(), /dispatch-state-invalid/);
      }
    });

    it(`should keep independent ${runtime} coordinator work usable without rewriting damaged records`, async () => {
      const store = makeStore();
      const raw = await write(store, [damaged(), healthy()], { oldMetadata: 'retained' });
      await task(healthy().sourceThreadId, () =>
        store.transaction(async (state, save) => {
          assert.equal(state.records.length, 1);
          assert.equal(state.isolatedRecords?.[0]?.code, 'dispatch-task-record-invalid');
          assert.equal(
            (runtime === 'codex'
              ? codexCapacity({ records: [], isolatedRecords: state.isolatedRecords }, 3)
              : openClawCapacity({ records: [], isolatedRecords: state.isolatedRecords }, 3)
            ).occupied,
            1,
          );
          state.records[0]!.context = 'healthy progress';
          state.records.push({
            ...pending('f'.repeat(64)),
            threadId: 'new-chat',
            worktree: '/new',
          });
          await save();
          state.checked = { at: 10, digest: 'a'.repeat(64) };
          await save();
        }),
      );
      const saved = (await rawState(store))!;
      assert.deepEqual(saved.records[0], raw.records[0]);
      assert.equal(saved.records[1]!.context, 'healthy progress');
      assert.equal(saved.records[2]!.threadId, 'new-chat');
      assert.equal(Reflect.get(saved, 'oldMetadata'), 'retained');
      assert.equal(Reflect.get(saved, 'isolatedRecords'), undefined);
      await assert.rejects(
        store.transaction(async (state, save) => {
          state.records.push({ ...pending('e'.repeat(64)), worktree: '/damaged' });
          await save();
        }),
        /dispatch-task-ownership-unresolved/,
      );
      assert.equal((await rawState(store))!.records.length, 3);
    });

    it(`should isolate a healthy ${runtime} task and preserve damaged records and uncertain effects`, async () => {
      const store = makeStore();
      const raw = await write(store, [healthy(), damaged()]);
      assert.equal((await store.read()).isolatedRecords?.length, 1);
      await task('healthy-chat', async () => {
        assert.deepEqual((await store.read()).records, [healthy()]);
        await store.transaction(async (state, save) => {
          state.records[0]!.context = 'verified progress';
          await save();
          state.records[0]!.blocker = 'second checkpoint';
          await save();
        });
      });
      const saved = (await rawState(store))!;
      assert.deepEqual(saved.records[1], raw.records[1]);
      assert.equal(saved.records[0]!.context, 'verified progress');
      assert.equal(saved.records[0]!.blocker, 'second checkpoint');
      await assert.rejects(
        task('damaged-chat', () => store.read()),
        /dispatch-task-record-invalid/,
      );
      await assert.rejects(
        task('unknown-chat', () => store.read()),
        /dispatch-task-ownership-unresolved/,
      );
    });

    const delivery = () => ({
      id: 'c'.repeat(64),
      binding: {
        repositoryId: 'repository',
        issueId: 'damaged-issue',
        threadId: 'damaged-chat',
        worktree: '/damaged',
        branch: 'damaged-branch',
        base: 'main',
        head: 'f'.repeat(40),
        authorId: 'author',
      },
      creationAttempted: true,
      reconciled: false,
      title: 'original title',
      pendingPush: { previousHead: '', head: 'f'.repeat(40) },
    });

    it(`should preserve unrelated malformed ${runtime} delivery payloads during healthy progress`, async () => {
      const store = makeStore();
      for (const payload of [
        { ...delivery(), title: 42 },
        { ...delivery(), body: { damaged: true } },
        { ...delivery(), pendingPush: { previousHead: '', head: 42 } },
        { ...delivery(), contentUpdate: { title: 42 } },
      ]) {
        const other = {
          ...pending('d'.repeat(64)),
          threadId: 'damaged-chat',
          worktree: '/damaged',
          delivery: payload,
        };
        const raw = await write(store, [healthy(), other]);
        await store.transaction(async (state) => {
          assert.deepEqual(state.records, [healthy()]);
          assert.equal(state.isolatedRecords?.[0]?.id, other.id);
        });
        await task('healthy-chat', async () => {
          assert.deepEqual((await store.read()).records, [healthy()]);
          await store.transaction(async (state, save) => {
            state.records[0]!.blocker = 'healthy progress';
            await save();
          });
        });
        const saved = (await rawState(store))!;
        assert.equal(saved.records[0]!.blocker, 'healthy progress');
        assert.deepEqual(saved.records.slice(1), raw.records.slice(1));
        await assert.rejects(
          task('damaged-chat', () => store.read()),
          /dispatch-task-record-invalid/,
        );
      }
    });

    it(`should reject ${runtime} delivery ownership damage and overlaps without touching payloads`, async () => {
      const store = makeStore();
      for (const binding of [
        { ...delivery().binding, worktree: '/healthy' },
        { ...delivery().binding, threadId: 'healthy-chat' },
        { ...delivery().binding, branch: undefined },
        { ...delivery().binding, worktree: 42 },
      ]) {
        await write(store, [
          healthy(),
          { ...damaged(), delivery: { ...delivery(), binding, title: 42 } },
        ]);
        const before = await rawState(store);
        await assert.rejects(
          task('healthy-chat', () =>
            store.transaction(async () => {
              assert.fail('unsafe effect entered');
            }),
          ),
          /dispatch-task-ownership-unresolved/,
        );
        assert.deepEqual(await rawState(store), before);
      }
    });

    it(`should reject ${runtime} task edits when a row key disagrees with the stored task id`, async () => {
      const store = makeStore();
      const raw = await write(store, [
        healthy(),
        damaged(),
        { ...damaged(), threadId: 'third-chat' },
      ]);
      await assert.rejects(
        task('healthy-chat', () =>
          store.transaction(async () => assert.fail('unsafe edit entered')),
        ),
        /dispatch-state-invalid/,
      );
      assert.deepEqual(await rawState(store), raw);
    });

    it(`should isolate ${runtime} progress from collisions and broken links between unrelated records`, async () => {
      const store = makeStore();
      const third = { ...pending('f'.repeat(64)), threadId: 'third-chat', worktree: '/third' };
      for (const pair of [
        [damaged(), { ...third, issueKey: damaged().issueKey }],
        [{ ...damaged(), supersededBy: third.id }, third],
      ]) {
        const raw = await write(store, [healthy(), ...pair]);
        await assert.rejects(store.read(), /dispatch-state-invalid/);
        await assert.rejects(
          store.transaction(async () => assert.fail('shared operation entered')),
          /dispatch-state-invalid/,
        );
        await task('healthy-chat', () =>
          store.transaction(async (state, save) => {
            assert.deepEqual(state.records, [healthy()]);
            state.records[0]!.blocker = 'independent progress';
            await save();
          }),
        );
        const saved = (await rawState(store))!;
        assert.equal(saved.records[0]!.blocker, 'independent progress');
        assert.deepEqual(saved.records.slice(1), raw.records.slice(1));
        const before = await rawState(store);
        await assert.rejects(
          task('healthy-chat', () =>
            store.transaction(async (state, save) => {
              state.discoveryCheckedAt = 2;
              await save();
            }),
          ),
          /dispatch-task-isolation-required/,
        );
        await assert.rejects(
          task('healthy-chat', () =>
            store.transaction(async (state, save) => {
              state.records[0]!.worktree = '/damaged';
              await save();
            }),
          ),
          /dispatch-task-ownership-unresolved/,
        );
        assert.deepEqual(await rawState(store), before);
      }
    });

    it(`should recheck ${runtime} dependencies after a concurrent ownership change`, async () => {
      const store = makeStore();
      const raw = await write(store, [
        healthy(),
        damaged(),
        {
          ...pending('f'.repeat(64)),
          issueKey: damaged().issueKey,
          threadId: 'third-chat',
        },
      ]);
      await assert.rejects(
        task('healthy-chat', () =>
          store.transaction(async (state, save) => {
            state.records[0]!.blocker = 'must not commit';
            raw.records[1] = { ...damaged(), worktree: '/healthy' };
            await seedState(store, raw);
            await save();
          }),
        ),
        /dispatch-task-ownership-unresolved/,
      );
      assert.deepEqual(await rawState(store), raw);
    });

    it(`should retain shared and unresolved ${runtime} ownership protections`, async () => {
      const store = makeStore();
      for (const other of [
        { ...damaged(), worktree: '/healthy' },
        { ...damaged(), worktree: '/unrelated/../healthy' },
        { ...damaged(), worktree: '/healthy/nested' },
        { ...damaged(), threadId: 'healthy-chat' },
        { ...damaged(), issueKey: healthy().issueKey },
        { ...damaged(), id: undefined },
        { ...damaged(), issueKey: undefined },
        { ...damaged(), predecessorId: healthy().id },
        { ...damaged(), worktree: 12 },
      ]) {
        await write(store, [healthy(), other]);
        const before = await rawState(store);
        await assert.rejects(
          task('healthy-chat', () => store.transaction(async (_state, save) => save())),
          /dispatch-(?:state-invalid|task-ownership-unresolved)/,
        );
        assert.deepEqual(await rawState(store), before);
      }
      await write(store, [healthy(), damaged()], { scope: 'e'.repeat(64) });
      await assert.rejects(
        task('healthy-chat', () => store.read()),
        /dispatch-state-invalid/,
      );
    });

    it(`should protect ${runtime} branch and pull request ownership before effects`, async () => {
      const store = makeStore();
      const issueBranch =
        runtime === 'codex'
          ? { issueBranch: { attemptId: healthy().id, name: 'shared-branch', phase: 'ready' } }
          : { adoptedLocalBranch: 'shared-branch' };
      const otherBranch =
        runtime === 'codex'
          ? { issueBranch: { attemptId: damaged().id, name: 'shared-branch', phase: 'ready' } }
          : { adoptedLocalBranch: 'shared-branch' };
      for (const [owner, other] of [
        [
          { ...healthy(), ...issueBranch },
          { ...damaged(), ...otherBranch },
        ],
        [
          { ...healthy(), pullRequestLink: { pullRequestNodeId: 'same-pr', pullRequestNumber: 7 } },
          { ...damaged(), pullRequestLink: { pullRequestNodeId: 'same-pr', pullRequestNumber: 7 } },
        ],
      ]) {
        await write(store, [owner, other]);
        const before = await rawState(store);
        await assert.rejects(
          task('healthy-chat', () =>
            store.transaction(async () => {
              assert.fail('unsafe operation entered');
            }),
          ),
          /dispatch-task-ownership-unresolved/,
        );
        assert.deepEqual(await rawState(store), before);
      }
    });

    it(`should refuse ${runtime} ownership aliases even when the outer record names differ`, async () => {
      const store = makeStore();
      const manualIssue = {
        id: damaged().id,
        scope,
        receiving: { nodeId: 'receiver', login: 'receiver' },
        repository: {
          nodeId: 'repository',
          databaseId: 1,
          owner: { login: 'owner', nodeId: 'owner' },
          name: 'repo',
        },
        issue: { nodeId: 'issue', databaseId: 1, number: 1 },
        initiation: { session: 'other-coordinator' },
        selections: { assessment: { damaged: true } },
      };
      const owner = { ...healthy(), issueKey: issueKey(manualIssue) };
      await write(store, [owner, { ...damaged(), manualIssue }]);
      const before = await rawState(store);
      await assert.rejects(
        task('healthy-chat', () =>
          store.transaction(async () => {
            assert.fail('aliased issue effect entered');
          }),
        ),
        /dispatch-task-ownership-unresolved/,
      );
      assert.deepEqual(await rawState(store), before);
    });

    it(`should prohibit unrelated ${runtime} mutations through an isolated view`, async () => {
      const store = makeStore();
      await write(store, [healthy(), damaged()]);
      const before = await rawState(store);
      for (const change of [
        (state: { records: unknown[]; discoveryCheckedAt?: number }) => {
          state.records = [];
        },
        (state: { records: unknown[]; discoveryCheckedAt?: number }) => {
          state.records.push(pending('f'.repeat(64)));
        },
        (state: { records: unknown[]; discoveryCheckedAt?: number }) => {
          state.discoveryCheckedAt = 100;
        },
      ]) {
        await assert.rejects(
          task('healthy-chat', () =>
            store.transaction(async (state, save) => {
              change(state);
              await save();
            }),
          ),
          /dispatch-task-isolation-required/,
        );
        assert.deepEqual(await rawState(store), before);
      }
      await assert.rejects(
        task('healthy-chat', () =>
          store.transaction(async (state, save) => {
            state.records[0]!.worktree = '/damaged';
            await save();
          }),
        ),
        /dispatch-task-ownership-unresolved/,
      );
      assert.deepEqual(await rawState(store), before);
    });

    it(`should preserve concurrent ${runtime} opaque updates and reject stale owner writes`, async () => {
      const store = makeStore();
      const raw = await write(store, [healthy(), damaged()]);
      await task('healthy-chat', () =>
        store.transaction(async (state, save) => {
          state.records[0]!.blocker = 'progress';
          raw.records[1] = {
            ...damaged(),
            feedback: { unresolved: { destination: 'new evidence', attempted: true } },
          };
          await seedState(store, raw);
          await save();
        }),
      );
      const saved = (await rawState(store))!;
      assert.deepEqual(saved.records[1], raw.records[1]);
      await assert.rejects(
        task('healthy-chat', () =>
          store.transaction(async (state, save) => {
            state.records[0]!.context = 'stale';
            await task('healthy-chat', () =>
              makeStore().transaction(async (other, commit) => {
                other.records[0]!.context = 'fresh';
                await commit();
              }),
            );
            await save();
          }),
        ),
        /private-state-snapshot-conflict/,
      );
      assert.equal((await rawState(store))!.records[0]!.context, 'fresh');
    });
  }

  it('should serialize competing writers and preserve the first creation intent', async () => {
    const store = openclawStore(scope);
    await store.exclusive(async (state, save) => {
      state.records.push(prepared());
      await save();
      await assert.rejects(
        openclawStore(scope).exclusive(async () => assert.fail('second writer entered')),
        { code: 'private-state-file-lock-busy' },
      );
    });
    assert.equal((await store.read()).records.length, 1);
  });

  it('should merge independent writers without holding the journal during external work', async () => {
    const store = openclawStore(scope);
    await store.exclusive(async (state, save) => {
      state.records.push(pending());
      await save();
    });
    await store.transaction(async (state, save) => {
      const retained = state.records[0]!;
      retained.context = 'outer observation';
      await openclawStore(scope).transaction(async (other, commit) => {
        other.records[0]!.blocker = 'inner observation';
        other.records.push(pending('c'.repeat(64)));
        await commit();
      });
      await save();
      assert.equal(state.records[0], retained);
      assert.equal(retained.blocker, 'inner observation');
      assert.equal(state.records.length, 2);
    });
    assert.equal((await store.read()).records[0]!.context, 'outer observation');
  });

  it('reads committed state under a held lease and rejects a claim after reset', async () => {
    const writer = openclawStore(scope);
    const reader = new OpenClawDispatchStore(
      scope,
      sqliteDispatchPersistence((await sqliteAgentFixture(root, 'openclaw')).agent, scope),
    );
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const writing = writer.exclusive(async (state) => {
      state.records.push(pending());
      held.resolve();
      await release.promise;
    });
    await held.promise;
    let effects = 0;
    try {
      await assert.rejects(
        reader.transaction(async (state, save) => {
          assert.equal(state.records.length, 0);
          release.resolve();
          await writing;
          await writer.reset('after-read');
          state.records.push(pending());
          await save();
          effects++;
        }),
        /notification-reset-stale-operation/,
      );
    } finally {
      release.resolve();
      await writing;
    }
    assert.equal(effects, 0);
    assert.deepEqual((await writer.read()).records, []);
  });

  it('should honor cancellation before entering the transaction callback', async () => {
    const store = codexStore(scope);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const held = store.exclusive(async () => {
      entered.resolve();
      await release.promise;
    });
    await entered.promise;
    const controller = new AbortController();
    const other = codexStore(scope);
    const pending = other.transaction(async () => assert.fail('cancelled transaction entered'), {
      signal: controller.signal,
    });
    controller.abort(new Error('cancelled transaction'));
    try {
      await assert.rejects(pending, /cancelled transaction/);
    } finally {
      release.resolve();
      await held;
    }
    await other.exclusive(async () => {});
  });

  it('should refresh durable checkpoints without treating omitted optional fields as competing edits', async () => {
    const store = codexStore(scope);
    await store.exclusive(async (state, save) => {
      state.records.push(pending());
      await save();
    });
    await store.transaction(
      async (state, save) => {
        state.records[0]!.context = undefined;
        state.records[0]!.blocker = 'updated';
        await save();
        await save();
        state.records[0]!.blocker = 'next checkpoint';
        await save();
      },
      codexCommit(1, pending().id),
    );
    const saved = (await store.read()).records[0]!;
    assert.equal(saved.blocker, 'next checkpoint');
    assert.equal(Object.hasOwn(saved, 'context'), false);
  });

  it('should reject an identical concurrent reservation before either caller can duplicate its side effect', async () => {
    const store = openclawStore(scope);
    await store.exclusive(async (state, save) => {
      state.records.push(pending());
      await save();
    });
    let effects = 0;
    await assert.rejects(
      store.transaction(async (state, save) => {
        Object.assign(state.records[0]!, prepared());
        await openclawStore(scope).transaction(async (other, commit) => {
          Object.assign(other.records[0]!, prepared());
          await commit();
          effects++;
        });
        await save();
        effects++;
      }),
      /private-state-snapshot-conflict/,
    );
    assert.equal(effects, 1);
    assert.deepEqual((await store.read()).records[0], prepared());
  });

  it('should preserve changed authority and conflicting results instead of saving a stale snapshot', async () => {
    const store = openclawStore(scope);
    await store.exclusive(async (state, save) => {
      state.records.push(pending());
      await save();
    });
    for (const change of [{ manifestDigest: 'revised' }, { context: 'new evidence' }]) {
      await assert.rejects(
        store.transaction(async (state, save) => {
          state.records[0]!.context = 'stale evidence';
          await store.exclusive(async (fresh, commit) => {
            Object.assign(fresh.records[0]!, change);
            await commit();
          });
          await save();
        }),
        /private-state-snapshot-conflict/,
      );
      assert.notEqual((await store.read()).records[0]!.context, 'stale evidence');
    }
  });
});
