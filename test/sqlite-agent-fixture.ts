import type { DatabaseSync } from 'node:sqlite';

import { bindSqliteStorage } from '../agent/storage/agent-database.ts';
import { codexStoragePaths } from '../agent/storage/codex-storage.ts';
import { sqlitePilotHistory } from '../agent/storage/sqlite-pilot-history.ts';

export function seedPilotJournal(
  database: DatabaseSync,
  role: keyof typeof sqlitePilotHistory,
  count = sqlitePilotHistory[role].length,
) {
  database.exec('DELETE FROM __drizzle_migrations');
  const insert = database.prepare('INSERT INTO __drizzle_migrations (name, hash) VALUES (?, ?)');
  for (const { name, hash } of sqlitePilotHistory[role].slice(0, count)) insert.run(name, hash);
}

export default async function sqliteAgentFixture(root: string, agentId: string) {
  const sqliteInstallation = codexStoragePaths(root);
  const { agent, installation } = bindSqliteStorage(sqliteInstallation, agentId);
  await agent.install();
  await installation.install();
  return { agent, installation, sqliteInstallation };
}
