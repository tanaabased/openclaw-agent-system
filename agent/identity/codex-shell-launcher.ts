import { constants } from 'node:fs';
import { access, chmod, copyFile, link, open, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { AgentSystemLifecycleFinding } from '../../core/lifecycle-registry.ts';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';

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

const source = fileURLToPath(new URL('./agent-system.cjs', import.meta.url));
export const codexLauncherBanner = '#!/usr/bin/env node\n// Agent System profile launcher v1';
const header = Buffer.from(codexLauncherBanner + '\n');
const repair = 'rerun Agent System Codex Binding for the same workspace.';

function defaultLauncherDirectories(home: string) {
  return [join(home, '.local', 'bin'), join(home, 'bin')];
}

async function commandOnPath(searchPath = process.env.PATH ?? '') {
  for (const directory of searchPath.split(delimiter)) {
    const path = resolve(directory, 'agent-system');
    try {
      await access(path, constants.X_OK);
      if (!(await stat(path)).isFile()) continue;
      // npm exec prepends a temporary package bin directory during bootstrap.
      if (directory.split('/').includes('node_modules') && (await matchesLauncher(path))) continue;
      return path;
    } catch {
      // continue the same executable search as the shell
    }
  }
}

async function matchesLauncher(path: string) {
  const handle = await open(path, 'r');
  try {
    const bytes = Buffer.alloc(header.length);
    return (
      (await handle.read(bytes, 0, bytes.length, 0)).bytesRead === bytes.length &&
      bytes.equals(header)
    );
  } finally {
    await handle.close();
  }
}

export async function inspectCodexLauncher({
  path: searchPath = process.env.PATH ?? '',
  home = homedir(),
}: { path?: string; home?: string } = {}): Promise<
  AgentSystemLifecycleFinding & { path?: string }
> {
  const component = 'shell-launcher';
  try {
    const path = await commandOnPath(searchPath);
    if (!path) {
      for (const directory of defaultLauncherDirectories(home)) {
        const installed = join(directory, 'agent-system');
        try {
          if (!(await stat(installed)).isFile()) continue;
          await access(installed, constants.X_OK);
          if (!(await matchesLauncher(installed))) continue;
        } catch {
          // A candidate that cannot be verified is not an installed launcher.
          continue;
        }
        return {
          component,
          status: 'drift',
          code: 'launcher-off-path',
          message: `agent-system is installed at ${installed} but is not on this process's PATH.`,
          remediation: `add ${directory} to PATH in the environment that starts Codex, then restart Codex.`,
        };
      }
      return {
        component,
        status: 'drift',
        code: 'launcher-missing',
        message: 'agent-system is missing from PATH.',
        remediation: 'add a user-owned bin directory to PATH, then ' + repair,
      };
    }
    if (await matchesLauncher(path))
      return { component, status: 'healthy', code: 'launcher-ready', message: path, path };
    return {
      component,
      status: 'drift',
      code: 'launcher-shadowed',
      message: `PATH selects a different executable at ${path}.`,
      remediation: `put a user-owned bin directory first on PATH and ${repair}`,
    };
  } catch {
    return {
      component,
      status: 'drift',
      code: 'launcher-unverified',
      message: 'could not verify the shell launcher.',
      remediation: repair,
    };
  }
}

async function installCodexLauncher(destination?: string) {
  const current = await commandOnPath();
  if (!destination && current && (await matchesLauncher(current))) return current;
  let directory = destination && resolve(destination);
  if (directory && !(await suitable(directory)))
    throw new Error(
      'choose an existing writable directory you own, without group or other write access.',
    );
  if (!directory) {
    const entries = (process.env.PATH ?? '').split(delimiter);
    const boundary = current
      ? entries.findIndex((entry) => resolve(entry, 'agent-system') === current)
      : -1;
    const paths = (boundary >= 0 ? entries.slice(0, boundary) : entries).filter(isAbsolute);
    for (const candidate of [...defaultLauncherDirectories(homedir()), ...paths]) {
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
  if (!directory && current)
    throw new Error(
      `PATH selects a different executable at ${current}. put a user-owned bin directory first on PATH and ${repair}`,
    );
  if (!directory)
    throw new Error(
      'create a directory you own, add it to PATH, then rerun Binding with --destination <directory>.',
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
      // Verify the same regular file we repair, including retries after chmod -x.
      const existing = await open(
        target,
        constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
      );
      try {
        const info = await existing.stat();
        if (
          !info.isFile() ||
          info.uid !== process.getuid!() ||
          info.size !== (await stat(prepared)).size ||
          !(await existing.readFile()).equals(await readFile(prepared))
        ) {
          throw new Error(
            `destination already exists: ${target}. choose another directory with --destination.`,
            { cause: error },
          );
        }
        if (!(info.mode & 0o100)) await existing.chmod(info.mode | 0o100);
      } finally {
        await existing.close();
      }
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
  return target;
}

/** launcher problems are recoverable after the workspace pointer has been saved. */
export async function bindCodexLauncher(destination?: string) {
  try {
    const path = await installCodexLauncher(destination);
    const finding = await inspectCodexLauncher();
    return {
      ...finding,
      path,
      ...(finding.status === 'healthy'
        ? {}
        : { remediation: `put ${dirname(path)} first on PATH.` }),
    };
  } catch (error) {
    return {
      component: 'shell-launcher',
      status: 'drift' as const,
      code: 'launcher-install-failed',
      message: error instanceof Error ? error.message : 'could not install the shell launcher.',
      remediation: repair,
    };
  }
}
