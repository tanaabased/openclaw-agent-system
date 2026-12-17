import { Value } from 'typebox/value';
import {
  directRow,
  directValue,
  instanceRow,
  instanceValue,
  pickupRow,
  pickupValue,
  sidebarRow,
  sidebarValue,
  type DirectEntry,
  type DirectEntrySelection,
  maximumDirectEntryBytes,
} from './local-operation-rows.ts';
import {
  draftRow,
  draftValue,
  claimRow,
  claimValue,
  resetRow,
  resourceRow,
} from './recovery-rows.ts';
import { implementationEntriesSchema } from '../tasks/implementation/implementation-entry-state.ts';
import { entriesSchema as retirementEntriesSchema } from '../tasks/retirement/native-retirement.ts';
import type { ReplyDraft, ReplyInput } from '../tasks/feedback/reply-store.ts';
import {
  dispatchStorageBytes,
  dispatchStorageViolation,
} from '../tasks/dispatch/dispatch-storage.ts';
import type { NotificationResetRecord } from '../notification-reset-state.ts';
import type { PickupEnrollment } from '../issue-pickup-enrollment.ts';
import {
  intakeRecordRow,
  intakeStateRow,
  dispatchRecordRow,
  dispatchRecordFields,
  dispatchStateRow,
  intakeRecordValue,
  intakeStateValue,
  dispatchRecordValue,
  dispatchStateValue,
} from './journal-rows.ts';
import {
  registrationRecord,
  registrationRow,
  scheduleHeader,
  scheduleHeaderRow,
} from './automation-rows.ts';
import type { GitHubIdentity } from '../../channels/github/provider/work-item.ts';
import { agentWorkflowLockPath, type AgentLockFamily } from './workflow-lock.ts';
import { threadRecordFromRow, validThreadRecord } from '../automations/automation-threads.ts';
import { maximumLedgerBytes, type RegistrationLedger } from './automation-backend.ts';
import { AutomationError, CodexAutomationError } from '../automations/automation-errors.ts';
import {
  pickupDispatchScope,
  type DiscoveryCheckpoint,
  type DispatchEnvelope,
} from './dispatch-backend.ts';
import { reconcilePickupState } from '../issue-pickup-reconcile.ts';
import { normalizeDispatchPickup } from '../tasks/dispatch/dispatch-state.ts';
import {
  DispatchSnapshotConflict,
  isDispatchSnapshotConflict,
  rememberWriters,
  priorWriters,
} from '../tasks/dispatch/dispatch-snapshot-conflict.ts';
import { snapshotGuard } from '../../core/merge-state-snapshot.ts';
import { assertPrivateStateLocksHeld } from '../../core/private-state-lock-context.ts';
import { constants, openSync, closeSync, fstatSync, lstatSync, type Stats } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { replyPublicationKey, replyPublicationReserved } from './reply-publication.ts';
import { isDeepStrictEqual } from 'node:util';
import { backup, DatabaseSync } from 'node:sqlite';

import { and, eq, gte, getTableColumns, inArray, sql } from 'drizzle-orm';
import { omit } from 'lodash-es';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { drizzle } from 'drizzle-orm/node-sqlite';
import { migrateSync, sqliteTable, text } from 'drizzle-orm/sqlite-core';

import ensurePrivateStateDirectories, {
  assertPrivateDirectory,
} from '../../core/ensure-private-state-directories.ts';
import packageMetadata from '../../package.json' with { type: 'json' };
import * as agentTables from './schema.ts';
import * as installationTables from './installation-schema.ts';
import sqliteRecords from './sqlite-records.ts';
import { launcherTableStatement, sqliteMigrationPlan } from './sqlite-migrations.ts';
import type { AgentRows, InstallationRows } from './workflow-records.ts';
import {
  automationThreads,
  automationReports,
  automationRegistrations,
  automationState,
  githubIdentityPins,
  replyDrafts,
  pathProjections,
  pickupEnrollments,
  directEntries,
  dispatchRecords,
  dispatchState,
  intakeRecords,
  intakeState,
  notificationResets,
  notificationResetResources,
} from './schema.ts';
import {
  assignmentClaims,
  codexLaunchers,
  codexScheduleOwners,
  instances,
  managedRepositories,
  sidebarPlacements,
} from './installation-schema.ts';
import {
  maximumClaimBytes,
  type AssignmentClaimState,
} from '../tasks/dispatch/assignment-claim-store.ts';
import type {
  BoundStorage,
  SidebarPlacementChange,
  SqliteInstallation,
  StorageSchema,
} from './storage-lifecycle.ts';
import { IntakeError, type IntakeState } from '../../channels/github/intake/record-store.ts';
import type { RepositoryRecord } from '../../tools/git/repository-service.ts';
import nodeErrorCode from '../../utils/node-error-code.ts';
import {
  AgentSystemLifecycleError,
  type AgentSystemLifecycleFinding,
  type AgentSystemLifecycleOutcome,
} from '../../core/lifecycle-registry.ts';

function checkAutomationThreads(client: DatabaseSync) {
  const db = drizzle({ client });
  const table = automationThreads;
  // Decode JSON after reading scope and key so a malformed row remains identifiable.
  const data = sql<string>`${table.data}`;
  const rows = db
    .select({ ...getTableColumns(table), data })
    .from(table)
    .all();
  for (const row of rows) {
    try {
      const payload = JSON.parse(row.data);
      const record = threadRecordFromRow({ ...row, data: payload });
      if (validThreadRecord(record) && record.key === row.id) continue;
    } catch {
      // Preserve the failing key when decoding fails.
    }
    throw new AgentSystemLifecycleError(
      'agent-storage',
      'automation-thread-ownership-invalid',
      `invalid automation_threads record (scope=${row.scope}, key=${row.id})`,
    );
  }
}

/** Inspect the same per-conversation collection as DirectEntryStore. */
function checkDirectEntries(client: DatabaseSync) {
  const { scope, kind, id } = directEntries;
  const db = drizzle({ client });
  const rawData = sql<string>`${directEntries.data}`;
  for (const group of db.selectDistinct({ scope, kind }).from(directEntries).all()) {
    const key = and(eq(scope, group.scope), eq(kind, group.kind));
    // Decode JSON after reading the key so malformed payloads retain an actionable diagnostic.
    const rows = db
      .select({ ...getTableColumns(directEntries), data: rawData })
      .from(directEntries)
      .where(key)
      .orderBy(id)
      .all();
    function invalid(rowId: string, field: string): never {
      throw new AgentSystemLifecycleError(
        'agent-storage',
        group.kind + '-state-invalid',
        `direct_operations (scope=${group.scope}, kind=${group.kind}, id=${rowId}) has invalid ${field}`,
      );
    }
    const schema =
      group.kind === 'implementation' ? implementationEntriesSchema : retirementEntriesSchema;
    const entries = rows.map((row) => {
      if (group.kind !== 'implementation' && group.kind !== 'native-retirement')
        invalid(row.id, 'kind');
      let payload;
      try {
        payload = JSON.parse(row.data);
      } catch {
        return invalid(row.id, 'JSON');
      }
      try {
        return directValue({ ...row, data: payload });
      } catch {
        const retained = group.kind === 'implementation' ? 'checkout' : 'source';
        return invalid(row.id, payload?.[retained] === undefined ? retained : 'stored columns');
      }
    });
    if (!Value.Check(schema, entries)) {
      const error = Value.Errors(schema, entries)[0]!;
      const [, index, ...path] = error.instancePath.split('/');
      if (error.keyword === 'required') path.push(...error.params.requiredProperties);
      if (error.keyword === 'maxItems')
        invalid(
          rows[error.params.limit]!.id,
          `entry count (maximum ${error.params.limit} per scope and kind)`,
        );
      invalid(rows[Number(index) || 0]!.id, path.join('.') || error.keyword);
    }
  }
}

const restoreScheduleSource =
  'Restore the matching agent-system.sqlite from backup before running Install.';

class SqliteDatabase {
  readonly path: string;

  constructor(
    protected readonly root: string,
    private readonly filename: string,
    private readonly component: 'agent-storage' | 'agent-system-storage',
    private readonly migrationsFolder: string,
    private readonly verifyFresh?: () => Promise<void>,
  ) {
    this.path = join(root, filename);
  }

  /** Routine record operations never create a database. */
  protected async use<T>(
    readOnly: boolean,
    operation: (db: ReturnType<typeof drizzle>) => T | Promise<T>,
  ) {
    await this.checkDirectory();
    const { db } = await this.connect(false, readOnly);
    try {
      return await operation(db);
    } finally {
      db.$client.close();
    }
  }

  protected async checkDirectory() {
    assertPrivateDirectory(await lstat(this.root), {
      currentUid: process.getuid?.(),
      label: 'agent storage',
    });
  }

  protected async withCheckedFile<T>(
    create: boolean,
    readOnly: boolean,
    run: (empty: boolean) => T,
  ) {
    const flags =
      (readOnly ? constants.O_RDONLY : constants.O_RDWR) |
      constants.O_NOFOLLOW |
      constants.O_NONBLOCK;
    const file = await open(this.path, create ? flags | constants.O_CREAT : flags, 0o600);
    try {
      const stat = await file.stat();
      this.checkFile(stat);
      return run(stat.size === 0);
    } finally {
      await file.close();
    }
  }

