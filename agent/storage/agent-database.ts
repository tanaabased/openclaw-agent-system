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
import { draftSchema, type ReplyDraft } from '../tasks/feedback/reply-store.ts';
import {
  notificationResetSchema,
  type NotificationResetRecord,
} from '../notification-reset-state.ts';
import type { PickupEnrollment } from '../issue-pickup-enrollment.ts';
import {
  intakeRecordRow,
  intakeStateRow,
  dispatchRecordRow,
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
import { isOpenClawLedger } from '../automations/automation-store.ts';
import { AutomationError, CodexAutomationError } from '../automations/automation-errors.ts';
import { pickupDispatchScope, type DispatchEnvelope } from './dispatch-backend.ts';
import { normalizeDispatchPickup } from '../tasks/dispatch/dispatch-state.ts';
import { stateSnapshotConflictCode } from '../../core/merge-state-snapshot.ts';
import { assertPrivateStateLocksHeld } from '../../core/private-state-lock-context.ts';
import { constants } from 'node:fs';
import { lstat, open, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  replyPublicationKey,
  replyPublicationReserved,
  stageReplyPublications,
} from './reply-publication.ts';
import { isDeepStrictEqual } from 'node:util';
import { backup, DatabaseSync } from 'node:sqlite';

import { and, eq, gte, getTableColumns, inArray, sql } from 'drizzle-orm';
import { omit } from 'lodash-es';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { drizzle } from 'drizzle-orm/node-sqlite';
import { migrateSync } from 'drizzle-orm/sqlite-core';
import {
  validCodexScheduleOwner,
  validateCodexLedger,
  type Ledger,
} from '../automations/codex-automation-ledger.ts';

import ensurePrivateStateDirectories, {
  assertPrivateDirectory,
} from '../../core/ensure-private-state-directories.ts';
import packageMetadata from '../../package.json' with { type: 'json' };
import * as agentTables from './schema.ts';
import * as installationTables from './installation-schema.ts';
import sqliteRecords, { migrationPayloadColumn } from './sqlite-records.ts';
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
  instances,
  managedRepositories,
  sidebarPlacements,
} from './installation-schema.ts';
import {
  assignmentClaimSchema,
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
  const data = sql<string>`${sql.identifier(migrationPayloadColumn(client, 'automation_threads'))}`;
  const extracted = client
    .prepare("SELECT 1 FROM pragma_table_info('automation_threads') WHERE name='phase'")
    .get();
  const rows: (
    | { scope: string; id: string; data: string }
    | (Omit<AgentRows['automationThreads'], 'data'> & { data: string })
  )[] = extracted
    ? db
        .select({ ...getTableColumns(table), data })
        .from(table)
        .all()
    : db.select({ scope: table.scope, id: table.id, data }).from(table).all();
  for (const row of rows) {
    try {
      const payload = JSON.parse(row.data);
      const record = 'phase' in row ? threadRecordFromRow({ ...row, data: payload }) : payload;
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

/** Inspect the same per-conversation collection as DirectEntryStore, on either side of batch 3. */
function checkDirectEntries(client: DatabaseSync) {
  const { scope, kind, id } = directEntries;
  drizzle({ client }).transaction((tx) => {
    const rawData = sql<string>`${sql.identifier(migrationPayloadColumn(client, 'direct_entries'))}`;
    const extracted = client
      .prepare(
        "SELECT 1 FROM pragma_table_info('direct_entries') WHERE name='implementation_target'",
      )
      .get();
    for (const group of tx.selectDistinct({ scope, kind }).from(directEntries).all()) {
      const key = and(eq(scope, group.scope), eq(kind, group.kind));
      // Decode JSON after reading the key so malformed payloads retain an actionable diagnostic.
      const rows: (
        { id: string; data: string } | (Omit<AgentRows['directEntries'], 'data'> & { data: string })
      )[] = extracted
        ? tx
            .select({ ...getTableColumns(directEntries), data: rawData })
            .from(directEntries)
            .where(key)
            .orderBy(id)
            .all()
        : tx.select({ id, data: rawData }).from(directEntries).where(key).orderBy(id).all();
      function invalid(rowId: string, field: string): never {
        throw new AgentSystemLifecycleError(
          'agent-storage',
          group.kind + '-state-invalid',
          `direct_entries (scope=${group.scope}, kind=${group.kind}, id=${rowId}) has invalid ${field}`,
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
        const identity = group.kind === 'implementation' ? 'id' : 'digest';
        if (!('implementationTarget' in row)) {
          if (payload?.[identity] !== row.id) invalid(row.id, identity);
          return payload;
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
  });
}

// Check the complete legacy records before splitting them. The runtime validators also cover
// retained receipts and recovery payloads that SQLite would otherwise copy without inspecting.
function checkRecoveryMigration(client: DatabaseSync, pending: readonly { name: string }[]) {
  function check(
    table: 'reply_drafts' | 'notification_resets' | 'assignment_claims',
    code: string,
    valid: (row: Record<string, unknown>, value: unknown) => boolean,
  ) {
    if (!client.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table))
      return;
    for (const row of client.prepare(`SELECT * FROM ${table}`).iterate()) {
      let value: unknown;
      try {
        value = JSON.parse(String(row.value));
      } catch {
        value = undefined;
      }
      if (!valid(row, value))
        throw new AgentSystemLifecycleError(
          table === 'assignment_claims' ? 'agent-system-storage' : 'agent-storage',
          code,
          `invalid legacy ${table} record (${[row.scope && 'scope=' + row.scope, row.id && 'id=' + row.id].filter(Boolean).join(', ')})`,
        );
    }
  }
  if (pending.some((m) => m.name.endsWith('_extract-replies-and-notification-resets'))) {
    check(
      'reply_drafts',
      'reply-state-invalid',
      (row, value) => Value.Check(draftSchema, value) && value.id === row.id,
    );
    check(
      'notification_resets',
      'notification-reset-state-invalid',
      (row, value) => Value.Check(notificationResetSchema, value) && value.scope === row.scope,
    );
  }
  if (pending.some((m) => m.name.endsWith('_extract-assignment-claims')))
    check(
      'assignment_claims',
      'assignment-claim-state-invalid',
      (row, value) =>
        Value.Check(assignmentClaimSchema, value) && /^[a-f0-9]{64}$/.test(String(row.id)),
    );
}

function hasMigrationHistory(client: DatabaseSync) {
  return !!(
    client
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='__drizzle_migrations'")
      .get() && client.prepare('SELECT 1 FROM __drizzle_migrations LIMIT 1').get()
  );
}

const restoreScheduleSource =
  'Restore the matching agent-system.sqlite from backup before running Install.';
const retireSchedulesMigration = '20261130020651_retire-installation-schedules';
const codexLauncherMigration = '20261130130127_codex_launcher';

class SqliteDatabase {
  readonly path: string;

  constructor(
    private readonly root: string,
    private readonly filename: string,
    private readonly component: 'agent-storage' | 'agent-system-storage',
    private readonly migrationsFolder: string,
    private readonly prepareMigration?: (pending: string[], client: DatabaseSync) => Promise<void>,
    private readonly transferSchedules?: (client: DatabaseSync) => Promise<void>,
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
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        (stat.mode & 0o077) !== 0 ||
        stat.uid !== process.getuid?.()
      )
        throw new Error('agent storage requires a private, owned database file');
      return run(stat.size === 0);
    } finally {
      await file.close();
    }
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

  private pendingMigrations(client: DatabaseSync) {
    const migrations = readMigrationFiles({ migrationsFolder: this.migrationsFolder });
    if (!migrations.length) throw new Error('no packaged migrations in ' + this.migrationsFolder);
    const journal = client
      .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = '__drizzle_migrations'")
      .get();
    const packaged = new Map(migrations.map(({ name, hash }) => [name, hash]));
    const applied = new Set<string>();
    if (journal) {
      for (const { name, hash } of client
        .prepare('SELECT name, hash FROM __drizzle_migrations')
        .all()) {
        if (typeof name !== 'string' || !packaged.has(name))
          throw new AgentSystemLifecycleError(
            this.component,
            this.component + '-unknown-migration',
            'unknown applied migration ' +
              String(name) +
              '; use an Agent System version that includes it',
          );
        if (hash !== packaged.get(name))
          throw new AgentSystemLifecycleError(
            this.component,
            this.component + '-checksum-mismatch',
            'migration checksum mismatch for ' + name,
          );
        applied.add(name);
      }
    }
    return migrations.filter((migration) => !applied.has(migration.name));
  }

  private checkWorkflowRecords(client: DatabaseSync) {
    if (this.component !== 'agent-storage') return;
    const tables = new Set(
      client
        .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
        .all()
        .map(({ name }) => name),
    );
    if (tables.has('automation_registrations')) {
      const orphan = client
        .prepare(
          'SELECT scope, id FROM automation_registrations r ' +
            (tables.has('automation_state')
              ? 'WHERE NOT EXISTS (SELECT 1 FROM automation_state h WHERE h.scope = r.scope) '
              : '') +
            'LIMIT 1',
        )
        .get();
      if (orphan)
        throw new AgentSystemLifecycleError(
          this.component,
          'automation-ownership-invalid',
          'automation registration ' +
            orphan.id +
            ' has no schedule owner in scope ' +
            orphan.scope,
        );
    }
    if (tables.has('automation_threads')) checkAutomationThreads(client);
    if (tables.has('direct_entries')) checkDirectEntries(client);
    for (const family of ['intake', 'dispatch'] as const) {
      const records = family + '_records';
      const headers = family + '_state';
      // The first migration created record tables only. They can catch up while empty.
      if (!tables.has(records) && !tables.has(headers)) continue;
      // OpenClaw pickup prefixes the SQL key while the header retains the original scope.
      const prefix = family === 'dispatch' ? pickupDispatchScope('') : '';
      const headerData = migrationPayloadColumn(client, headers);
      const recordData = migrationPayloadColumn(client, records);
      const invalid = tables.has(headers)
        ? client
            .prepare(
              `
            SELECT scope FROM ${headers}
            WHERE CASE WHEN json_valid(${headerData}) THEN
              json_type(${headerData}, '$.scope') IS NOT 'text'
              OR json_extract(${headerData}, '$.scope') IS NOT CASE
                WHEN instr(scope, :prefix) = 1 THEN substr(scope, length(:prefix) + 1)
                ELSE scope END
            ELSE 1 END
            UNION ALL
            SELECT scope FROM ${records} AS r
            WHERE NOT EXISTS (SELECT 1 FROM ${headers} AS h WHERE h.scope = r.scope)
               OR CASE WHEN json_valid(r.${recordData}) THEN
                 json_type(r.${recordData}, '$.id') IS NOT 'text' OR json_extract(r.${recordData}, '$.id') IS NOT id
                 OR (:intake AND (json_type(r.${recordData}, '$.scope') IS NOT 'text'
                                  OR json_extract(r.${recordData}, '$.scope') IS NOT scope))
               ELSE 1 END
            LIMIT 1`,
            )
            .get({ prefix, intake: Number(family === 'intake') })
        : client.prepare(`SELECT scope FROM ${records} LIMIT 1`).get();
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
        const pending = this.pendingMigrations(client);
        if (!migrationOnly) {
          this.checkWorkflowRecords(client);
          checkRecoveryMigration(client, pending);
        }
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
    const { db, empty } = await this.createConnection();
    try {
      const pending = this.pendingMigrations(db.$client);
      if (pending.length) {
        // Keep legacy writers and competing installers out until the source tables are retired.
        db.$client.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT');
        const remaining = this.pendingMigrations(db.$client);
        this.checkWorkflowRecords(db.$client);
        checkRecoveryMigration(db.$client, remaining);
        await this.prepareMigration?.(
          remaining.map((m) => m.name),
          db.$client,
        );
        const migrations = readMigrationFiles({ migrationsFolder: this.migrationsFolder });
        if (this.transferSchedules && remaining.some((m) => m.name === retireSchedulesMigration)) {
          const cut = migrations.findIndex((m) => m.name === retireSchedulesMigration);
          migrateSync(migrations.slice(0, cut), db._.session);
          await this.transferSchedules(db.$client);
        }
        if (remaining.length) migrateSync(migrations, db._.session);
      } else this.checkWorkflowRecords(db.$client);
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

function readRegistrationRows(
  tx: Transaction,
  scope: string,
  nativeId?: string,
  ordered = true,
  payloadColumn: 'value' | 'data' = 'data',
) {
  // A shared-installation catch-up can encounter an agent at the batch 1 schema.
  const columns = getTableColumns(automationRegistrations);
  return tx
    .select({
      ...columns,
      data:
        payloadColumn === 'data'
          ? columns.data
          : sql`${sql.identifier(payloadColumn)}`.mapWith(columns.data),
      position: ordered ? columns.position : sql<number>`rowid`,
    })
    .from(automationRegistrations)
    .where(
      and(
        eq(automationRegistrations.scope, scope),
        nativeId === undefined ? undefined : eq(automationRegistrations.nativeId, nativeId),
      ),
    )
    .orderBy(ordered ? columns.position : sql`rowid`)
    .all();
}

function readScheduleHeader(tx: Transaction, scope: string) {
  const row = tx.select().from(automationState).where(eq(automationState.scope, scope)).get();
  return row && scheduleHeader(row);
}

function readScheduleLedger(tx: Transaction, scope: string, nativeId?: string) {
  const header = readScheduleHeader(tx, scope);
  const records = readRegistrationRows(tx, scope, nativeId).map(registrationRecord);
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

function readDispatch(tx: Transaction, scope: string) {
  const header = tx.select().from(dispatchState).where(eq(dispatchState.scope, scope)).get();
  const rows = tx
    .select()
    .from(dispatchRecords)
    .where(eq(dispatchRecords.scope, scope))
    .orderBy(dispatchRecords.position)
    .all();
  if ((!header && rows.length) || rows.some(({ id, data }) => data?.id !== id))
    throw new Error('dispatch-state-invalid');
  return header && { ...dispatchStateValue(header), records: rows.map(dispatchRecordValue) };
}

function readIntake(tx: Transaction, scope: string) {
  const state = tx.select().from(intakeState).where(eq(intakeState.scope, scope)).get();
  const records = tx
    .select()
    .from(intakeRecords)
    .where(eq(intakeRecords.scope, scope))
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

class SqliteAgentStore extends SqliteDatabase {
  constructor(
    location: SqliteInstallation,
    agentId: string,
    private readonly shared: SqliteInstallationStore,
  ) {
    super(
      location.agentRoot,
      agentId + '.sqlite',
      'agent-storage',
      join(location.schemaRoot, 'migrations'),
    );
  }

  readAutomationLedger(scope: string, nativeId?: string) {
    return this.use(true, (db) => db.transaction((tx) => readScheduleLedger(tx, scope, nativeId)));
  }

  saveAutomationLedger(
    runtime: 'codex' | 'openclaw',
    ledger: RegistrationLedger,
    expected: RegistrationLedger,
  ) {
    const { records, ...header } = JSON.parse(JSON.stringify(ledger)) as RegistrationLedger;
    const { records: before, ...expectedHeader } = expected;
    const { scope } = header;
    const ErrorType = runtime === 'codex' ? CodexAutomationError : AutomationError;
    if (scope !== expected.scope || new Set(records.map((r) => r.id)).size !== records.length)
      throw new ErrorType('automation-ownership-invalid');
    return this.use(false, (db) =>
      db.transaction(
        (tx) => {
          assertPrivateStateLocksHeld();
          const current = readScheduleHeader(tx, scope);
          const stored = readRegistrationRows(tx, scope);
          const saved = stored.map(registrationRecord);
          if (!current && saved.length) throw new ErrorType('automation-ownership-invalid');
          const conflict = () => new ErrorType('automation-journal-busy');
          if (!isDeepStrictEqual(current ?? { version: 1, scope }, expectedHeader))
            throw conflict();
          let merged: RegistrationLedger['records'][number][] = records;
          if (!isDeepStrictEqual(saved, before)) {
            // A Codex handoff authorizes one action from a plan over the whole ledger.
            if (runtime === 'codex') throw conflict();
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
      ),
    );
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

  async importSchedule(source: ReturnType<typeof drizzle>, scope: string, agentId: string) {
    const header = source
      .select()
      .from(automationState)
      .where(eq(automationState.scope, scope))
      .get();
    if (!header) throw new Error('missing schedule header in ' + scope);
    const records = source.transaction((tx) => readRegistrationRows(tx, scope));
    const expected = { ...scheduleHeader(header), records: records.map(registrationRecord) };
    if (!expected.binding || !validCodexScheduleOwner(expected, scope, agentId))
      throw new Error('invalid Codex schedule owner for ' + scope);
    validateCodexLedger(expected, scope, agentId);
    await this.use(false, (db) =>
      db.transaction(
        (tx) => {
          const current = readScheduleHeader(tx, scope);
          if (current && (!current.binding || !validCodexScheduleOwner(current, scope, agentId)))
            throw new Error('conflicting destination schedule owner for ' + scope);
          if (
            !current &&
            tx
              .select({ id: automationRegistrations.id })
              .from(automationRegistrations)
              .where(eq(automationRegistrations.scope, scope))
              .limit(1)
              .get()
          )
            throw new Error('destination registrations have no schedule owner for ' + scope);
          tx.delete(automationRegistrations).where(eq(automationRegistrations.scope, scope)).run();
          for (const row of records) tx.insert(automationRegistrations).values(row).run();
          tx.insert(automationState)
            .values(header)
            .onConflictDoUpdate({ target: automationState.scope, set: header })
            .run();
          const actual = readScheduleLedger(tx, scope);
          if (!isDeepStrictEqual(actual, expected))
            throw new Error('schedule transfer verification failed for ' + scope);
        },
        { behavior: 'immediate' },
      ),
    );
  }

  workflowLockPath(family: AgentLockFamily, scope: string) {
    return agentWorkflowLockPath(this.path, family, scope);
  }

  async stageReplyMigration(shared: DatabaseSync) {
    return this.use(true, (db) => stageReplyPublications(shared, db.$client));
  }

  async requireNoCodexScheduleOwner() {
    await this.use(true, (db) => {
      const client = db.$client;
      const columns = client
        .prepare("SELECT name FROM pragma_table_info('automation_state')")
        .all();
      if (!columns.length) return;
      const binding = columns.some((c) => c.name === 'agent_id')
        ? 'agent_id IS NOT NULL OR codex_home IS NOT NULL OR workspace IS NOT NULL'
        : 'json_type(' +
          migrationPayloadColumn(client, 'automation_state') +
          ", '$.binding') IS NOT NULL";
      const owner = client
        .prepare('SELECT scope FROM automation_state WHERE ' + binding + ' LIMIT 1')
        .get();
      if (owner)
        throw new CodexAutomationError(
          'automation-storage-source-missing',
          `Cannot verify schedule ownership for ${owner.scope} in ${this.path}. ${restoreScheduleSource}`,
        );
    });
  }

  async stageCodexSchedules(shared: DatabaseSync, agentId: string) {
    return this.use(true, (db) =>
      db.transaction((tx) => {
        if (
          !tx.get(
            sql`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'automation_state'`,
          )
        )
          return;
        const header = shared.prepare('INSERT INTO prior_automation_state VALUES (?, ?)');
        const registration = shared.prepare(
          'INSERT INTO prior_automation_registrations VALUES (?, ?, ?)',
        );
        // Other agent files may still be at the pre-extraction schema during catch-up.
        const extracted = tx.get(
          sql`SELECT 1 FROM pragma_table_info('automation_registrations') WHERE name='native_id'`,
        );
        const payloadColumn = migrationPayloadColumn(db.$client, 'automation_registrations');
        const headers = db.$client
          .prepare("SELECT 1 FROM pragma_table_info('automation_state') WHERE name='agent_id'")
          .get()
          ? tx
              .select()
              .from(automationState)
              .all()
              .map((row) => ({ scope: row.scope, data: scheduleHeader(row) }))
          : tx
              .select({
                scope: automationState.scope,
                data: sql<string>`${sql.identifier(migrationPayloadColumn(db.$client, 'automation_state'))}`,
              })
              .from(automationState)
              .all()
              .map((row) => ({
                scope: row.scope,
                data: JSON.parse(row.data) as Omit<Ledger, 'records'>,
              }));
        const ordered = !!tx.get(
          sql`SELECT 1 FROM pragma_table_info('automation_registrations') WHERE name='position'`,
        );
        for (const { scope, data } of headers) {
          const rows = extracted
            ? readRegistrationRows(tx, scope, undefined, ordered, payloadColumn).map((row) => ({
                id: row.id,
                record: registrationRecord(row),
              }))
            : tx
                .all<{ id: string; value: string }>(
                  sql`SELECT id,value FROM automation_registrations WHERE scope=${scope} ORDER BY rowid`,
                )
                .map((row) => ({ id: row.id, record: JSON.parse(row.value) }));
          if (
            !data.binding &&
            isOpenClawLedger({ ...data, records: rows.map((row) => row.record) })
          )
            continue;
          if (data.binding?.agentId !== agentId)
            throw new CodexAutomationError('automation-ownership-invalid');
          header.run(scope, JSON.stringify(data));
          for (const { id, record } of rows) registration.run(scope, id, JSON.stringify(record));
        }
      }),
    );
  }

  hasReplyPublication(draft: Pick<ReplyDraft, 'authorNodeId' | 'publication'>) {
    return this.shared.hasReplyPublication(
      replyPublicationKey(draft.authorNodeId, draft.publication),
    );
  }

  private readonly records = sqliteRecords<AgentRows>(agentTables, this.use.bind(this));
  readonly read = this.records.read;
  readonly write = this.records.write;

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

  async readReplies(scope: string) {
    const { replyDrafts } = await this.read({ replyDrafts: { scope } });
    return replyDrafts.sort((a, b) => a.id.localeCompare(b.id)).map(draftValue);
  }

  saveReplies(
    scope: string,
    expected: ReadonlyMap<string, string>,
    changed: ReplyDraft[],
    removed: string[],
    checkSelection: boolean,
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
      if (publications.length) await this.shared.attachForReply(db.$client);
      db.transaction(
        (tx) => {
          assertPrivateStateLocksHeld();
          // Selection, update deduplication and retirement all depend on the whole session.
          const ids = [...changed.map(({ id }) => id), ...removed];
          const scopeKey = eq(replyDrafts.scope, scope);
          const rows = tx
            .select()
            .from(replyDrafts)
            .where(checkSelection ? scopeKey : and(scopeKey, inArray(replyDrafts.id, ids)))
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
                sql`DELETE FROM installation.reply_publications WHERE publisher = ${publisher} AND target = ${target}`,
              );
            } else {
              const inserted =
                tx.run(sql`INSERT INTO installation.reply_publications (publisher, target)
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

  async readDirectEntries(scope: string, kind: AgentRows['directEntries']['kind']) {
    const rows = await this.read({ directEntries: { scope, kind } });
    return rows.directEntries.map(directValue);
  }

  saveDirectEntries(
    scope: string,
    kind: AgentRows['directEntries']['kind'],
    entries: DirectEntry[],
    expected: DirectEntry[],
  ) {
    return this.use(false, (db) =>
      db.transaction(
        (tx) => {
          assertPrivateStateLocksHeld();
          const key = and(eq(directEntries.scope, scope), eq(directEntries.kind, kind));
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

  readIntake(scope: string) {
    return this.use(true, (db) => db.transaction((tx) => readIntake(tx, scope)));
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

  beginNotificationReset(record: NotificationResetRecord, expected: IntakeState | undefined) {
    return this.use(false, (db) =>
      db.transaction(
        (tx) => {
          assertPrivateStateLocksHeld();
          if (!isDeepStrictEqual(readIntake(tx, record.scope), expected))
            throw new Error('notification-reset-preview-changed');
          tx.insert(notificationResets).values(resetRow(record)).run();
          saveResetResources(tx, record);
        },
        { behavior: 'immediate' },
      ),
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

  readDispatch(scope: string) {
    return this.use(true, (db) => db.transaction((tx) => readDispatch(tx, scope)));
  }

  saveDispatch(scope: string, { records, ...value }: DispatchEnvelope, expected: DispatchEnvelope) {
    return this.use(false, (db) =>
      db.transaction(
        (tx) => {
          assertPrivateStateLocksHeld();
          const current = readDispatch(tx, scope) ?? {
            version: 4,
            scope: expected.scope,
            resetGeneration: 'initial',
            records: [],
          };
          if (current.resetGeneration !== expected.resetGeneration)
            throw new Error('notification-reset-stale-operation');
          if (!isDeepStrictEqual(normalizeDispatchPickup(current), expected))
            throw new Error(stateSnapshotConflictCode);
          const row = { scope, ...dispatchStateRow(value) };
          tx.insert(dispatchState)
            .values(row)
            .onConflictDoUpdate({ target: dispatchState.scope, set: row })
            .run();
          saveOrderedRows(
            tx,
            dispatchRecords,
            scope,
            records.map((record, position) => ({
              scope,
              id: record.id,
              position,
              ...dispatchRecordRow(record),
            })),
          );
        },
        { behavior: 'immediate' },
      ),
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
  constructor(
    private readonly location: SqliteInstallation,
    prepare: (pending: string[], client: DatabaseSync) => Promise<void>,
    transfer: (client: DatabaseSync) => Promise<void>,
  ) {
    super(
      location.installationRoot,
      'agent-system.sqlite',
      'agent-system-storage',
      join(location.schemaRoot, 'installation-migrations'),
      prepare,
      transfer,
    );
  }

  private readonly records = sqliteRecords<InstallationRows>(
    installationTables,
    this.use.bind(this),
  );
  readonly read = this.records.read;
  readonly write = this.records.write;

  async readCodexLauncher() {
    try {
      return await this.use(true, (db) => {
        // Older installations may have no launcher record or table.
        const exists = db.$client
          .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'codex_launchers'")
          .get();
        if (!exists) return;
        return db
          .select({ path: codexLaunchers.path, sha256: codexLaunchers.sha256 })
          .from(codexLaunchers)
          .where(eq(codexLaunchers.id, 'launcher'))
          .get();
      });
    } catch (error) {
      if (nodeErrorCode(error) !== 'ENOENT') throw error;
    }
  }

  async saveCodexLauncher(record: Omit<InstallationRows['codexLaunchers'], 'id'>) {
    assertPrivateStateLocksHeld();
    const ddl = await readFile(
      join(
        this.location.schemaRoot,
        'installation-migrations',
        codexLauncherMigration,
        'migration.sql',
      ),
      'utf8',
    );
    const { db } = await this.createConnection();
    try {
      db.transaction((tx) => {
        // Binding can precede Install. Prepare only this table, without advancing migration history.
        db.$client.exec(ddl);
        tx.insert(codexLaunchers)
          .values({ id: 'launcher', ...record })
          .onConflictDoUpdate({ target: codexLaunchers.id, set: record })
          .run();
      });
    } finally {
      db.$client.close();
    }
  }

  async scheduleCutoverPending() {
    const state = await this.use(true, (db) => {
      if (!hasMigrationHistory(db.$client)) return 'missing';
      return db.$client
        .prepare('SELECT 1 FROM __drizzle_migrations WHERE name=?')
        .get(retireSchedulesMigration)
        ? 'complete'
        : 'pending';
    }).catch((error: unknown) => {
      if (nodeErrorCode(error) !== 'ENOENT') throw error;
      return 'missing';
    });
    if (state === 'missing') await requireNoCodexScheduleOwners(this.location);
    return state === 'pending';
  }

  override async inspect(migrationOnly = false): Promise<AgentSystemLifecycleFinding> {
    const finding = await super.inspect(migrationOnly);
    if (!migrationOnly && this.location.migrateCodexSchedules && finding.status === 'drift') {
      try {
        await this.scheduleCutoverPending();
      } catch (error) {
        if (
          !(error instanceof CodexAutomationError) ||
          error.code !== 'automation-storage-source-missing'
        )
          throw error;
        return {
          component: finding.component,
          status: 'blocked',
          code: error.code,
          message: error.message,
          remediation: restoreScheduleSource,
        };
      }
    }
    return finding;
  }

  override async install() {
    // Check before creating the file so a missing source stays recoverable in place.
    if (this.location.migrateCodexSchedules) await this.scheduleCutoverPending();
    return super.install();
  }

  async checkCodexScheduleCutover() {
    if (await this.scheduleCutoverPending())
      throw new CodexAutomationError(
        'automation-storage-migration-pending',
        'Codex schedule ownership migration pending; run Agent System install',
      );
  }

  async attachForReply(client: DatabaseSync) {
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
  return new SqliteInstallationStore(
    installation,
    async (pending, client) => {
      // Recheck on the locked connection in case the file changed after preflight.
      if (installation.migrateCodexSchedules && !hasMigrationHistory(client))
        await requireNoCodexScheduleOwners(installation);
      if (pending.includes('20261125030731_reserve-reply-publications')) {
        client.exec(
          'CREATE TEMP TABLE prior_reply_publications (publisher TEXT, target TEXT, PRIMARY KEY (publisher, target))',
        );
        for await (const { agent } of sqliteAgentDatabases(installation))
          await agent.stageReplyMigration(client);
      }
      if (pending.some((name) => name.endsWith('_codex_schedule_ownership'))) {
        client.exec(
          'CREATE TEMP TABLE prior_automation_state(scope TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TEMP TABLE prior_automation_registrations(scope TEXT, id TEXT, value TEXT NOT NULL, PRIMARY KEY(scope,id))',
        );
        if (installation.migrateCodexSchedules)
          for await (const { agent, agentId } of sqliteAgentDatabases(installation))
            await agent.stageCodexSchedules(client, agentId);
      }
    },
    async (client) => {
      // The installation connection holds its exclusive lock through the final Drizzle commit.
      // Checkpoint copies can be repeated: the source stays intact if any owner fails.
      client.exec('CREATE TEMP TABLE verified_schedule_scopes (scope TEXT PRIMARY KEY)');
      const verified = client.prepare('INSERT INTO verified_schedule_scopes VALUES (?)');
      const source = drizzle({ client });
      const orphan = client
        .prepare(
          'SELECT scope FROM automation_registrations WHERE scope NOT IN (SELECT scope FROM automation_state) LIMIT 1',
        )
        .get();
      if (orphan) throw new Error('missing installation schedule owner for ' + orphan.scope);
      const owners = source.select().from(automationState).all();
      const scopes = new Map<string, string>();
      for (const row of owners) {
        const { scope, agentId } = row;
        if (
          !installation.migrateCodexSchedules ||
          !agentId ||
          !/^[a-z0-9][a-z0-9-]*$/.test(agentId) ||
          !validCodexScheduleOwner(scheduleHeader(row), scope, agentId)
        )
          throw new Error('unexpected installation schedule owner for ' + scope);
        scopes.set(scope, agentId);
      }
      const shared = bindSqliteInstallation(installation);
      const agents = new Map<string, SqliteAgentStore>();
      for await (const { agentId, agent } of sqliteAgentDatabases(installation, shared))
        agents.set(agentId, agent);
      for (const agentId of scopes.values())
        if (!agents.has(agentId))
          agents.set(agentId, new SqliteAgentStore(installation, agentId, shared));
      for (const [agentId, agent] of agents) {
        await agent.install();
        if (installation.migrateCodexSchedules) {
          for (const owner of await agent.listScheduleOwners()) {
            if (owner.agentId !== null && scopes.get(owner.scope) !== agentId)
              throw new Error(
                'agent schedule has no matching installation owner for ' + owner.scope,
              );
          }
          for (const [scope, id] of scopes)
            if (id === agentId) {
              await agent.importSchedule(source, scope, id);
              verified.run(scope);
            }
        }
      }
    },
  );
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
