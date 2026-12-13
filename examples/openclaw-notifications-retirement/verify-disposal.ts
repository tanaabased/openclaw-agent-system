import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

async function main() {
  const [root, beforePath] = process.argv.slice(2) as [string, string];
  const before = JSON.parse(await readFile(beforePath, 'utf8'));
  assert.match(before.id, /^[a-f0-9]{64}$/u);
  const storage = join(process.env.OPENCLAW_STATE_DIR!, 'agent-system-storage');
  let checkpoint: number | undefined;
  for (const name of await readdir(storage)) {
    if (!name.endsWith('.sqlite')) continue;
    const db = new DatabaseSync(join(storage, name), { readOnly: true });
    try {
      // Show whether cleanup was rechecked and how far it got without dumping task data.
      const retained = db
        .prepare(
          `SELECT lifecycle_checked_at AS lastCheck, retirement_eligible_at AS eligibleAt,
                  json_extract(data, '$.retirement.code') AS code,
                  json_extract(data, '$.nativeInactive') AS nativeInactive,
                  json_extract(data, '$.retirement.archivedAt') AS archivedAt,
                  EXISTS (SELECT 1 FROM json_each(data, '$.retirement.childArchiveRequests') AS child
                           WHERE json_type(child.value, '$.at') = 'integer'
                             AND json_extract(child.value, '$.code') IS NULL) AS helperRequested,
                  json_extract(data, '$.retirement.worktreeRemovalAttemptedAt') AS removalAttemptedAt,
                  json_extract(data, '$.retirement.worktreeRemovalCode') AS removalCode,
                  json_extract(data, '$.retirement.worktreeRemovedAt') AS worktreeRemovedAt
             FROM dispatch_records WHERE id = ?`,
        )
        .get(before.id);
      if (
        process.argv[4] === '--checkpoint' &&
        retained &&
        retained.code === null &&
        retained.nativeInactive === 1 &&
        // A pass can stop between helper and parent archival. A request permits only
        // the existing follow-up observation, never a successful disposal verdict.
        (typeof retained.archivedAt === 'number' ||
          (retained.helperRequested === 1 &&
            retained.archivedAt === null &&
            retained.removalAttemptedAt === null &&
            retained.worktreeRemovedAt === null)) &&
        retained.removalCode === null &&
        (typeof retained.worktreeRemovedAt === 'number' ||
          (retained.worktreeRemovedAt === null && retained.removalAttemptedAt === null)) &&
        typeof retained.lastCheck === 'number'
      ) {
        assert.equal(checkpoint, undefined, 'duplicate retirement record');
        checkpoint = retained.lastCheck;
        continue;
      }
      assert.equal(retained, undefined, 'Disposal incomplete: ' + JSON.stringify(retained));
    } finally {
      db.close();
    }
  }
  if (process.argv[4] === '--checkpoint') {
    // Match the lifecycle owner's one-minute observation interval.
    process.stdout.write(
      checkpoint === undefined
        ? 'done'
        : String(Math.max(0, Math.ceil((checkpoint + 60_000 - Date.now()) / 1000))),
    );
    return;
  }
  for (const name of await readdir(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  })) {
    if (/^history-openclaw-[a-f0-9]{64}$/u.test(name)) {
      for (const file of await readdir(join(root, name))) {
        if (!/^\d+-[a-f0-9]{64}\.json$/u.test(file)) continue;
        const snapshot = JSON.parse(await readFile(join(root, name, file), 'utf8'));
        assert.notEqual(snapshot.value?.id, before.id);
      }
    }
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 1;
});