  protected checkFile(stat: Stats) {
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      (stat.mode & 0o077) !== 0 ||
      stat.uid !== process.getuid?.()
    )
      throw new Error('agent storage requires a private, owned database file');
  }

  private async connect(create: boolean, readOnly = false) {
    return this.withCheckedFile(create, readOnly, (empty) => ({
      db: drizzle({ client: new DatabaseSync(this.path, { readOnly, timeout: 5000 }) }),
      empty,
    }));
  }

  async exportSnapshot(destination: string) {
    await this.checkDirectory();
    const { db } = await this.connect(false, true);
    try {
      await (await open(destination, 'wx', 0o600)).close();
      await backup(db.$client, destination);
    } finally {
      db.$client.close();
    }
  }

  protected migrations() {
    return readMigrationFiles({ migrationsFolder: this.migrationsFolder });
  }

  protected migrationPlan(client: DatabaseSync, migrations = this.migrations()) {
    return sqliteMigrationPlan(client, migrations, this.component);
  }

  private checkWorkflowRecords(client: DatabaseSync) {
    if (this.component !== 'agent-storage') return;
    const orphan = client
      .prepare(
        'SELECT scope, id FROM automation_registrations r ' +
          'WHERE NOT EXISTS (SELECT 1 FROM automation_state h WHERE h.scope = r.scope) LIMIT 1',
      )
      .get();
    if (orphan)
      throw new AgentSystemLifecycleError(
        this.component,
        'automation-ownership-invalid',
        'automation registration ' + orphan.id + ' has no schedule owner in scope ' + orphan.scope,
      );
    checkAutomationThreads(client);
    checkDirectEntries(client);
    for (const family of ['intake', 'dispatch'] as const) {
      const records = family + '_records';
      const headers = family + '_state';
      // OpenClaw pickup prefixes the SQL key while the header retains the original scope.
      const prefix = family === 'dispatch' ? pickupDispatchScope('') : '';
      const invalid = client
        .prepare(
          `
        SELECT scope FROM ${headers}
        WHERE CASE WHEN json_valid(data) THEN
          json_type(data, '$.scope') IS NOT 'text'
          OR json_extract(data, '$.scope') IS NOT CASE
            WHEN instr(scope, :prefix) = 1 THEN substr(scope, length(:prefix) + 1)
            ELSE scope END
        ELSE 1 END
        UNION ALL
        SELECT scope FROM ${records} AS r
        WHERE NOT EXISTS (SELECT 1 FROM ${headers} AS h WHERE h.scope = r.scope)
           OR CASE WHEN json_valid(r.data) THEN
             json_type(r.data, '$.id') IS NOT 'text' OR json_extract(r.data, '$.id') IS NOT id
             OR (:intake AND (json_type(r.data, '$.scope') IS NOT 'text'
                              OR json_extract(r.data, '$.scope') IS NOT scope))
           ELSE 1 END
        LIMIT 1`,
        )
        .get({ prefix, intake: Number(family === 'intake') });
      if (invalid) {
        const code = family + '-state-invalid';
        throw new AgentSystemLifecycleError(
          this.component,
          code,
          code + ' in scope ' + invalid.scope,
        );
      }
    }
  }

  async inspect(migrationOnly = false): Promise<AgentSystemLifecycleFinding> {
    const component = this.component;
    const remediation = 'run Agent System install';
    try {
      let connection;
      try {
        await this.checkDirectory();
        connection = await this.connect(false, true);
      } catch (error) {
        if (nodeErrorCode(error) !== 'ENOENT') throw error;
        await this.verifyFresh?.();
        return {
          component,
          code: component + '-missing',
          status: 'drift',
          message: '`' + this.filename + '` is missing',
          remediation,
        };
      }
      const client = connection.db.$client;
      try {
        client.exec('BEGIN');
        const { kind, pending } = this.migrationPlan(client);
        if (kind === 'fresh') await this.verifyFresh?.();
        else if (!migrationOnly && !pending.length) this.checkWorkflowRecords(client);
        if (pending.length)
          return {
            component,
            code: component + '-migrations-pending',
            status: 'drift',
            storageMigration: { database: this.filename, pending: pending.map(({ name }) => name) },
            message:
              '`' +
              this.filename +
              '` has pending migrations for Agent System ' +
              packageMetadata.version +
              ': ' +
              pending.map((m) => m.name).join(', '),
            remediation,
          };
        return {
          component,
          code: component + '-ready',
          status: 'healthy',
          message: '`' + this.filename + '` is ready',
        };
      } finally {
        client.close();
      }
    } catch (error) {
      return {
        component,
        code:
          error instanceof AgentSystemLifecycleError
            ? error.code
            : component + '-inspection-failed',
        status: 'blocked',
        message:
          'cannot inspect `' +
          this.filename +
          '`' +
          ': ' +
          (error instanceof Error ? error.message : String(error)),
      };
    }
  }

  protected async createConnection() {
    await ensurePrivateStateDirectories({
      directories: [this.root],
      currentUid: process.getuid?.(),
      label: 'agent storage',
    });
    return this.connect(true);
  }

  async install(): Promise<AgentSystemLifecycleOutcome> {
    if (this.verifyFresh) {
      const missing = await lstat(this.path).then(
        () => false,
        (error: unknown) => {
          if (nodeErrorCode(error) !== 'ENOENT') throw error;
          return true;
        },
      );
      if (missing) await this.verifyFresh();
    }
    const { db, empty } = await this.createConnection();
    try {
      const client = db.$client;
      const migrations = this.migrations();
      // Read the journal and schema from one snapshot while another installer may commit.
      const before = db.transaction(() => this.migrationPlan(client, migrations));
      if (before.pending.length) {
        // Keep competing installers out between rechecking history and running Drizzle.
        client.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT');
      }
      const plan = before.pending.length ? this.migrationPlan(client, migrations) : before;
      if (plan.kind === 'fresh') await this.verifyFresh?.();
      if (plan.pending.length) migrateSync(migrations, db._.session);
      db.transaction(() => this.checkWorkflowRecords(client));
      const changes = db.$client.prepare('SELECT total_changes() AS changes').get()?.changes;
      return {
        component: this.component,
        code: this.component + '-ready',
        status: changes ? (empty ? 'created' : 'updated') : 'unchanged',
        message: '`' + this.filename + (changes && !empty ? '` updated' : '` is ready'),
      };
    } finally {
      db.$client.close();
    }
  }
}

type JournalTable = typeof intakeRecords | typeof dispatchRecords | typeof automationRegistrations;
type JournalRow = AgentRows['intakeRecords' | 'dispatchRecords' | 'automationRegistrations'];
type Transaction = Parameters<Parameters<ReturnType<typeof drizzle>['transaction']>[0]>[0];

function byPosition(a: { position: number }, b: { position: number }) {
  return a.position - b.position;
}

function readRegistrationRows(tx: Transaction, scope: string, selector?: string | { id: string }) {
  const query = tx
    .select()
    .from(automationRegistrations)
    .where(
      and(
        eq(automationRegistrations.scope, scope),
        selector === undefined
          ? undefined
          : typeof selector === 'string'
            ? eq(automationRegistrations.nativeId, selector)
            : eq(automationRegistrations.id, selector.id),
      ),
    );
  return selector === undefined
    ? query.orderBy(automationRegistrations.position).all()
    : query.all().sort(byPosition);
}

function readScheduleHeader(tx: Transaction, scope: string) {
  const row = tx.select().from(automationState).where(eq(automationState.scope, scope)).get();
  return row && scheduleHeader(row);
}

function readScheduleLedger(tx: Transaction, scope: string, selector?: string | { id: string }) {
  const header = readScheduleHeader(tx, scope);
  const records = readRegistrationRows(tx, scope, selector).map(registrationRecord);
  if (!header && !records.length) return undefined;
  if (header?.scope !== scope) throw new Error('automation-ownership-invalid');
  return { ...header, records };
}

function readIdentityPins(
  db: Pick<Transaction, 'select'>,
  scope: string,
): Record<string, GitHubIdentity> {
  const rows = db
    .select()
    .from(githubIdentityPins)
    .where(eq(githubIdentityPins.scope, scope))
    .all();
  return Object.fromEntries(
    rows.map(({ id, nodeId, login, type }) => [id, { nodeId, login, type }]),
  );
}

// Both checks run in the same SQLite write transaction as the dispatch record update.
function custodyInputs(records: DispatchEnvelope['records']) {
  return new Map(
    records.map((r) => [
      r.id,
      [
        r.worktree,
        r.retirement?.worktreeRemovalAttemptedAt,
        r.retirement?.worktreeRemovedAt,
      ] as const,
    ]),
  );
}

// Codex binding and schedule checks can run before Install migrates the database.
function hasColumn(client: DatabaseSync, table: string, column: string) {
  return !!client.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name = ?').get(table, column);
}

const baselineLaunchers = sqliteTable('codex_launchers', {
  id: text().notNull(),
  path: text().notNull(),
  sha256: text().notNull(),
});

function launcherTable(client: DatabaseSync) {
  return hasColumn(client, 'codex_launchers', 'path') ? baselineLaunchers : codexLaunchers;
}

function reserveInstallationCheckout(
  client: DatabaseSync,
  path: string,
  agent: string,
  owner: string,
  kind: string,
) {
  client
    .prepare(
      'INSERT INTO installation.checkout_owners(checkout_path,agent_id,owner_key,operation_kind) VALUES (?,?,?,?) ON CONFLICT(checkout_path) DO NOTHING',
    )
    .run(path, agent, owner, kind);
  if (
    !client
      .prepare(
        'SELECT 1 FROM installation.checkout_owners WHERE checkout_path=? AND agent_id=? AND owner_key=? AND operation_kind=?',
      )
      .get(path, agent, owner, kind)
  )
    throw new Error('worktree-custody-pending');
}

function releaseInstallationCheckout(
  client: DatabaseSync,
  path: string,
  agent: string,
  owner: string,
  kind: string,
) {
  client
    .prepare(
      'DELETE FROM installation.checkout_owners WHERE checkout_path=? AND agent_id=? AND owner_key=? AND operation_kind=?',
    )
    .run(path, agent, owner, kind);
}

function assertCheckoutCustody(
  installation: SqliteInstallationStore,
  client: DatabaseSync,
  agent: string,
  tx: Transaction,
  scope: string,
  records: DispatchEnvelope['records'],
  before: ReturnType<typeof custodyInputs>,
) {
  const affected = records.filter((r) => {
    const old = before.get(r.id);
    return (
      r.worktree &&
      (!old ||
        old[0] !== r.worktree ||
        old[1] !== r.retirement?.worktreeRemovalAttemptedAt ||
        old[2] !== r.retirement?.worktreeRemovedAt)
    );
  });
  if (!affected.length) return;
  installation.attachForCustody(client);
  const claimed = new Map<string, string>();
  for (const record of records) {
    if (
      record.worktree &&
      record.retirement?.worktreeRemovalAttemptedAt !== undefined &&
      record.retirement.worktreeRemovedAt === undefined
    )
      claimed.set(record.worktree, record.id);
  }
  const claims = agentTables.checkoutClaims;
  for (const record of affected) {
    const path = record.worktree;
    if (!path) continue;
    const saved = tx.select().from(claims).where(eq(claims.path, path)).get();
    const at = record.retirement?.worktreeRemovalAttemptedAt;
    const owner = JSON.stringify([scope, record.id, at]);
    if (saved?.kind === 'remove' && saved.owner !== owner)
      throw new Error('retirement-worktree-removal-pending');
    const shared = client
      .prepare(
        'SELECT agent_id AS agent,owner_key AS owner,operation_kind AS kind FROM installation.checkout_owners WHERE checkout_path=?',
      )
      .get(path);
    if (shared?.kind === 'prepare' && shared.agent !== agent)
      throw new Error('retirement-worktree-acquisition-pending');
    if (shared?.kind === 'remove' && (shared.agent !== agent || shared.owner !== owner))
      throw new Error('retirement-worktree-removal-pending');
    if (at === undefined) continue;
    if (record.retirement?.worktreeRemovedAt !== undefined) {
      if (saved?.owner === owner) {
        tx.delete(claims).where(eq(claims.path, path)).run();
        releaseInstallationCheckout(client, path, agent, owner, 'remove');
      }
    } else if (!saved) {
      reserveInstallationCheckout(client, path, agent, owner, 'remove');
      tx.insert(claims).values({ path, owner, kind: 'remove' }).run();
    } else if (saved.owner !== owner) throw new Error('retirement-worktree-acquisition-pending');
  }
  if (!claimed.size) return;
  for (const record of records) {
    const owner = record.worktree && claimed.get(record.worktree);
    if (owner && owner !== record.id) throw new Error('retirement-worktree-removal-pending');
  }
}

function releaseSettledDestinations(
  client: DatabaseSync,
  agentId: string,
  pending: DispatchEnvelope['retirementEffects'],
  state: DispatchEnvelope,
) {
  for (const receipt of pending ?? []) {
    if (!receipt.publicationAttempt || state.retirementEffects?.some((v) => v.id === receipt.id))
      continue;
    client
      .prepare('DELETE FROM publication_claims WHERE owner_key=? AND attempt_id=?')
      .run(JSON.stringify([agentId, 'retired', receipt.id]), receipt.publicationAttempt);
  }
}

function readHeader(tx: Transaction, scope: string) {
  const row = tx.select().from(dispatchState).where(eq(dispatchState.scope, scope)).get();
  return row && rememberWriters(dispatchStateValue(row), row.writers);
}

// The emergency budget is shared. Sum the stored UTF-8 bytes, including
// properties split out into indexed columns, without decoding sibling payloads.
function checkDispatchBudget(
  tx: Transaction,
  scope: string,
  header: Omit<DispatchEnvelope, 'records'>,
) {
  const parts = dispatchRecordFields.map(([column, , , child]) => {
    const field = dispatchRecords[column];
    const key = child ?? column;
    return sql`case when ${field} is null then 0 else ${key.length + 4}+octet_length(json_quote(${field})) end`;
  });
  const extra = tx
    .select({
      bytes: sql<number>`max(0,coalesce(sum(octet_length(${dispatchRecords.data})+1+${sql.join(parts, sql` + `)}),0)-1)`,
    })
    .from(dispatchRecords)
    .where(eq(dispatchRecords.scope, scope))
    .get()!.bytes;
  const bytes = dispatchStorageBytes({ ...header, records: [] });
  const code = dispatchStorageViolation(
    {
      contentBytes: bytes.contentBytes + Number(extra),
      totalBytes: bytes.totalBytes + Number(extra),
    },
    false,
  );
  if (code) throw Object.assign(new Error(code), { code });
}

