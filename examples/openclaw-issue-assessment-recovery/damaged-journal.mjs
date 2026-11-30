import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { and, eq, max } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-sqlite';
import { dispatchRecordRow, dispatchRecordValue } from '../../agent/storage/journal-rows.ts';
import { dispatchRecords } from '../../agent/storage/schema.ts';

import { agentDatabases } from '../../scripts/sqlite-example-state.mjs';

const [mode, ownerPath] = process.argv.slice(2);
const owner = JSON.parse(readFileSync(ownerPath, 'utf8'));
const damaged = JSON.parse(readFileSync(new URL('./damaged-tasks.json', import.meta.url), 'utf8'));
let owners = 0;
for (const path of agentDatabases()) {
  const db = new DatabaseSync(path, { timeout: 5000 });
  try {
    db.exec('BEGIN IMMEDIATE');
    const row = db.prepare('SELECT scope FROM dispatch_records WHERE id = ?').get(owner.id);
    if (!row) continue;
    owners++;
    const store = drizzle({ client: db });
    for (const record of damaged) {
      if (mode === 'seed') {
        const top = store
          .select({ position: max(dispatchRecords.position) })
          .from(dispatchRecords)
          .where(eq(dispatchRecords.scope, row.scope))
          .get();
        store
          .insert(dispatchRecords)
          .values({
            scope: row.scope,
            id: record.id,
            position: (top.position ?? -1) + 1,
            ...dispatchRecordRow(record),
          })
          .run();
      } else {
        assert.equal(mode, 'verify');
        const saved = store
          .select()
          .from(dispatchRecords)
          .where(and(eq(dispatchRecords.scope, row.scope), eq(dispatchRecords.id, record.id)))
          .get();
        assert.deepEqual(dispatchRecordValue(saved), record);
        db.prepare('DELETE FROM dispatch_records WHERE scope = ? AND id = ?').run(
          row.scope,
          record.id,
        );
      }
    }
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}
assert.equal(owners, 1);
