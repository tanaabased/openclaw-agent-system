import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { constants } from 'node:fs';
import { access, chmod, copyFile, link, open, mkdtemp, rm, stat } from 'node:fs/promises';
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

export interface CodexLauncherRecord {
  path: string;
  sha256: string;
}

const runFile = promisify(execFile);
const launcherName = 'agent-system';

function pathDirectories(searchPath: string | undefined) {
  return searchPath === undefined ? [] : searchPath.split(delimiter);
}

async function commandOnPath(searchPath: string | undefined, bootstrap = false) {
  for (const directory of pathDirectories(searchPath)) {
    const path = resolve(directory, launcherName);
    try {
      await access(path, constants.X_OK);
      if (!(await stat(path)).isFile()) continue;
      // npm exec prepends its own package shim during bootstrap.
      if (
        bootstrap &&
        directory.split('/').includes('node_modules') &&
        (await launcherDigest(path))
      )
        continue;
      return path;
    } catch {
      // an unavailable entry cannot be invoked by name
    }
  }
}

async function launcherDigest(path: string): Promise<string | undefined> {
  try {
    const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size < header.length || info.size > 1024 * 1024) return;
      const bytes = Buffer.alloc(info.size + 1);
      const { bytesRead } = await handle.read(bytes);
      if (bytesRead === info.size && bytes.subarray(0, header.length).equals(header))
        return createHash('sha256').update(bytes.subarray(0, bytesRead)).digest('hex');
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function discoverLauncher(searchPath: string | undefined, home: string) {
  const digest = await launcherDigest(source);
  if (!digest) return;
  const directories = [
    ...pathDirectories(searchPath).filter(
      (directory) => !directory.split('/').includes('node_modules'),
    ),
    ...defaultLauncherDirectories(home),
  ];
  for (const directory of new Set(directories)) {
    const path = resolve(directory, launcherName);
    if ((await launcherDigest(path).catch(() => undefined)) === digest)
      return { path, sha256: digest };
  }
}

export async function inspectCodexLauncher({
  saved,
  environment = process.env,
  home = homedir(),
  signal,
}: {
  saved?: CodexLauncherRecord;
  environment?: Readonly<NodeJS.ProcessEnv>;
  home?: string;
  signal?: AbortSignal;
} = {}): Promise<AgentSystemLifecycleFinding & { path?: string }> {
  const component = 'shell-launcher';
  const drift = { component, status: 'drift' as const, remediation: repair };
  const launcher = saved ?? (await discoverLauncher(environment.PATH, home).catch(() => undefined));
  if (!launcher)
    return {
      ...drift,
      code: 'launcher-missing',
      message: 'no managed agent-system launcher found.',
    };

  const { path, sha256 } = launcher;
  if ((await launcherDigest(path).catch(() => undefined)) !== sha256)
    return {
      ...drift,
      code: 'launcher-unverified',
      message: `managed agent-system launcher is missing, changed, or unreadable at ${path}.`,
    };
  try {
    await runFile(path, ['--version'], {
      env: environment,
      signal,
      timeout: 5000,
      killSignal: 'SIGKILL',
      maxBuffer: 16 * 1024,
    });
  } catch {
    return {
      ...drift,
      code: 'launcher-unusable',
      path,
      message: `could not run agent-system --version at ${path}.`,
      remediation: `check Node and codex availability in this environment; if needed, ${repair}`,
    };
  }
  return { component, status: 'healthy', code: 'launcher-ready', message: path, path };
}

export async function codexLauncherLookup(
  launcher: Awaited<ReturnType<typeof inspectCodexLauncher>>,
  searchPath: string | undefined,
  terminal: boolean,
): Promise<AgentSystemLifecycleFinding[]> {
  if (!terminal) {
    const findings: AgentSystemLifecycleFinding[] = [
      {
        component: 'terminal-launcher',
        status: 'skipped',
        code: 'terminal-launcher-not-checked',
        message:
          'Terminal command lookup was not checked. Run command -v agent-system in your Terminal.',
      },
    ];
    if (
      launcher.status === 'healthy' &&
      launcher.path &&
      !pathDirectories(searchPath).some(
        (directory) => resolve(directory, launcherName) === launcher.path,
      )
    )
      findings.unshift({
        component: 'shell-launcher-path',
        status: 'skipped',
        code: 'launcher-off-path',
        message: `managed launcher runs at ${launcher.path} without being on the Codex process PATH.`,
      });
    return findings;
  }

  const component = 'terminal-launcher';
  const path = await commandOnPath(searchPath);
  if (!path)
    return [
      {
        component,
        status: 'warning',
        code: 'terminal-launcher-missing',
        message: 'the invoking environment PATH does not resolve agent-system by name.',
        remediation:
          'check command -v agent-system in your shell and add the launcher directory to PATH.',
      },
    ];
  const installed = launcher.path && (await stat(launcher.path).catch(() => undefined));
  const resolved = await stat(path).catch(() => undefined);
  if (installed && resolved && installed.dev === resolved.dev && installed.ino === resolved.ino)
    return [{ component, status: 'healthy', code: 'terminal-launcher-ready', message: path }];
  if (!launcher.path)
    return [
      {
        component,
        status: 'skipped',
        code: 'terminal-launcher-unverified',
        message: `the invoking environment PATH resolves ${path}, but managed launcher health was not verified.`,
      },
    ];
  return [
    {
      component,
      status: 'warning',
      code: 'launcher-shadowed',
      message: `the invoking environment PATH resolves a different executable at ${path}.`,
      remediation: `check command -v agent-system in your shell and put ${dirname(launcher.path)} first on PATH.`,
    },
  ];
}

async function installCodexLauncher(destination?: string, previous?: CodexLauncherRecord) {
  if (!destination && previous) {
    destination = dirname(previous.path);
  }
  const expectedDigest = await launcherDigest(source);
  if (!expectedDigest) throw new Error('could not verify the packaged launcher.');
  const current = await commandOnPath(process.env.PATH, true);
  if (
    !destination &&
    current &&
    (await launcherDigest(current).catch(() => undefined)) === expectedDigest
  )
    return { path: current, sha256: expectedDigest };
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
          info.size > 1024 * 1024 ||
          ![expectedDigest, previous?.path === target ? previous.sha256 : undefined].includes(
            createHash('sha256')
              .update(await existing.readFile())
              .digest('hex'),
          )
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
  await access(target, constants.X_OK);
  const sha256 = await launcherDigest(target);
  if (
    !sha256 ||
    (sha256 !== expectedDigest && !(target === previous?.path && sha256 === previous.sha256))
  )
    throw new Error(`could not verify the installed launcher at ${target}.`);
  return { path: target, sha256 };
}

/** launcher problems are recoverable without undoing workspace binding. */
export async function bindCodexLauncher(destination?: string, previous?: CodexLauncherRecord) {
  try {
    const record = await installCodexLauncher(destination, previous);
    return {
      finding: {
        component: 'shell-launcher',
        status: 'healthy' as const,
        code: 'launcher-ready',
        message: record.path,
        path: record.path,
      },
      record,
    };
  } catch (error) {
    return {
      finding: {
        component: 'shell-launcher',
        status: 'drift' as const,
        code: 'launcher-install-failed',
        message: error instanceof Error ? error.message : 'could not install the shell launcher.',
        remediation: repair,
      },
    };
  }
}