// ORDER BY position can turn a selective lookup into a scan of the whole scope.
// Probe each key in the same transaction, then order the distinct matches.
function dispatchMatches(
  tx: Transaction,
  scope: string,
  filter: ReturnType<typeof eq>,
  alternate?: ReturnType<typeof eq>,
) {
  const select = (key: ReturnType<typeof eq>) =>
    tx
      .select()
      .from(dispatchRecords)
      .where(and(eq(dispatchRecords.scope, scope), key))
      .all();
  const rows = select(filter);
  if (alternate) {
    const ids = new Set(rows.map((row) => row.id));
    rows.push(...select(alternate).filter((row) => !ids.has(row.id)));
  }
  return rows.sort(byPosition);
}

function readDispatchRows(tx: Transaction, scope: string, lifecycleId?: string) {
  const header = tx.select().from(dispatchState).where(eq(dispatchState.scope, scope)).get();
  const key = eq(dispatchRecords.scope, scope);
  // Combining these keys with OR and ordering by position can scan the entire scope.
  function lifecycleRows(id: string) {
    const owner = tx
      .select()
      .from(dispatchRecords)
      .where(and(key, eq(dispatchRecords.id, id)))
      .get();
    if (!owner) return [];
    const selected = new Map([[id, owner]]);
    for (const [field, value] of [
      ['issueKey', owner.issueKey],
      ['threadId', owner.threadId],
      // pending creation can claim this session before its thread id is recorded.
      ['requestKey', owner.threadId],
      ['worktree', owner.worktree],
    ] as const) {
      if (!value) continue;
      const matches = tx
        .select()
        .from(dispatchRecords)
        .where(and(key, eq(dispatchRecords[field], value)))
        .all();
      for (const row of matches) selected.set(row.id, row);
    }
    return [...selected.values()].sort((a, b) => a.position - b.position);
  }
  const rows = lifecycleId
    ? lifecycleRows(lifecycleId)
    : tx.select().from(dispatchRecords).where(key).orderBy(dispatchRecords.position).all();
  if ((!header && rows.length) || rows.some(({ id, data }) => data?.id !== id))
    throw new Error('dispatch-state-invalid');
  const value = header && dispatchStateValue(header);
  if (lifecycleId && value) delete value.openclawPasses;
  return {
    rows,
    header,
    current:
      header &&
      rememberWriters({ ...value!, records: rows.map(dispatchRecordValue) }, header.writers),
  };
}
function readDispatch(tx: Transaction, scope: string) {
  return readDispatchRows(tx, scope).current;
}

function readIntake(tx: Transaction, scope: string, ids?: string[]) {
  const state = tx.select().from(intakeState).where(eq(intakeState.scope, scope)).get();
  const records = tx
    .select()
    .from(intakeRecords)
    .where(and(eq(intakeRecords.scope, scope), ids && inArray(intakeRecords.id, ids)))
    .orderBy(intakeRecords.position)
    .all();
  if (
    (state ? state.data?.scope !== scope : records.length > 0) ||
    records.some(({ id, data }) => data?.id !== id || data.scope !== scope)
  )
    throw new IntakeError('intake-state-invalid');
  return state && { ...intakeStateValue(state), records: records.map(intakeRecordValue) };
}

// Keep surviving positions as long as they increase. A reorder or an insertion in
// the middle replaces only the suffix; deleting an early record leaves a harmless gap.
function saveOrderedRows(
  tx: Transaction,
  table: JournalTable,
  scope: string,
  rows: JournalRow[],
  stored: JournalRow[] = tx.select().from(table).where(eq(table.scope, scope)).all(),
) {
  const previous = new Map(stored.map((row) => [row.id, row]));
  const retained = new Set<string>();
  let position = -1;
  for (const row of rows) {
    const old = previous.get(row.id);
    if (!old || old.position <= position) break;
    position = old.position;
    retained.add(row.id);
    const next = { ...row, position };
    if (!isDeepStrictEqual(old, next))
      tx.update(table)
        .set(next)
        .where(and(eq(table.scope, scope), eq(table.id, row.id)))
        .run();
  }
  for (const old of stored) {
    if (!retained.has(old.id))
      tx.delete(table)
        .where(and(eq(table.scope, scope), eq(table.id, old.id)))
        .run();
  }
  for (const row of rows.slice(retained.size))
    tx.insert(table)
      .values({ ...row, position: ++position })
      .run();
}

function saveResetResources(tx: Transaction, record: NotificationResetRecord) {
  const table = notificationResetResources;
  const scopeKey = eq(table.scope, record.scope);
  const stored = new Map(
    tx
      .select()
      .from(table)
      .where(scopeKey)
      .all()
      .map((row) => [row.position, row]),
  );
  for (const [position, resource] of record.resources.entries()) {
    const row = resourceRow(record.scope, position, resource);
    if (!isDeepStrictEqual(row, stored.get(position)))
      tx.insert(table)
        .values(row)
        .onConflictDoUpdate({ target: [table.scope, table.position], set: row })
        .run();
  }
  tx.delete(table)
    .where(and(scopeKey, gte(table.position, record.resources.length)))
    .run();
}

// Compare the discovery snapshot before changing its owner. A concurrent write by
// the outgoing agent must be seen before the incoming agent can finish its handoff.
function advanceScheduleOwner(
  client: DatabaseSync,
  database: 'main' | 'installation',
  owner: InstallationRows['codexScheduleOwners'],
) {
  assertPrivateStateLocksHeld();
  const table = database + '.codex_schedule_owners';
  const { scope, agentId, revision } = owner;
  const result =
    revision === 0
      ? client
          .prepare(
            'INSERT INTO ' +
              table +
              ' (scope, agent_id, revision) VALUES (?, ?, 1) ON CONFLICT(scope) DO NOTHING',
          )
          .run(scope, agentId)
      : client
          .prepare(
            'UPDATE ' +
              table +
              ' SET agent_id = ?, revision = revision + 1 WHERE scope = ? AND revision = ?',
          )
          .run(agentId, scope, revision);
  if (result.changes !== 1) throw new CodexAutomationError('automation-journal-busy');
}

class SqliteAgentStore extends SqliteDatabase {
  constructor(
    location: SqliteInstallation,
    private readonly agentId: string,
    private readonly shared: SqliteInstallationStore,
  ) {
    super(
      location.agentRoot,
      agentId + '.sqlite',
      'agent-storage',
      join(location.schemaRoot, 'migrations'),
    );
  }

  private withCustody<T>(operation: (db: ReturnType<typeof drizzle>) => T) {
    return this.use(false, async (db) => {
      await this.shared.attach(db.$client);
      return operation(db);
    });
  }

  override async install() {
    const outcome = await super.install();
    await this.use(false, async (db) => {
      const client = db.$client;
      if (
        !client
          .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='checkout_claims'")
          .get() ||
        !client.prepare('SELECT 1 FROM checkout_claims LIMIT 1').get()
      )
        return;
      await this.shared.attach(client);
      db.transaction(
        (tx) => {
          for (const { path, owner, kind } of tx.select().from(agentTables.checkoutClaims).all())
            reserveInstallationCheckout(client, path, this.agentId, owner, kind);
        },
        { behavior: 'immediate' },
      );
    });
    return outcome;
  }

  settleCheckoutRemoval(
    scope: string,
    generation: string | undefined,
    id: string,
    path: string,
    attemptedAt: number,
    failure?: string,
  ) {
    return this.withCustody((db) =>
      db.transaction(
        (tx) => {
          const claims = agentTables.checkoutClaims;
          const owner = JSON.stringify([scope, id, attemptedAt]);
          const exact = and(
            eq(claims.path, path),
            eq(claims.owner, owner),
            eq(claims.kind, 'remove'),
          );
          const header = tx
            .select({ generation: dispatchState.resetGeneration })
            .from(dispatchState)
            .where(eq(dispatchState.scope, scope))
            .get();
          if ((header?.generation ?? undefined) !== generation) {
            if (!failure) {
              tx.delete(claims).where(exact).run();
              releaseInstallationCheckout(db.$client, path, this.agentId, owner, 'remove');
            }
            return 'reset' as const;
          }
          const key = and(eq(dispatchRecords.scope, scope), eq(dispatchRecords.id, id));
          const row = tx.select().from(dispatchRecords).where(key).get();
          if (!row) return 'changed' as const;
          const record = dispatchRecordValue(row);
          if (
            record.worktree !== path ||
            record.retirement?.worktreeRemovalAttemptedAt !== attemptedAt
          )
            return 'changed' as const;
          if (record.retirement.worktreeRemovedAt === attemptedAt) return 'settled' as const;
          if (!tx.select({ owner: claims.owner }).from(claims).where(exact).get())
            return 'changed' as const;
          if (failure) {
            record.retirement.code = failure;
            record.retirement.worktreeRemovalCode = failure;
          } else {
            record.retirement.worktreeRemovedAt = attemptedAt;
            releaseInstallationCheckout(db.$client, path, this.agentId, owner, 'remove');
            tx.delete(claims).where(exact).run();
          }
          tx.update(dispatchRecords)
            .set(dispatchRecordRow(record, dispatchRecordValue(row)))
            .where(key)
            .run();
          return 'settled' as const;
        },
        { behavior: 'immediate' },
      ),
    );
  }

  claimCheckoutPreparation(path: string, owner: string) {
    return this.use(false, async (db) => {
      await this.shared.attach(db.$client);
      db.transaction(
        (tx) => {
          if (
            !tx
              .insert(agentTables.checkoutClaims)
              .values({ path, owner, kind: 'prepare' })
              .onConflictDoNothing()
              .run().changes
          )
            throw new Error('worktree-custody-pending');
          if (
            !db.$client
              .prepare(
                "INSERT INTO installation.checkout_owners(checkout_path,agent_id,owner_key,operation_kind) VALUES (?,?,?,'prepare') ON CONFLICT(checkout_path) DO NOTHING",
              )
              .run(path, this.agentId, owner).changes
          )
            throw new Error('worktree-custody-pending');
        },
        { behavior: 'immediate' },
      );
    });
  }

  releaseCheckout(path: string, owner: string, kind: 'prepare' | 'remove') {
    return this.use(false, async (db) => {
      await this.shared.attach(db.$client);
      db.transaction(
        (tx) => {
          const table = agentTables.checkoutClaims;
          tx.delete(table)
            .where(and(eq(table.path, path), eq(table.owner, owner), eq(table.kind, kind)))
            .run();
          db.$client
            .prepare(
              'DELETE FROM installation.checkout_owners WHERE checkout_path=? AND agent_id=? AND owner_key=? AND operation_kind=?',
            )
            .run(path, this.agentId, owner, kind);
        },
        { behavior: 'immediate' },
      );
    });
  }

  readAutomationLedger(scope: string, selector?: string | { id: string }) {
    return this.use(true, (db) => db.transaction((tx) => readScheduleLedger(tx, scope, selector)));
  }

