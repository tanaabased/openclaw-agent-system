import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { bindStorage, type RuntimeStorageOptions } from './backend.ts';
import type { StorageBackend } from '../../manifest/storage-schema.ts';
import { storageArchivePaths, type BackupStorage } from '../backup/backup-types.ts';

/** Export the independently selected agent and installation stores. */
export async function captureStorageBackup(
  { sqliteInstallation }: RuntimeStorageOptions,
  agentId: string,
  stage: string,
  created: (path: string) => Promise<void>,
  backend?: StorageBackend,
): Promise<BackupStorage> {
  const db = await bindStorage(agentId, sqliteInstallation, backend);
  const paths = storageArchivePaths(agentId);
  const roles = ['agent', 'installation'] as const;
  for (const role of roles) {
    const directory = dirname(join(stage, paths[role]));
    await mkdir(directory, { mode: 0o700 });
    await created(directory);
  }

  for (const role of roles) {
    const target = join(stage, paths[role]);
    await db[role].exportSnapshot(target);
    await created(target);
  }

  async function digest(role: keyof BackupStorage) {
    const hash = createHash('sha256');
    let size = 0;
    for await (const chunk of createReadStream(join(stage, paths[role]))) {
      hash.update(chunk);
      size += chunk.length;
    }
    return { size, sha256: hash.digest('hex') };
  }
  return { agent: await digest('agent'), installation: await digest('installation') };
}
