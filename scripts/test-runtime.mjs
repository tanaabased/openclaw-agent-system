import { lstatSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

// OPENCLAW captures checkout scratch with the linked plugin. select private
// scratch before tsx reads TMPDIR so child tests inherit it too.
if (process.getuid && resolve(tmpdir()) === resolve(import.meta.dirname, '../.openclaw/tmp')) {
  const uid = process.getuid();
  const scratch = `/tmp/agent-system-tests-${uid}`;
  try {
    mkdirSync(scratch, { recursive: true, mode: 0o700 });
    const entry = lstatSync(scratch);
    if (!entry.isDirectory() || entry.uid !== uid || (entry.mode & 0o077) !== 0) {
      throw new Error('unsafe test directory');
    }
    Object.assign(process.env, { TMPDIR: scratch, TEMP: scratch, TMP: scratch });
  } catch {
    // keep workspace isolation when the host cannot provide private scratch.
    process.env.TSX_DISABLE_CACHE = '1';
  }
}

await import('tsx');