  saveAutomationLedger(
    runtime: 'codex' | 'openclaw',
    ledger: RegistrationLedger,
    expected: RegistrationLedger,
    owner?: InstallationRows['codexScheduleOwners'],
    checkpoint?: 'review-baseline',
  ) {
    const { records, ...header } = JSON.parse(JSON.stringify(ledger)) as RegistrationLedger;
    const { records: before, ...expectedHeader } = expected;
    const { scope } = header;
    const ErrorType = runtime === 'codex' ? CodexAutomationError : AutomationError;
    if (scope !== expected.scope || new Set(records.map((r) => r.id)).size !== records.length)
      throw new ErrorType('automation-ownership-invalid');
    const changed =
      runtime === 'openclaw' && records.length === before.length && records.length > 1
        ? records.flatMap((record, index) =>
            isDeepStrictEqual(record, before[index]) ? [] : [index],
          )
        : [];
    const index = changed.length === 1 ? changed[0]! : 0;
    return this.use(false, async (db) => {
      if (owner) await this.shared.attach(db.$client);
      db.transaction(
        (tx) => {
          assertPrivateStateLocksHeld();
          if (owner) advanceScheduleOwner(db.$client, 'installation', owner);
          const current = readScheduleHeader(tx, scope);
          // Single-registration checkpoints never replace the full schedule plan.
          // Bound the scope-wide byte budget with stored payload lengths plus escaped IDs
          // and room for the fixed scalar fields. Near the limit use exact serialization below.
          const prior = before[index];
          const nextRecord = records[index];
          if (
            (runtime === 'openclaw' || checkpoint) &&
            prior &&
            nextRecord &&
            ((before.length === 1 && records.length === 1) || changed.length === 1) &&
            prior.id === nextRecord.id &&
            isDeepStrictEqual(current, expectedHeader) &&
            isDeepStrictEqual(current, header)
          ) {
            const row = readRegistrationRows(tx, scope, { id: prior.id })[0];
            if (!row || !isDeepStrictEqual(registrationRecord(row), prior))
              throw new ErrorType('automation-journal-busy');
            if (isDeepStrictEqual(prior, nextRecord)) return;
            const t = automationRegistrations;
            const siblings = tx
              .select({
                bytes: sql<number>`coalesce(sum(length(cast(${t.data} as blob)) +
                length(cast(json_quote(${t.id}) as blob)) +
                length(cast(json_quote(${t.nativeId}) as blob)) + 256),0)`.mapWith(Number),
              })
              .from(t)
              .where(and(eq(t.scope, scope), sql`${t.id} != ${prior.id}`))
              .get()!;
            if (
              siblings.bytes +
                Buffer.byteLength(JSON.stringify({ ...header, records: [nextRecord] })) +
                1 <=
              maximumLedgerBytes
            ) {
              tx.update(t)
                .set(registrationRow(scope, nextRecord, row.position))
                .where(and(eq(t.scope, scope), eq(t.id, prior.id)))
                .run();
              return;
            }
          }
          if (
            checkpoint &&
            (!isDeepStrictEqual(current, expectedHeader) || !isDeepStrictEqual(current, header))
          )
            throw new ErrorType('automation-journal-busy');
          const stored = readRegistrationRows(tx, scope);
          const saved = stored.map(registrationRecord);
          if (!current && saved.length) throw new ErrorType('automation-ownership-invalid');
          const conflict = () => new ErrorType('automation-journal-busy');
          if (!isDeepStrictEqual(current ?? { version: 1, scope }, expectedHeader))
            throw conflict();
          let merged: RegistrationLedger['records'][number][] = records;
          if (!isDeepStrictEqual(saved, before)) {
            // A Codex handoff authorizes one action from a plan over the whole ledger.
            if (runtime === 'codex' && !checkpoint) throw conflict();
            // OpenClaw checkpoints one job at a time. Keep other reconcilers' edits,
            // but never grant a second writer the same job reservation.
            const latest = new Map(saved.map((r) => [r.id, r]));
            const previous = new Map(before.map((r) => [r.id, r] as const));
            const next = new Map(records.map((r) => [r.id, r] as const));
            for (const id of new Set([...previous.keys(), ...next.keys()])) {
              const old = previous.get(id);
              const value = next.get(id);
              if (isDeepStrictEqual(old, value)) continue;
              if (!isDeepStrictEqual(latest.get(id), old)) throw conflict();
              if (value) latest.set(id, value);
              else latest.delete(id);
            }
            merged = [...latest.values()];
          }
          const contents = JSON.stringify({ ...header, records: merged });
          if (Buffer.byteLength(contents) + (runtime === 'openclaw' ? 1 : 0) > maximumLedgerBytes)
            throw new Error('automation ownership exceeds its size limit');
          saveOrderedRows(
            tx,
            automationRegistrations,
            scope,
            merged.map((record, position) => registrationRow(scope, record, position)),
            stored,
          );
          if (isDeepStrictEqual(current, header)) return;
          const row = scheduleHeaderRow(scope, header);
          tx.insert(automationState)
            .values(row)
            .onConflictDoUpdate({ target: automationState.scope, set: row })
            .run();
        },
        { behavior: 'immediate' },
      );
    });
  }

  listScheduleOwners() {
    const table = automationState;
    // A home may be a symlink. Inspect the small ownership envelope before opening a ledger.
    return this.use(true, (db) =>
      db
        .select({
          scope: table.scope,
          codexHome: table.codexHome,
          workspace: table.workspace,
          agentId: table.agentId,
          version:
            sql<number>`CASE WHEN json_type(${table.data}, '$.version') IN ('integer','real') THEN json_extract(${table.data}, '$.version') END`.mapWith(
              Number,
            ),
          savedScope: sql<string>`json_extract(${table.data}, '$.scope')`,
        })
        .from(table)
        .all(),
    );
  }

  workflowLockPath(family: AgentLockFamily, scope: string) {
    return agentWorkflowLockPath(this.path, family, scope);
  }

  async requireNoCodexScheduleOwner() {
    await this.use(true, (db) => {
      const client = db.$client;
      client.exec('BEGIN');
      const plan = this.migrationPlan(client);
      const workspace = hasColumn(client, 'automation_state', 'workspace')
        ? 'workspace'
        : 'workspace_dir';
      const owner =
        plan.kind !== 'fresh' &&
        client
          .prepare(
            'SELECT 1 FROM automation_state WHERE ' +
              `agent_id IS NOT NULL OR codex_home IS NOT NULL OR ${workspace} IS NOT NULL LIMIT 1`,
          )
          .get();
      if (owner)
        throw new AgentSystemLifecycleError(
          'agent-system-storage',
          'automation-storage-source-missing',
          'Cannot verify schedule ownership in ' + this.path + '. ' + restoreScheduleSource,
        );
    });
  }

  hasReplyPublication(draft: Pick<ReplyDraft, 'authorNodeId' | 'publication'>) {
    return this.shared.hasReplyPublication(
      replyPublicationKey(draft.authorNodeId, draft.publication),
    );
  }

  private readonly records = sqliteRecords<AgentRows>(agentTables, this.use.bind(this));
  readonly read = this.records.read;
  readonly write = this.records.write;

  saveAutomationThread(row: AgentRows['automationThreads'], maximumBytes: number) {
    return this.use(false, (db) =>
      db.transaction(
        (tx) => {
          assertPrivateStateLocksHeld();
          const table = automationThreads;
          tx.insert(table)
            .values(row)
            .onConflictDoUpdate({ target: [table.scope, table.id], set: row })
            .run();
          const { bytes } = tx
            .select({
              bytes: sql<number>`sum(octet_length(json_patch(${table.data},json_object('key',${table.id},'phase',${table.phase},'nativeId',${table.nativeId},'generation',${table.generation},'retiredId',${table.retiredId})))+1)`,
            })
            .from(table)
            .where(eq(table.scope, row.scope))
            .get()!;
          if (
            Buffer.byteLength(JSON.stringify({ version: 1, scope: row.scope, records: [] })) +
              Number(bytes) -
              1 >
            maximumBytes
          )
            throw new Error('automation thread ownership exceeds its size limit');
        },
        { behavior: 'immediate' },
      ),
    );
  }

  replacePathProjection(value: AgentRows['pathProjections']['data']) {
    return this.use(false, (db) =>
      db.transaction((tx) => {
        assertPrivateStateLocksHeld();
        // The OpenClaw agent has one current PATH prefix, including after a workspace move.
        tx.delete(pathProjections).run();
        tx.insert(pathProjections).values({ scope: value.workspaceDir, data: value }).run();
      }),
    );
  }

  changePickupEnrollment(
    key: Pick<AgentRows['pickupEnrollments'], 'runtime' | 'scope'>,
    change: (current?: PickupEnrollment) => PickupEnrollment,
    validateCapacity?: (records: PickupEnrollment[]) => void,
    preparation?: { storageScope: string; resetGeneration?: string },
  ) {
    return this.use(false, (db) =>
      db.transaction(
        (tx) => {
          assertPrivateStateLocksHeld();
          const saved = tx
            .select()
            .from(pickupEnrollments)
            .where(
              and(
                eq(pickupEnrollments.runtime, key.runtime),
                eq(pickupEnrollments.scope, key.scope),
              ),
            )
            .get();
          const value = change(saved && pickupValue(saved));
          const row = pickupRow(value);
          if (row.runtime !== key.runtime || row.scope !== key.scope)
            throw new IntakeError('issue-pickup-enrollment-conflict');
          tx.insert(pickupEnrollments)
            .values(row)
            .onConflictDoUpdate({
              target: [pickupEnrollments.runtime, pickupEnrollments.scope],
              set: row,
            })
            .run();
          if (preparation) {
            const scope = preparation.storageScope;
            if (scope !== key.scope && scope !== pickupDispatchScope(key.scope))
              throw new Error('dispatch-state-invalid');
            if (
              tx
                .select()
                .from(notificationResets)
                .where(eq(notificationResets.scope, key.scope))
                .get()
            )
              throw new Error('notification-reset-in-progress');
            const current = normalizeDispatchPickup(
              readHeader(tx, scope) ?? {
                version: 4,
                scope: key.scope,
                resetGeneration: 'initial',
              },
            ) as DispatchEnvelope;
            if (current.scope !== key.scope || current.version !== 4)
              throw new Error('dispatch-state-invalid');
            if (current.resetGeneration !== preparation.resetGeneration)
              throw new Error('notification-reset-stale-operation');
            const issuePickup = reconcilePickupState(current.issuePickup, value);
            if (issuePickup !== current.issuePickup) {
              const header = { ...current, issuePickup };
              checkDispatchBudget(tx, scope, header);
              tx.update(dispatchState)
                .set(dispatchStateRow(header, current))
                .where(eq(dispatchState.scope, scope))
                .run();
            }
          }
          // A failed reservation rolls back this row along with the capacity check.
          if (validateCapacity)
            validateCapacity(tx.select().from(pickupEnrollments).all().map(pickupValue));
          return value;
        },
        { behavior: 'immediate' },
      ),
    );
  }

  changeReport(
    id: string,
    change: (row?: AgentRows['automationReports']) => AgentRows['automationReports'] | undefined,
  ) {
    return this.use(false, (db) =>
      db.transaction(
        (tx) => {
          assertPrivateStateLocksHeld();
          const key = eq(automationReports.executionId, id);
          const current = tx.select().from(automationReports).where(key).get();
          const next = change(current);
          if (next === current) return;
          if (!next) {
            if (current) tx.delete(automationReports).where(key).run();
          } else {
            if (next.executionId !== id) throw new Error('automation-report-record-invalid');
            if (current) tx.update(automationReports).set(next).where(key).run();
            else tx.insert(automationReports).values(next).run();
          }
        },
        { behavior: 'immediate' },
      ),
    );
  }

  readIdentityPins(scope: string) {
    return this.use(true, (db) => readIdentityPins(db, scope));
  }

  retainIdentityPin(
    { scope, id, value }: { scope: string; id: string; value: GitHubIdentity },
    validate: (entries: Record<string, GitHubIdentity>) => void,
  ) {
    return this.use(false, (db) =>
      db.transaction(
        (tx) => {
          assertPrivateStateLocksHeld();
          const entries = readIdentityPins(tx, scope);
          const current = Object.hasOwn(entries, id) ? entries[id] : undefined;
          if (current && current.nodeId !== value.nodeId)
            throw new Error('github-identity-conflict');
          if (isDeepStrictEqual(current, value)) return;
          validate({ ...entries, [id]: value });
          tx.insert(githubIdentityPins)
            .values({ scope, id, nodeId: value.nodeId, login: value.login, type: value.type })
            .onConflictDoUpdate({
              target: [githubIdentityPins.scope, githubIdentityPins.id],
              set: { login: value.login, type: value.type },
            })
            .run();
        },
        { behavior: 'immediate' },
      ),
    );
  }

