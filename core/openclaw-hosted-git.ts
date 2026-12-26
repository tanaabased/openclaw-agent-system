import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';

export default async function preserveHostedGitPrecedence(
  resolveStateDir: () => string,
): Promise<void> {
  if (process.platform === 'win32') return;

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
    if (!stats.isFile() || stats.nlink !== 1 || (stats.mode & 0o111) === 0) return;
    // OpenClaw's sandbox installer replaces the shebang and git assignment, then reads the body.
    const header = Buffer.from('#!/bin/sh\ngit=');
    const prefix = Buffer.alloc(header.length);
    await shim.read(prefix, 0, prefix.length, 0);
    if (prefix.equals(header)) await shim.chmod(stats.mode & ~0o111);
  } finally {
    await shim.close();
  }
}
