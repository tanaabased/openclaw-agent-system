import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { bindSqliteStorage } from '../agent/storage/agent-database.ts';
import { codexStoragePaths } from '../agent/storage/codex-storage.ts';

describe('sqlite initialization across processes', () => {
  it('should share fresh databases when four installers start together', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agent-storage-installers-'));
    const fixture = new URL('./sqlite-agent-fixture.ts', import.meta.url);
    const run = promisify(execFile);
    try {
      const installers = Array.from({ length: 4 }, () =>
        run(process.execPath, [
          '--import',
          'tsx',
          '--input-type=module',
          '-e',
          `import install from ${JSON.stringify(fixture.href)}; await install(process.argv[1], 'shared');`,
          root,
        ]),
      );
      for (const result of await Promise.allSettled(installers))
        if (result.status === 'rejected') throw result.reason;
      const { agent, installation } = bindSqliteStorage(codexStoragePaths(root), 'shared');
      for (const database of [agent, installation]) {
        assert.equal((await database.inspect()).status, 'healthy');
        assert.equal((await database.install()).status, 'unchanged');
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
