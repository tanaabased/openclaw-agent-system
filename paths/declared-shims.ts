import { lstat, mkdir, readFile, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import writeAtomic from './write-atomic.ts';

export class DeclaredShimDirectoryError extends Error {
  constructor(directory: string) {
    super(`expected a directory at ${directory} for declared launchers.`);
  }
}

export default async function declaredShims(
  directory: string,
  launcher: string,
  ids: readonly string[],
  repair: boolean,
  codexHome?: string,
  contextual: readonly string[] = [],
) {
  let changed = false;
  const stat = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (!stat) {
    if (!ids.length || !repair) return ids.length > 0;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    changed = true;
  } else if (!stat.isDirectory()) throw new DeclaredShimDirectoryError(directory);
  const expected = new Set(ids);
  const command = quoteShimWord(launcher);
  const prefix = codexHome ? 'CODEX_HOME=' + quoteShimWord(codexHome) + ' ' : '';
  for (const id of expected) {
    const path = join(directory, id);
    const mode = contextual.includes(id) ? ' tool --contextual-shim ' : ' tool ';
    const invocation = codexHome ? command + mode + id + ' --' : command + ' ' + id;
    const content = '#!/bin/sh\n' + prefix + 'exec ' + invocation + ' "$@"\n';
    const metadata = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (
      metadata?.isFile() &&
      (metadata.mode & 0o777) === 0o700 &&
      (await readFile(path, 'utf8')) === content
    )
      continue;
    changed = true;
    if (repair) await writeAtomic(path, content, 0o700);
  }
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (expected.has(entry.name) || !/^[a-z][a-z0-9-]{0,63}$/.test(entry.name)) continue;
    changed = true;
    if (repair) await unlink(join(directory, entry.name));
  }
  return changed;
}

function quoteShimWord(word: string) {
  return "'" + word.replaceAll("'", "'\\''") + "'";
}

export function declaredShimDirectory(root: string, agentId: string) {
  return join(root, 'declared-launchers', agentId);
}