  listReportIds(selection: 'all' | 'recoverable' | { completedBefore: string }) {
    const terminal = sql`${automationReports.state} in ('delivered', 'failed')`;
    const completedAt = automationReports.completedAt;
    // Legacy terminal reports get a completion date on first reconciliation.
    // File reports accept all Date.parse timestamps. Let pruneOne check legacy formats
    // SQLite cannot parse, alongside records whose ISO completion time is already due.
    const where =
      selection === 'recoverable'
        ? sql`not (${terminal}) or ${completedAt} is null`
        : selection === 'all'
          ? undefined
          : sql`${terminal} and ${completedAt} is not null and coalesce(julianday(${completedAt}), 0) <= julianday(${selection.completedBefore})`;
    return this.use(true, (db) =>
      db
        .select({ id: automationReports.executionId })
        .from(automationReports)
        .where(where)
        .all()
        .map(({ id }) => id),
    );
  }

  async readReplies(scope: string, input?: ReplyInput) {
    return this.use(true, (db) =>
      db
        .select()
        .from(replyDrafts)
        .where(
          and(
            eq(replyDrafts.scope, scope),
            input &&
              and(eq(replyDrafts.turnId, input.turnId), eq(replyDrafts.inputId, input.inputId)),
          ),
        )
        .all()
        .sort((a, b) => a.id.localeCompare(b.id))
        .map(draftValue),
    );
  }

  saveReplies(
    scope: string,
    expected: ReadonlyMap<string, string>,
    changed: ReplyDraft[],
    removed: string[],
    checkSelection: boolean,
    input?: ReplyInput,
  ) {
    // Attach only for a send, definite rejection or provider receipt. SQLite commits
    // the draft and the installation-wide claim together before control returns to GitHub.
    const publications = changed.flatMap((draft) => {
      const prior = expected.get(draft.id);
      const previous = prior ? (JSON.parse(prior) as typeof draft) : undefined;
      const action =
        draft.receipt && !previous?.receipt
          ? 'observe'
          : draft.attempted && !previous?.attempted
            ? 'reserve'
            : previous?.attempted && !draft.attempted && !draft.receipt
              ? 'release'
              : undefined;
      return action
        ? [{ action, ...replyPublicationKey(draft.authorNodeId, draft.publication) }]
        : [];
    });
    return this.use(false, async (db) => {
      if (publications.length) await this.shared.attach(db.$client);
      db.transaction(
        (tx) => {
          assertPrivateStateLocksHeld();
          // Recheck the original selection for ambiguity, then only the reserved rows.
          const ids = [...changed.map(({ id }) => id), ...removed];
          const scopeKey = eq(replyDrafts.scope, scope);
          const rows = tx
            .select()
            .from(replyDrafts)
            .where(
              and(
                scopeKey,
                checkSelection
                  ? input &&
                      and(
                        eq(replyDrafts.turnId, input.turnId),
                        eq(replyDrafts.inputId, input.inputId),
                      )
                  : inArray(replyDrafts.id, ids),
              ),
            )
            .all();
          const expectedCount = checkSelection
            ? expected.size
            : ids.filter((id) => expected.has(id)).length;
          if (
            rows.length !== expectedCount ||
            rows.some((row) => {
              const before = expected.get(row.id);
              return (
                before === undefined || !isDeepStrictEqual(draftValue(row), JSON.parse(before))
              );
            })
          )
            throw new Error('reply-draft-conflict');
          for (const { action, publisher, target } of publications) {
            if (action === 'release') {
              tx.run(
                sql`DELETE FROM installation.reply_publication_claims WHERE publisher_node_id = ${publisher} AND target_key = ${target}`,
              );
            } else {
              const inserted =
                tx.run(sql`INSERT INTO installation.reply_publication_claims (publisher_node_id, target_key)
                VALUES (${publisher}, ${target}) ON CONFLICT DO NOTHING`);
              if (action === 'reserve' && !inserted.changes)
                throw Object.assign(new Error(replyPublicationReserved), {
                  code: replyPublicationReserved,
                });
            }
          }
          for (const value of changed) {
            const row = draftRow(scope, value);
            tx.insert(replyDrafts)
              .values(row)
              .onConflictDoUpdate({
                target: [replyDrafts.scope, replyDrafts.id],
                set: row,
              })
              .run();
          }
          for (const id of removed)
            tx.delete(replyDrafts)
              .where(and(eq(replyDrafts.scope, scope), eq(replyDrafts.id, id)))
              .run();
        },
        { behavior: 'immediate' },
      );
    });
  }

  async readDirectEntries(
    scope: string,
    kind: AgentRows['directEntries']['kind'],
    selection?: { id: string } | { target: string },
  ) {
    if (selection && 'target' in selection)
      return this.use(true, (db) =>
        db.transaction((tx) => {
          const key = and(eq(directEntries.scope, scope), eq(directEntries.kind, kind));
          return tx
            .select({ id: directEntries.id, target: directEntries.implementationTarget })
            .from(directEntries)
            .where(key)
            .all()
            .filter((r) => r.target?.toLowerCase() === selection.target.toLowerCase())
            .map((r) =>
              directValue(
                tx
                  .select()
                  .from(directEntries)
                  .where(and(key, eq(directEntries.id, r.id)))
                  .get()!,
              ),
            );
        }),
      );
    const rows = await this.read({
      directEntries: { scope, kind, ...(selection ? { id: selection.id } : {}) },
    });
    return rows.directEntries.map(directValue);
  }

  removeImplementationEntries(
    scope: string,
    repositoryId: string,
    subjectId: string,
    expected: DirectEntry[],
    receipts: ReadonlyMap<string | undefined, string>,
  ) {
    return this.use(false, (db) =>
      db.transaction(
        (tx) => {
          assertPrivateStateLocksHeld();
          const key = and(
            eq(directEntries.scope, scope),
            eq(directEntries.kind, 'implementation'),
            eq(directEntries.repositoryId, repositoryId),
            eq(directEntries.subjectId, subjectId),
          );
          const rows = tx.select().from(directEntries).where(key).all();
          const observed = new Map(
            expected.map((entry) => ['id' in entry ? entry.id : undefined, entry]),
          );
          if (
            rows.length !== expected.length ||
            rows.some((row) => !isDeepStrictEqual(directValue(row), observed.get(row.id)))
          )
            throw new Error('implementation-entry-conflict');
          for (const entry of expected) {
            if (!('delivery' in entry) || !entry.delivery?.publicationAttempt) continue;
            const d = entry.delivery;
            const owner = JSON.stringify([this.agentId, scope, entry.id]);
            // An uncertain effect keeps ownership until its original receipt is observed.
            const receipt = receipts.get(d.publicationAttempt);
            // Reconciliation can settle the receipt after retain() and before this transaction.
            const pending =
              receipt &&
              db.$client
                .prepare(
                  "SELECT 1 FROM dispatch_state, json_each(dispatch_state.data, '$.retirementEffects') effect WHERE json_extract(effect.value, '$.id')=? AND json_extract(effect.value, '$.publicationAttempt')=?",
                )
                .get(receipt, d.publicationAttempt!);
            if (pending)
              db.$client
                .prepare(
                  'UPDATE publication_claims SET owner_key=? WHERE owner_key=? AND attempt_id=?',
                )
                .run(
                  JSON.stringify([this.agentId, 'retired', receipt]),
                  owner,
                  d.publicationAttempt!,
                );
            else
              db.$client
                .prepare('DELETE FROM publication_claims WHERE owner_key=? AND attempt_id=?')
                .run(owner, d.publicationAttempt!);
          }
          tx.delete(directEntries).where(key).run();
        },
        { behavior: 'immediate' },
      ),
    );
  }

  saveDirectEntries(
    scope: string,
    kind: AgentRows['directEntries']['kind'],
    entries: DirectEntry[],
    expected: DirectEntry[],
    selection?: DirectEntrySelection,
  ) {
    return this.use(false, (db) =>
      db.transaction(
        (tx) => {
          assertPrivateStateLocksHeld();
          const key = and(eq(directEntries.scope, scope), eq(directEntries.kind, kind));
          if (selection) {
            const next = entries.find((v) => 'id' in v && v.id === selection.id);
            if (kind !== 'implementation' || !next || !('id' in next))
              throw new Error('implementation-state-invalid');
            const previous = expected.find((v) => 'id' in v && v.id === selection.id);
            const row = tx
              .select()
              .from(directEntries)
              .where(and(key, eq(directEntries.id, selection.id)))
              .get();
            const others = tx
              .select({
                id: directEntries.id,
                implementationTarget: directEntries.implementationTarget,
                repositoryId: directEntries.repositoryId,
                subjectId: directEntries.subjectId,
                bytes: sql<number>`octet_length(${directEntries.data})`.mapWith(Number),
              })
              .from(directEntries)
              .where(and(key, sql`${directEntries.id} <> ${selection.id}`))
              .all();
            if (selection.requireSole && others.length)
              throw new Error('implementation-target-selection-required: select the issue URL');
            if (
              !isDeepStrictEqual(
                row && directValue(row),
                previous && JSON.parse(JSON.stringify(previous)),
              )
            )
              throw new Error('implementation-entry-conflict');
            if (
              others.some(
                (v) => v.implementationTarget?.toLowerCase() === next.target.toLowerCase(),
              )
            )
              throw new Error('implementation-entry-conflict');
            // Joining the two object bodies saves one byte, offset by the array comma.
            const retainedBytes = others.reduce(
              (sum, { id, implementationTarget: target, repositoryId, subjectId, bytes }) =>
                sum +
                bytes +
                Buffer.byteLength(JSON.stringify({ id, target, repositoryId, subjectId })),
              0,
            );
            if (
              retainedBytes + Buffer.byteLength(JSON.stringify({ scope, entries: [next] })) >
              maximumDirectEntryBytes
            )
              throw new Error('The direct implementation entries exceeds its size limit.');
            const delivery = next.delivery;
            if (delivery?.publicationAttempt) {
              const attempt = delivery.publicationAttempt;
              const owner = JSON.stringify([this.agentId, scope, next.id]);
              const client = db.$client;
              if (delivery.reconciled) {
                client
                  .prepare('DELETE FROM publication_claims WHERE owner_key=? AND attempt_id=?')
                  .run(owner, attempt);
              } else {
                const keys: string[] = [];
                if (delivery.creationAttempted && !delivery.pullRequest)
                  keys.push(
                    JSON.stringify([
                      'create',
                      delivery.binding.repositoryId,
                      delivery.binding.branch,
                      delivery.binding.base,
                    ]),
                  );
                if (
                  delivery.pullRequest &&
                  delivery.contentUpdate &&
                  delivery.contentUpdateAttempted !== false
                )
                  keys.push(JSON.stringify(['edit', delivery.pullRequest.pullRequestNodeId]));
                for (const row of client
                  .prepare(
                    'SELECT destination_key AS destination FROM publication_claims WHERE owner_key=? AND attempt_id=?',
                  )
                  .all(owner, attempt)) {
                  if (!keys.includes(String(row.destination)))
                    client
                      .prepare(
                        'DELETE FROM publication_claims WHERE destination_key=? AND owner_key=? AND attempt_id=?',
                      )
                      .run(String(row.destination), owner, attempt);
                }
                for (const destination of keys) {
                  // Pre-migration entries and retired receipts have no attempt key to backfill.
                  // Consult the original evidence until its owner reconciles or retires it.
                  const legacy = client
                    .prepare(
                      `
                    SELECT 1 FROM direct_operations
                    WHERE kind='implementation' AND NOT(scope=? AND id=?)
                      AND data->>'$.delivery.publicationAttempt' IS NULL
                      AND ((data->>'$.delivery.creationAttempted'=1 AND data->>'$.delivery.pullRequest' IS NULL
                        AND json_array('create',repository_node_id,data->>'$.delivery.binding.branch',data->>'$.delivery.binding.base')=?)
                      OR (data->>'$.delivery.contentUpdate' IS NOT NULL AND coalesce(data->>'$.delivery.contentUpdateAttempted',1)=1
                        AND json_array('edit',data->>'$.delivery.pullRequest.pullRequestNodeId')=?))
                    UNION ALL
                    SELECT 1 FROM dispatch_state, json_each(data,'$.retirementEffects') e
                    WHERE e.value->>'$.kind'='delivery' AND e.value->>'$.publicationAttempt' IS NULL AND
                      ((e.value->>'$.creationAttempted'=1 AND json_array('create',
                        (e.value->>'$.publication')->>'$.repositoryNodeId',(e.value->>'$.publication')->>'$.branch',
                        (e.value->>'$.publication')->>'$.item.repositoryDefaultBranch')=?)
                      OR ((e.value->>'$.publication')->>'$.contentUpdate' IS NOT NULL AND json_array('edit',
                        (e.value->>'$.publication')->>'$.expectedPullRequest.pullRequestNodeId')=?))
                    LIMIT 1`,
                    )
                    .get(scope, next.id, destination, destination, destination, destination);
                  if (legacy) throw new Error('delivery-destination-in-use');
                  client
                    .prepare(
                      'INSERT INTO publication_claims(destination_key,owner_key,attempt_id) VALUES (?,?,?) ON CONFLICT(destination_key) DO NOTHING',
                    )
                    .run(destination, owner, attempt);
                  if (
                    !client
                      .prepare(
                        'SELECT 1 FROM publication_claims WHERE destination_key=? AND owner_key=? AND attempt_id=?',
                      )
                      .get(destination, owner, attempt)
                  )
                    throw new Error('delivery-destination-in-use');
                }
              }
            }
            const value = directRow(scope, kind, next);
            if (row)
              tx.update(directEntries)
                .set(value)
                .where(and(key, eq(directEntries.id, selection.id)))
                .run();
            else tx.insert(directEntries).values(value).run();
            return;
          }
          const saved = tx.select().from(directEntries).where(key).all();
          // Another observer can confirm the very same archive while the native call returns.
          const completed = entries[0];
          if (
            kind === 'native-retirement' &&
            entries.length === 1 &&
            completed &&
            'archived' in completed &&
            completed.archived &&
            saved.length === 1 &&
            saved[0]?.id === completed.digest &&
            isDeepStrictEqual(directValue(saved[0]), completed)
          )
            return;
          const snapshot = new Map(
            expected.map((value) => [
              'id' in value ? value.id : value.digest,
              // A checkpoint may still have optional undefined properties; SQLite stored JSON.
              JSON.parse(JSON.stringify(value)) as DirectEntry,
            ]),
          );
          if (
            saved.length !== snapshot.size ||
            saved.some((row) => !isDeepStrictEqual(directValue(row), snapshot.get(row.id)))
          )
            throw new Error(kind + '-entry-conflict');
          tx.delete(directEntries).where(key).run();
          for (const value of entries)
            tx.insert(directEntries)
              .values(directRow(scope, kind, value))
              .run();
        },
        { behavior: 'immediate' },
      ),
    );
  }

