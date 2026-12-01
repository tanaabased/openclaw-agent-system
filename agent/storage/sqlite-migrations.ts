import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';

import type { MigrationMeta } from 'drizzle-orm/migrator';
import { drizzle } from 'drizzle-orm/node-sqlite';
import { migrateSync } from 'drizzle-orm/sqlite-core';

import { AgentSystemLifecycleError } from '../../core/lifecycle-registry.ts';

type StorageComponent = 'agent-storage' | 'agent-system-storage';
interface MigrationPlan {
  kind: 'fresh' | 'current';
  pending: MigrationMeta[];
}

const journalName = '__drizzle_migrations';
const launcherName = 'codex_launchers';

function schemaObjects(client: DatabaseSync) {
  return client
    .prepare(
      `SELECT type, name, tbl_name, sql FROM sqlite_schema
       WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*'
       ORDER BY type, name`,
    )
    .all();
}

function readSqliteJournal(client: DatabaseSync) {
  const exists = client
    .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?")
    .get(journalName);
  return exists
    ? client.prepare('SELECT name, hash FROM __drizzle_migrations ORDER BY id').all()
    : [];
}

export function launcherTableStatement(baseline: MigrationMeta) {
  const sql = baseline.sql.find((statement) =>
    statement.trimStart().startsWith('CREATE TABLE IF NOT EXISTS `codex_launchers` ('),
  );
  if (!sql) throw new Error('the SQLite baseline is missing the Codex launcher definition');
  return sql;
}

function baselineSchema(baseline: MigrationMeta) {
  const client = new DatabaseSync(':memory:');
  try {
    migrateSync([baseline], drizzle({ client })._.session);
    return schemaObjects(client);
  } finally {
    client.close();
  }
}

export function sqliteMigrationPlan(
  client: DatabaseSync,
  migrations: MigrationMeta[],
  component: StorageComponent,
): MigrationPlan {
  const baseline = migrations[0];
  if (!baseline) throw new Error('no packaged SQLite migrations');
  const installation = component === 'agent-system-storage';
  const rows = readSqliteJournal(client);
  const fail = (condition: string, message: string): never => {
    throw new AgentSystemLifecycleError(component, `${component}-${condition}`, message);
  };

  if (!rows.length) {
    const actual = schemaObjects(client);
    if (actual.length) {
      // Binding may create just the launcher table before Install, and Drizzle
      // may leave an empty journal when creation fails before applying the SQL.
      const expected = baselineSchema(baseline).filter(
        ({ name }) => name === journalName || (installation && name === launcherName),
      );
      const present = expected.filter(({ name }) => actual.some((row) => row.name === name));
      if (!isDeepStrictEqual(actual, present))
        fail('schema-mismatch', 'unrecognized SQLite schema without migration history');
    }
    return { kind: 'fresh', pending: migrations };
  }

  const known = new Map(migrations.map(({ name, hash }) => [name, hash]));
  for (const [index, { name, hash }] of rows.entries()) {
    if (typeof name !== 'string' || !known.has(name))
      fail(
        'unknown-migration',
        `unknown applied migration ${name}. use a build that includes it. if restoring a pre-v1 backup, follow the SQLite v1 recovery guide at https://github.com/tanaabased/openclaw-agent-system/blob/main/UPGRADING.md#sqlite-v1`,
      );
    if (hash !== known.get(String(name)))
      fail('checksum-mismatch', 'migration checksum mismatch for ' + name);
    if (name !== migrations[index]?.name)
      fail('migration-order-mismatch', 'migration journal is out of order at ' + name);
  }
  return { kind: 'current', pending: migrations.slice(rows.length) };
}
