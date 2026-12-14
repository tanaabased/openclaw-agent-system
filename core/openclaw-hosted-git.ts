import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';

export default async function preserveHostedGitPrecedence(
  version: string,
  resolveStateDir: () => string,
): Promise<void> {
  if (
    !['2026.11.12', '2026.12.8', '2026.12.9', '2026.12.10'].includes(version) ||
    process.platform === 'win32'
  )
    return;

  const path = join(resolveStateDir(), 'tmp', 'agent-git', 'git');
  const shim = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!shim) return;

  try {
    const stats = await shim.stat();
    // host path lookup must skip this wrapper, but sandbox setup reads its contents.
    if (stats.isFile() && (stats.mode & 0o111) !== 0) {
      await shim.chmod(stats.mode & ~0o111);
    }
  } finally {
    await shim.close();
  }
}
