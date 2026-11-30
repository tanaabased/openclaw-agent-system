import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';

import type { MigrationMeta } from 'drizzle-orm/migrator';
import { drizzle } from 'drizzle-orm/node-sqlite';
import { migrateSync } from 'drizzle-orm/sqlite-core';

import { AgentSystemLifecycleError } from '../../core/lifecycle-registry.ts';
import { sqlitePilotHistory, sqlitePilotTag } from './sqlite-pilot-history.ts';

type StorageComponent = 'agent-storage' | 'agent-system-storage';
interface MigrationPlan {
  kind: 'fresh' | 'pilot' | 'older-pilot' | 'current';
  pending: MigrationMeta[];
  recovery?: { tag: string; pending: string[] };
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
  const pilot = installation ? sqlitePilotHistory.installation : sqlitePilotHistory.agent;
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

  const isPilot = pilot.some(({ name }) => name === rows[0]?.name);
  const expected = isPilot ? pilot : migrations;
  const known = new Map(expected.map(({ name, hash }) => [name, hash]));
  for (const [index, { name, hash }] of rows.entries()) {
    if (typeof name !== 'string' || !known.has(name))
      fail('unknown-migration', `unknown applied migration ${name}. use a build that includes it`);
    if (hash !== known.get(String(name)))
      fail('checksum-mismatch', 'migration checksum mismatch for ' + name);
    if (name !== expected[index]?.name)
      fail('migration-order-mismatch', 'migration journal is out of order at ' + name);
  }
  if (!isPilot) return { kind: 'current', pending: migrations.slice(rows.length) };
  if (rows.length < pilot.length)
    return {
      kind: 'older-pilot',
      pending: [],
      recovery: { tag: sqlitePilotTag, pending: pilot.slice(rows.length).map(({ name }) => name) },
    };
  if (!isDeepStrictEqual(schemaObjects(client), baselineSchema(baseline)))
    fail('schema-mismatch', 'the SQLite schema differs from the final pilot baseline');
  return { kind: 'pilot', pending: migrations };
}

export function replacePilotJournal(client: DatabaseSync, baseline: MigrationMeta) {
  client.exec('DELETE FROM __drizzle_migrations');
  client
    .prepare(
      'INSERT INTO __drizzle_migrations (name, hash, created_at, applied_at) VALUES (?, ?, ?, ?)',
    )
    .run(baseline.name, baseline.hash, baseline.folderMillis, new Date().toISOString());
}