  listIntakeScopes() {
    return this.use(true, (db) =>
      db
        .select({ scope: intakeState.scope })
        .from(intakeState)
        .all()
        .map((row) => row.scope),
    );
  }

  readIntake(scope: string, ids?: string[]) {
    return this.use(true, (db) => db.transaction((tx) => readIntake(tx, scope, ids)));
  }

  changeIntake<T>(
    scope: string,
    resetOwner: boolean,
    change: (current?: IntakeState) => { state?: IntakeState; result: T },
  ) {
    return this.use(
      false,
      (db) =>
        db.transaction(
          (tx) => {
            assertPrivateStateLocksHeld();
            if (
              !resetOwner &&
              tx
                .select({ scope: notificationResets.scope })
                .from(notificationResets)
                .where(eq(notificationResets.scope, scope))
                .get()
            )
              throw Object.assign(new Error('notification-reset-in-progress'), {
                code: 'notification-reset-in-progress',
              });
            const { state, result } = change(readIntake(tx, scope));
            if (state) {
              const { records, ...header } = state;
              if (header.scope !== scope || records.some((record) => record.scope !== scope))
                throw new Error('intake record scope mismatch');
              const row = { scope, ...intakeStateRow(header) };
              tx.insert(intakeState)
                .values(row)
                .onConflictDoUpdate({ target: intakeState.scope, set: row })
                .run();
              saveOrderedRows(
                tx,
                intakeRecords,
                scope,
                records.map((record, position) => ({
                  scope,
                  id: record.id,
                  position,
                  ...intakeRecordRow(record),
                })),
              );
            }
            return { result };
          },
          { behavior: 'immediate' },
        ).result,
    );
  }

  saveNotificationReset(record: NotificationResetRecord) {
    return this.use(false, (db) =>
      db.transaction(
        (tx) => {
          assertPrivateStateLocksHeld();
          const row = resetRow(record);
          tx.insert(notificationResets)
            .values(row)
            .onConflictDoUpdate({ target: notificationResets.scope, set: row })
            .run();
          saveResetResources(tx, record);
        },
        { behavior: 'immediate' },
      ),
    );
  }

  beginNotificationReset(
    record: NotificationResetRecord,
    expected: { intake: IntakeState | undefined; records: DispatchEnvelope['records'] },
  ) {
    return this.use(false, (db) =>
      db.transaction(
        (tx) => {
          assertPrivateStateLocksHeld();
          if (
            !isDeepStrictEqual(readIntake(tx, record.scope), expected.intake) ||
            !isDeepStrictEqual(readDispatch(tx, record.scope)?.records ?? [], expected.records)
          )
            throw new Error('notification-reset-preview-changed');
          // A missing native chat is not proof that an admitted create cannot still arrive.
          if (
            expected.records.some(
              (entry) => 'sessionCreation' in entry && entry.sessionCreation?.resetFence,
            )
          )
            throw new Error('notification-reset-session-creation-unresolved');
          if (
            expected.records.some(
              (entry) => 'claimAcceptancePending' in entry && entry.claimAcceptancePending,
            )
          )
            throw new Error('notification-reset-claim-acceptance-unresolved');
          tx.insert(notificationResets).values(resetRow(record)).run();
          saveResetResources(tx, record);
        },
        { behavior: 'immediate' },
      ),
    );
  }

  readIssueOwners(scope: string, id: string) {
    return this.use(true, (db) =>
      db.transaction((tx) => {
        const header = readHeader(tx, scope);
        if (!header) return;
        const target = tx
          .select({ issueKey: dispatchRecords.issueKey })
          .from(dispatchRecords)
          .where(and(eq(dispatchRecords.scope, scope), eq(dispatchRecords.id, id)))
          .get();
        if (!target?.issueKey) throw new Error('dispatch-recovery-owner-missing');
        const records = dispatchMatches(
          tx,
          scope,
          eq(dispatchRecords.issueKey, target.issueKey),
        ).map((row) => {
          if (row.data.id !== row.id) throw new Error('dispatch-state-invalid');
          return dispatchRecordValue(row);
        });
        return {
          version: header.version,
          scope: header.scope,
          resetGeneration: header.resetGeneration,
          records,
        };
      }),
    );
  }

  readDispatchHeader(scope: string) {
    return this.use(true, (db) => db.transaction((tx) => readHeader(tx, scope)));
  }

  changeObservation(
    scope: string,
    journalScope: string,
    change: (state: DispatchEnvelope) => DispatchEnvelope | undefined,
  ) {
    return this.use(false, (db) =>
      db.transaction(
        (tx) => {
          assertPrivateStateLocksHeld();
          if (
            tx
              .select({ scope: notificationResets.scope })
              .from(notificationResets)
              .where(eq(notificationResets.scope, journalScope))
              .get()
          )
            throw new Error('notification-reset-in-progress');
          const original = readHeader(tx, scope);
          const state = change({
            ...(original ?? { version: 4, scope: journalScope, resetGeneration: 'initial' }),
            records: [],
          });
          if (!state) return;
          const { records, ...header } = state;
          if (records.length) throw new Error('dispatch-intake-isolation-required');
          checkDispatchBudget(tx, scope, header);
          if (original && original.resetGeneration === state.resetGeneration)
            releaseSettledDestinations(db.$client, this.agentId, original.retirementEffects, state);
          const row = { scope, ...dispatchStateRow(header, original) };
          tx.insert(dispatchState)
            .values(row)
            .onConflictDoUpdate({ target: dispatchState.scope, set: row })
            .run();
        },
        { behavior: 'immediate' },
      ),
    );
  }

  saveDiscovery(scope: string, checkpoint: DiscoveryCheckpoint) {
    return this.use(false, (db) =>
      db.transaction(
        (tx) => {
          assertPrivateStateLocksHeld();
          if (
            tx
              .select({ scope: notificationResets.scope })
              .from(notificationResets)
              .where(eq(notificationResets.scope, checkpoint.scope))
              .get()
          )
            throw new Error('notification-reset-in-progress');
          const current: Omit<DispatchEnvelope, 'records'> = readHeader(tx, scope) ?? {
            scope: checkpoint.scope,
            version: 4,
            resetGeneration: 'initial',
          };
          if (current.scope !== checkpoint.scope || current.version !== 4)
            throw new Error('dispatch-state-invalid');
          if (current.resetGeneration !== checkpoint.resetGeneration)
            throw new Error('notification-reset-stale-operation');
          if (current.discoveryRevision !== checkpoint.revision) return current.discoveryProgress;
          const original = rememberWriters({ ...current }, priorWriters(current));
          current.discoveryRevision = (current.discoveryRevision ?? 0) + 1;
          current.discoveryCheckedAt = Date.now();
          current.discoveryTimings = checkpoint.timings;
          if (checkpoint.pending) current.discoveryCycleAt = checkpoint.cycleAt;
          else delete current.discoveryCycleAt;
          const previous = current.discoveryProgress;
          if (checkpoint.pending || previous)
            current.discoveryProgress = {
              pending: checkpoint.pending,
              sources: checkpoint.sources,
              ...(previous?.pending === checkpoint.pending && { reported: previous.reported }),
            };
          checkDispatchBudget(tx, scope, current);
          const header = current;
          const row = { scope, ...dispatchStateRow(header, original) };
          tx.insert(dispatchState)
            .values(row)
            .onConflictDoUpdate({ target: dispatchState.scope, set: row })
            .run();
          return current.discoveryProgress;
        },
        { behavior: 'immediate' },
      ),
    );
  }

  readOwnerSnapshot(
    scope: string,
    selector:
      | { threadId: string; pending?: boolean; alternate?: 'requestKey' | 'receiptThreadId' }
      | { id: string }
      | { reviews: true },
  ) {
    return this.use(true, (db) =>
      db.transaction((tx) => {
        const header = tx
          .select({
            version: sql<number>`json_extract(${dispatchState.data},'$.version')`.mapWith(Number),
            scope: sql<string>`json_extract(${dispatchState.data},'$.scope')`,
            resetGeneration: dispatchState.resetGeneration,
          })
          .from(dispatchState)
          .where(eq(dispatchState.scope, scope))
          .get();
        if (!header) return;
        const select = (filter: ReturnType<typeof eq>) =>
          tx
            .select()
            .from(dispatchRecords)
            .where(and(eq(dispatchRecords.scope, scope), filter))
            .orderBy(dispatchRecords.position)
            .all();
        let rows =
          'id' in selector
            ? dispatchMatches(tx, scope, eq(dispatchRecords.id, selector.id))
            : 'reviews' in selector
              ? select(
                  sql`case when ${dispatchRecords.intakeId} is null then json_type(${dispatchRecords.data},'$.reviewAdmission') is not null else 0 end`,
                )
              : dispatchMatches(
                  tx,
                  scope,
                  eq(dispatchRecords.threadId, selector.threadId),
                  selector.alternate && eq(dispatchRecords[selector.alternate], selector.threadId),
                );
        if (
          'threadId' in selector &&
          selector.pending &&
          !rows.some((r) => !r.data.reset && !r.data.supersededBy)
        ) {
          rows = select(
            sql`${dispatchRecords.threadId} is null and json_type(${dispatchRecords.data},'$.request')='object'`,
          );
        }
        if (header.version !== 4 || rows.some((r) => r.id !== r.data.id))
          throw new Error('dispatch-state-invalid');
        return {
          version: 4 as const,
          scope: header.scope,
          resetGeneration: header.resetGeneration ?? undefined,
          records: rows.map(dispatchRecordValue),
        };
      }),
    );
  }

