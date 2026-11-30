import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { draftValue } from '../agent/storage/recovery-rows.ts';
import { DatabaseSync } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/node-sqlite';
import { eq } from 'drizzle-orm';
import {
  replyDrafts,
  intakeRecords,
  intakeState,
  dispatchRecords,
  dispatchState,
} from '../agent/storage/schema.ts';
import {
  intakeStateValue,
  intakeRecordValue,
  dispatchStateValue,
  dispatchRecordValue,
} from '../agent/storage/journal-rows.ts';

// Each hosted example owns the entire disposable OpenClaw state directory.
export function agentDatabases(stateRoot = process.env.OPENCLAW_STATE_DIR) {
  const root = join(stateRoot, 'agent-system-storage');
  return readdirSync(root)
    .filter((name) => name.endsWith('.sqlite'))
    .map((name) => join(root, name));
}

export function readExampleState(kind, stateRoot) {
  const result = [];
  for (const path of agentDatabases(stateRoot)) {
    const db = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
    try {
      if (kind === 'replies') {
        for (const row of drizzle({ client: db }).select().from(replyDrafts).all())
          result.push(draftValue(row));
        continue;
      }
      if (!['intake', 'dispatch', 'provider'].includes(kind))
        throw new Error('unknown journal: ' + kind);
      db.exec('BEGIN');
      const store = drizzle({ client: db });
      for (const [family, headers, records, headerValue, recordValue] of [
        ['intake', intakeState, intakeRecords, intakeStateValue, intakeRecordValue],
        ['dispatch', dispatchState, dispatchRecords, dispatchStateValue, dispatchRecordValue],
      ]) {
        if (family !== kind && kind !== 'provider') continue;
        for (const row of store.select().from(headers).all()) {
          if (kind === 'dispatch' && row.scope.startsWith('pickup:')) continue;
          const entries = store
            .select()
            .from(records)
            .where(eq(records.scope, row.scope))
            .orderBy(records.position)
            .all()
            .map(recordValue);
          if (kind === 'provider') result.push(headerValue(row), ...entries);
          else result.push({ ...headerValue(row), records: entries });
        }
      }
    } finally {
      db.close();
    }
  }
  return result;
}

if (import.meta.main) {
  for (const row of readExampleState(process.argv[2], process.argv[3]))
    process.stdout.write(JSON.stringify(row) + '\n');
}
