import { constants } from 'node:fs';
import {
  access,
  chmod,
  copyFile,
  link,
  lstat,
  mkdtemp,
  readFile,
  rm,
  stat,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';

async function suitable(directory: string) {
  if (!isAbsolute(directory)) return false;
  try {
    const entry = await stat(directory);
    if (!entry.isDirectory() || entry.uid !== process.getuid!() || (entry.mode & 0o022) !== 0)
      return false;
    await access(directory, constants.W_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function installCodexLauncher(source: string, destination?: string) {
  let directory = destination && resolve(destination);
  if (directory && !(await suitable(directory)))
    throw new Error(
      'choose an existing writable directory you own, without group or other write access.',
    );
  if (!directory) {
    const paths = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute);
    for (const candidate of [join(homedir(), '.local/bin'), join(homedir(), 'bin'), ...paths]) {
      if (
        paths.includes(candidate) &&
        !candidate.split('/').includes('node_modules') &&
        (await suitable(candidate))
      ) {
        directory = candidate;
        break;
      }
    }
  }
  if (!directory)
    throw new Error(
      'create a directory you own, add it to PATH, then rerun install --launcher --destination <directory>.',
    );
  const target = join(directory, 'agent-system');
  const temp = await mkdtemp(join(directory, '.agent-system-'));
  try {
    const prepared = join(temp, 'launcher');
    await copyFile(source, prepared);
    await chmod(prepared, 0o755);
    try {
      await link(prepared, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const entry = await lstat(target);
      if (
        !entry.isFile() ||
        !(entry.mode & 0o100) ||
        entry.size !== (await stat(prepared)).size ||
        !(await readFile(target)).equals(await readFile(prepared))
      )
        throw new Error(
          `destination already exists: ${target}. choose another directory with --destination.`,
          { cause: error },
        );
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
  return target;
}