  readDispatchThread(scope: string, threadId: string) {
    return this.use(true, (db) => {
      const rows = db
        .select()
        .from(dispatchRecords)
        .where(and(eq(dispatchRecords.scope, scope), eq(dispatchRecords.threadId, threadId)))
        .limit(2)
        .all();
      if (rows.some(({ id, data }) => data?.id !== id)) throw new Error('dispatch-state-invalid');
      return rows.map(dispatchRecordValue);
    });
  }

  readDispatch(scope: string, lifecycleId?: string) {
    return this.use(true, (db) =>
      db.transaction((tx) => readDispatchRows(tx, scope, lifecycleId).current),
    );
  }

  updateTasks(
    scope: string,
    journalScope: string,
    ids: string[],
    change: (id: string, record: DispatchEnvelope['records'][number] | undefined) => void,
    expected?: { generation?: string; threadId?: string },
  ) {
    return this.use(false, (db) =>
      db.transaction(
        (tx) => {
          assertPrivateStateLocksHeld();
          if (
            tx
              .select({ scope: notificationResets.scope })
              .from(notificationResets)
              .where(eq(notificationResets.scope, journalScope))
              .get()
          )
            throw new Error('notification-reset-in-progress');
          const header = readHeader(tx, scope);
          if (expected && (header?.resetGeneration ?? 'initial') !== expected.generation)
            throw new Error('notification-reset-stale-operation');
          if (expected?.threadId) {
            const owners = tx
              .select({ id: dispatchRecords.id })
              .from(dispatchRecords)
              .where(
                and(
                  eq(dispatchRecords.scope, scope),
                  eq(dispatchRecords.threadId, expected.threadId),
                ),
              )
              .limit(2)
              .all();
            if (owners.length !== 1 || owners[0]!.id !== ids[0])
              throw new Error('review-owner-changed');
          }
          let changed = false;
          for (const id of new Set(ids)) {
            const key = and(eq(dispatchRecords.scope, scope), eq(dispatchRecords.id, id));
            const row = tx.select().from(dispatchRecords).where(key).get();
            if (!row) {
              change(id, undefined);
              continue;
            }
            if (
              !header ||
              header.scope !== journalScope ||
              header.version !== 4 ||
              row.data.id !== id
            )
              throw new Error('dispatch-state-invalid');
            const before = dispatchRecordValue(row);
            const next = structuredClone(before);
            change(id, next);
            if (
              next.id !== id ||
              next.worktree !== before.worktree ||
              !isDeepStrictEqual(next.retirement, before.retirement)
            )
              throw new Error('dispatch-task-isolation-required');
            if (isDeepStrictEqual(next, before)) continue;
            changed = true;
            tx.update(dispatchRecords).set(dispatchRecordRow(next, before)).where(key).run();
          }
          if (changed && header) checkDispatchBudget(tx, scope, header);
        },
        { behavior: 'immediate' },
      ),
    );
  }

  changeDispatchRecord(
    scope: string,
    journalScope: string,
    id: string,
    caller: string | undefined,
    change: (current: DispatchEnvelope) => DispatchEnvelope['records'][number],
  ) {
    return this.use(false, (db) =>
      db.transaction(
        (tx) => {
          assertPrivateStateLocksHeld();
          if (
            tx
              .select({ scope: notificationResets.scope })
              .from(notificationResets)
              .where(eq(notificationResets.scope, journalScope))
              .get()
          )
            throw new Error('notification-reset-in-progress');
          const header = readHeader(tx, scope);
          if (!header || header.scope !== journalScope)
            throw snapshotGuard('journal-scope-mismatch');
          const records = dispatchMatches(
            tx,
            scope,
            eq(dispatchRecords.id, id),
            caller === undefined ? undefined : eq(dispatchRecords.threadId, caller),
          ).map((row) => {
            if (row.id !== row.data.id) throw new Error('dispatch-state-invalid');
            return dispatchRecordValue(row);
          });
          const current = {
            scope: header.scope,
            version: header.version,
            resetGeneration: header.resetGeneration,
            records,
          };
          const before = custodyInputs(current.records);
          const record = change(current);
          if (
            record.id !== id ||
            record.retirement?.worktreeRemovalAttemptedAt !== before.get(id)?.[1] ||
            record.worktree !== before.get(id)?.[0]
          )
            throw snapshotGuard('record-or-caller-changed');
          assertCheckoutCustody(
            this.shared,
            db.$client,
            this.agentId,
            tx,
            scope,
            current.records.map((entry) => (entry.id === record.id ? record : entry)),
            before,
          );
          const original = tx
            .select()
            .from(dispatchRecords)
            .where(and(eq(dispatchRecords.scope, scope), eq(dispatchRecords.id, record.id)))
            .get();
          const written = tx
            .update(dispatchRecords)
            .set(dispatchRecordRow(record, original && dispatchRecordValue(original)))
            .where(and(eq(dispatchRecords.scope, scope), eq(dispatchRecords.id, record.id)))
            .run();
          if (written.changes !== 1) throw snapshotGuard('sqlite-record-update-count');
          checkDispatchBudget(tx, scope, header);
        },
        { behavior: 'immediate' },
      ),
    );
  }

  registerDispatchOccurrence(
    scope: string,
    expected: Pick<DispatchEnvelope, 'scope' | 'resetGeneration' | 'openclawOccurrence'>,
    occurrence: NonNullable<DispatchEnvelope['openclawOccurrence']>,
  ) {
    return this.use(false, (db) =>
      db.transaction(
        (tx) => {
          assertPrivateStateLocksHeld();
          if (
            tx
              .select({ scope: notificationResets.scope })
              .from(notificationResets)
              .where(eq(notificationResets.scope, expected.scope))
              .get()
          )
            throw new Error('notification-reset-in-progress');
          const original = readHeader(tx, scope);
          const state = original ?? {
            version: 4 as const,
            scope: expected.scope,
            resetGeneration: 'initial',
            openclawOccurrence: undefined,
          };
          if (state.version !== 4 || state.scope !== expected.scope)
            throw new Error('dispatch-state-invalid');
          if (state.resetGeneration !== expected.resetGeneration)
            throw new Error('notification-reset-stale-operation');
          if (isDeepStrictEqual(state.openclawOccurrence, occurrence)) return;
          if (!isDeepStrictEqual(state.openclawOccurrence, expected.openclawOccurrence))
            throw new Error('dispatch-occurrence-mismatch');
          const next = { ...state, openclawOccurrence: occurrence };
          checkDispatchBudget(tx, scope, next);
          const row = { scope, ...dispatchStateRow(next, original) };
          tx.insert(dispatchState)
            .values(row)
            .onConflictDoUpdate({ target: dispatchState.scope, set: row })
            .run();
        },
        { behavior: 'immediate' },
      ),
    );
  }

  saveDispatch(
    scope: string,
    { records, ...value }: DispatchEnvelope,
    expected: DispatchEnvelope,
    resetOwner = false,
  ) {
    return this.changeDispatch(scope, expected.scope, resetOwner, (current) => {
      if (current.resetGeneration !== expected.resetGeneration)
        throw new Error('notification-reset-stale-operation');
      // Registration can also land after the file-locked writer's final read.
      if (
        current.openclawOccurrence &&
        !isDeepStrictEqual(current.openclawOccurrence, expected.openclawOccurrence) &&
        isDeepStrictEqual({ ...value, records: expected.records }, expected)
      ) {
        expected = { ...expected, openclawOccurrence: current.openclawOccurrence };
        value = { ...value, openclawOccurrence: current.openclawOccurrence };
      }
      if (!isDeepStrictEqual(normalizeDispatchPickup(current), expected))
        throw new DispatchSnapshotConflict(expected, current);
      return { state: { ...value, records }, result: undefined };
    });
  }

  changeDispatch<T>(
    scope: string,
    journalScope: string,
    resetOwner: boolean,
    change: (current: DispatchEnvelope) => { state?: DispatchEnvelope; result: T },
    lifecycleId?: string,
  ) {
    return this.use(
      false,
      (db) =>
        db.transaction(
          (tx) => {
            assertPrivateStateLocksHeld();
            if (
              !resetOwner &&
              tx
                .select({ scope: notificationResets.scope })
                .from(notificationResets)
                .where(eq(notificationResets.scope, journalScope))
                .get()
            )
              throw new Error('notification-reset-in-progress');
            const {
              rows: stored,
              header,
              current: original,
            } = readDispatchRows(tx, scope, lifecycleId);
            const current = original ?? {
              version: 4,
              scope: journalScope,
              resetGeneration: 'initial',
              records: [],
            };
            const pendingPublications =
              current.retirementEffects?.filter((effect) => effect.publicationAttempt) ?? [];
            const before = custodyInputs(current.records);
            const headerBefore = rememberWriters({ ...current }, priorWriters(current));
            const changed = (() => {
              try {
                return change(current);
              } catch (error) {
                if (isDispatchSnapshotConflict(error)) error.attribute(current);
                throw error;
              }
            })();
            const { state, result } = changed;
            if (!state) return { result };
            const { records, ...value } = state;
            if (state.resetGeneration === current.resetGeneration) {
              releaseSettledDestinations(db.$client, this.agentId, pendingPublications, state);
            }
            assertCheckoutCustody(
              this.shared,
              db.$client,
              this.agentId,
              tx,
              scope,
              records,
              before,
            );
            if (lifecycleId) {
              const peers = (items: DispatchEnvelope['records']) =>
                items.filter((r) => r.id !== lifecycleId);
              if (
                !header ||
                !stored.some((r) => r.id === lifecycleId) ||
                !isDeepStrictEqual(peers(records), peers(stored.map(dispatchRecordValue))) ||
                !isDeepStrictEqual(
                  records.map((r) => r.id),
                  stored
                    .filter(
                      (r) => r.id !== lifecycleId || records.some((v) => v.id === lifecycleId),
                    )
                    .map((r) => r.id),
                )
              )
                throw new Error('dispatch-task-isolation-required');
              const passes = dispatchStateValue(header).openclawPasses;
              if (passes) {
                value.openclawPasses = structuredClone(passes);
                headerBefore.openclawPasses = passes;
                if (!records.some((r) => r.id === lifecycleId))
                  for (const pass of value.openclawPasses) {
                    pass.selected = pass.selected.filter((id) => id !== lifecycleId);
                    pass.recovery = pass.recovery.filter((id) => id !== lifecycleId);
                    if (pass.started)
                      pass.started = pass.started.filter((id) => id !== lifecycleId);
                  }
              }
            }
            const row = { scope, ...dispatchStateRow(value, headerBefore) };
            if (!header || !isDeepStrictEqual(header, row)) {
              tx.insert(dispatchState)
                .values(row)
                .onConflictDoUpdate({ target: dispatchState.scope, set: row })
                .run();
            }
            const previous = new Map(stored.map((row) => [row.id, row]));
            saveOrderedRows(
              tx,
              dispatchRecords,
              scope,
              records.map((record, position) => ({
                scope,
                id: record.id,
                position,
                ...dispatchRecordRow(
                  record,
                  previous.has(record.id)
                    ? dispatchRecordValue(previous.get(record.id)!)
                    : undefined,
                ),
              })),
              stored,
            );
            if (lifecycleId) checkDispatchBudget(tx, scope, value);
            return { result };
          },
          { behavior: 'immediate' },
        ).result,
    );
  }

  clearIntake(scope: string) {
    return this.use(false, (db) =>
      db.transaction((tx) => {
        tx.delete(intakeRecords).where(eq(intakeRecords.scope, scope)).run();
        tx.delete(intakeState).where(eq(intakeState.scope, scope)).run();
      }),
    );
  }
}

class SqliteInstallationStore extends SqliteDatabase {
  constructor(location: SqliteInstallation) {
    super(
      location.installationRoot,
      'agent-system.sqlite',
      'agent-system-storage',
      join(location.schemaRoot, 'installation-migrations'),
      location.verifyCodexScheduleSource ? () => requireNoCodexScheduleOwners(location) : undefined,
    );
  }

  private readonly records = sqliteRecords<InstallationRows>(
    installationTables,
    this.use.bind(this),
  );
  readonly read = this.records.read;
  readonly write = this.records.write;

  activateGoogle(row: InstallationRows['googleActivations'], previousGeneration?: string) {
    const table = installationTables.googleActivations;
    return this.use(false, (db) =>
      db.transaction(
        (tx) => {
          assertPrivateStateLocksHeld();
          const current = tx.select().from(table).where(eq(table.home, row.home)).get();
          if (
            current?.value.generation !== previousGeneration ||
            (current && current.value.agentId !== row.value.agentId)
          )
            return false;
          if (current)
            tx.update(table).set({ value: row.value }).where(eq(table.home, row.home)).run();
          else tx.insert(table).values(row).run();
          return true;
        },
        { behavior: 'immediate' },
      ),
    );
  }

  async readScheduleOwner(scope: string) {
    try {
      return await this.use(true, (db) => {
        // Install can look up the previous agent before this migration is applied.
        if (
          !db.$client
            .prepare(
              "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'codex_schedule_owners'",
            )
            .get()
        )
          return;
        return db
          .select()
          .from(codexScheduleOwners)
          .where(eq(codexScheduleOwners.scope, scope))
          .get();
      });
    } catch (error) {
      if (nodeErrorCode(error) !== 'ENOENT') throw error;
    }
  }

  saveScheduleOwner(owner: InstallationRows['codexScheduleOwners']) {
    return this.use(false, (db) => advanceScheduleOwner(db.$client, 'main', owner));
  }

  async readCodexLauncher() {
    const migrations = this.migrations();
    try {
      return await this.use(true, (db) =>
        db.transaction((tx) => {
          this.migrationPlan(db.$client, migrations);
          // Binding can run before Install creates the launcher table.
          const exists = db.$client
            .prepare(
              "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'codex_launchers'",
            )
            .get();
          if (!exists) return;
          const table = launcherTable(db.$client);
          return tx
            .select({ path: table.path, sha256: table.sha256 })
            .from(table)
            .where(eq(table.id, 'launcher'))
            .get();
        }),
      );
    } catch (error) {
      if (nodeErrorCode(error) !== 'ENOENT') throw error;
    }
  }

  async saveCodexLauncher(record: Omit<InstallationRows['codexLaunchers'], 'id'>) {
    assertPrivateStateLocksHeld();
    const migrations = this.migrations();
    const baseline = migrations[0];
    if (!baseline) throw new Error('no packaged SQLite migrations');
    const ddl = launcherTableStatement(baseline);
    const { db } = await this.createConnection();
    try {
      db.transaction(
        (tx) => {
          this.migrationPlan(db.$client, migrations);
          // Binding can precede Install. Prepare only this table, without advancing migration history.
          db.$client.exec(ddl);
          const table = launcherTable(db.$client);
          tx.insert(table)
            .values({ id: 'launcher', ...record })
            .onConflictDoUpdate({ target: table.id, set: record })
            .run();
        },
        { behavior: 'immediate' },
      );
    } finally {
      db.$client.close();
    }
  }

  // The agent write transaction is already open. Attach only for an actual custody
  // change; keep the shared reservation and agent write in the same SQLite commit.
  attachForCustody(client: DatabaseSync) {
    assertPrivateDirectory(lstatSync(this.root), {
      currentUid: process.getuid?.(),
      label: 'agent storage',
    });
    const fd = openSync(this.path, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      this.checkFile(fstatSync(fd));
      const url = pathToFileURL(this.path);
      url.searchParams.set('mode', 'rw');
      client.prepare('ATTACH DATABASE ? AS installation').run(url.href);
    } finally {
      closeSync(fd);
    }
  }

  async attach(client: DatabaseSync) {
    await this.checkDirectory();
    const url = pathToFileURL(this.path);
    url.searchParams.set('mode', 'rw');
    await this.withCheckedFile(false, false, () =>
      client.prepare('ATTACH DATABASE ? AS installation').run(url.href),
    );
  }

  async hasReplyPublication(key: InstallationRows['replyPublications']) {
    const rows = await this.read({ replyPublications: key });
    return rows.replyPublications.length > 0;
  }

  changeSidebarPlacement(scope: string, change: SidebarPlacementChange) {
    return this.use(false, (db) =>
      db.transaction(
        (tx) => {
          assertPrivateStateLocksHeld();
          const current = tx
            .select()
            .from(sidebarPlacements)
            .where(eq(sidebarPlacements.scope, scope))
            .get();
          const { value, result } = change(current && sidebarValue(current));
          if (value) {
            const row = sidebarRow(scope, value);
            tx.insert(sidebarPlacements)
              .values(row)
              .onConflictDoUpdate({
                target: sidebarPlacements.scope,
                set: row,
              })
              .run();
          }
          return result;
        },
        { behavior: 'immediate' },
      ),
    );
  }

  saveAssignmentClaims(state: AssignmentClaimState, previous?: AssignmentClaimState) {
    const { claims, ...identity } = state;
    return this.use(false, (db) =>
      db.transaction(
        (tx) => {
          assertPrivateStateLocksHeld();
          const identities = tx.select().from(instances).limit(2).all();
          if (!previous) {
            if (identities.length) throw new Error('claim-checkpoint-conflict');
            tx.insert(instances).values(instanceRow(identity)).run();
          } else {
            const expected = omit(previous, 'claims');
            const current = identities[0];
            if (
              identities.length !== 1 ||
              current?.id !== expected.instanceId ||
              !isDeepStrictEqual(instanceValue(current), expected)
            )
              throw new Error('claim-checkpoint-conflict');
            if (
              !isDeepStrictEqual(identity, expected) &&
              tx
                .select({ id: assignmentClaims.id })
                .from(assignmentClaims)
                .where(
                  sql`json_extract(${assignmentClaims.data}, '$.manualPostPending') = 1 OR json_extract(${assignmentClaims.data}, '$.automaticPostPending') = 1 OR json_extract(${assignmentClaims.data}, '$.cleanupRunning') = 1`,
                )
                .limit(1)
                .get()
            )
              throw new Error('claim-publication-unconfirmed');
            if (
              !isDeepStrictEqual(identity, expected) &&
              tx
                .select({ id: assignmentClaims.id })
                .from(assignmentClaims)
                .where(sql`json_extract(${assignmentClaims.data}, '$.acceptanceEditPending') = 1`)
                .limit(1)
                .get()
            )
              throw new Error('claim-acceptance-unconfirmed');
            if (!isDeepStrictEqual(identity, expected))
              tx.update(instances)
                .set(instanceRow(identity))
                .where(eq(instances.id, expected.instanceId))
                .run();
          }

          for (const id of new Set([
            ...Object.keys(previous?.claims ?? {}),
            ...Object.keys(claims),
          ])) {
            const before = previous?.claims[id];
            const after = claims[id];
            if (isDeepStrictEqual(before, after)) continue;
            if (!before && after) {
              const inserted = tx
                .insert(assignmentClaims)
                .values(claimRow(id, after))
                .onConflictDoNothing()
                .run();
              if (!inserted.changes) throw new Error('claim-checkpoint-conflict');
              continue;
            }

            const key = eq(assignmentClaims.id, id);
            const current = tx.select().from(assignmentClaims).where(key).get();
            if (!current || !isDeepStrictEqual(claimValue(current), before))
              throw new Error('claim-checkpoint-conflict');
            if (after) tx.update(assignmentClaims).set(claimRow(id, after)).where(key).run();
            else tx.delete(assignmentClaims).where(key).run();
          }
          // The caller's snapshot cannot account for peer inserts. Count UTF-8
          // bytes of the merged claim map without loading any other claim into JS.
          const aggregate = db.$client
            .prepare(
              `SELECT coalesce(sum(
            octet_length(json_quote(claim_key)) + 2 +
            octet_length(json_patch(data, json_object(
              'instanceId', instance_id, 'firstPass', first_pass_id,
              'attempted', json(iif(attempted,'true','false')),
              'commentId', comment_database_id, 'winnerId', winner_comment_database_id,
              'cleanupPending', json(case cleanup_pending when 1 then 'true' when 0 then 'false' end),
              'cleaned', json(case is_cleaned when 1 then 'true' when 0 then 'false' end)
            )))
          ),0) as bytes FROM assignment_claims`,
            )
            .get();
          const bytes =
            Buffer.byteLength(JSON.stringify({ ...identity, claims: {} })) +
            Math.max(0, Number(aggregate?.bytes) - 1);
          if (bytes > maximumClaimBytes)
            throw new Error('assignment claims exceed their size limit');
        },
        { behavior: 'immediate' },
      ),
    );
  }

  readRepository(root: string, id: string) {
    return this.use(true, (db): RepositoryRecord | undefined => {
      const row = db
        .select()
        .from(managedRepositories)
        .where(and(eq(managedRepositories.root, root), eq(managedRepositories.id, id)))
        .get();
      if (!row) return;
      return {
        version: 1,
        repositoryId: row.id,
        source: row.source,
        path: row.path,
        ...(row.temporaryPath !== null && { temporaryPath: row.temporaryPath }),
      };
    });
  }

  saveRepository(root: string, record: RepositoryRecord) {
    return this.use(false, (db) => {
      assertPrivateStateLocksHeld();
      const paths = {
        source: record.source,
        path: record.path,
        temporaryPath: record.temporaryPath ?? null,
      };
      db.insert(managedRepositories)
        .values({ root, id: record.repositoryId, ...paths })
        .onConflictDoUpdate({
          target: [managedRepositories.root, managedRepositories.id],
          set: paths,
        })
        .run();
    });
  }
}

async function requireNoCodexScheduleOwners(location: SqliteInstallation) {
  for await (const { agent } of sqliteAgentDatabases(location))
    await agent.requireNoCodexScheduleOwner();
}

export function bindSqliteInstallation(installation: SqliteInstallation) {
  return new SqliteInstallationStore(installation);
}

export function bindSqliteStorage(
  installation: SqliteInstallation,
  agentId: string,
  shared = bindSqliteInstallation(installation),
): BoundStorage &
  Record<keyof BoundStorage, StorageSchema & Pick<SqliteDatabase, 'exportSnapshot'>> {
  if (!/^[a-z0-9][a-z0-9-]*$/u.test(agentId)) throw new Error('invalid agent database name');
  return {
    agent: new SqliteAgentStore(installation, agentId, shared),
    installation: shared,
  };
}

export async function* sqliteAgentDatabases(
  installation: SqliteInstallation,
  shared = bindSqliteInstallation(installation),
) {
  const names = await readdir(installation.agentRoot).catch((error: unknown) => {
    if (nodeErrorCode(error) !== 'ENOENT') throw error;
    return [];
  });
  for (const name of names) {
    const match = /^([a-z0-9][a-z0-9-]*)\.sqlite$/u.exec(name);
    if (match) {
      const agentId = match[1]!;
      yield {
        agentId,
        agent: new SqliteAgentStore(installation, agentId, shared),
      };
    }
  }
}
