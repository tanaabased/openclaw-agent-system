import { access, readdir, realpath } from 'node:fs/promises';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveToolExecutable } from './cli-runner.ts';
import isPathContained from '../utils/is-path-contained.ts';

// Host authentication may use ordinary files; inherited agent tokens and overrides never survive.
const hostEnvironmentNames = [
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'COLORTERM',
  'NO_COLOR',
  'CLICOLOR',
  'CLICOLOR_FORCE',
  'TEMP',
  'TMP',
  'TMPDIR',
  'SSL_CERT_DIR',
  'SSL_CERT_FILE',
  'NODE_EXTRA_CA_CERTS',
] as const;

/** Prepare an opt-in host route without managed launchers, credentials, or identity. */
export async function hostCommandSearchPath(
  environment: Readonly<NodeJS.ProcessEnv>,
  excludedDirectories: readonly string[] = [],
) {
  const runtimeDirectory = dirname(fileURLToPath(import.meta.url));
  const packageParent =
    basename(runtimeDirectory) === 'codex' && basename(dirname(runtimeDirectory)) === 'dist'
      ? '../..'
      : '..';
  const excluded = await Promise.all(
    [
      join(runtimeDirectory, packageParent, 'bin'),
      ...(environment.AGENT_SYSTEM_TOOL_LAUNCHER_DIR
        ? [environment.AGENT_SYSTEM_TOOL_LAUNCHER_DIR]
        : []),
      ...excludedDirectories,
    ].map(async (path) => {
      if (!isAbsolute(path)) throw new Error('Invalid managed executable directory.');
      return realpath(path).catch(() => path);
    }),
  );
  // Another installed profile's short names are launchers as well, including symlink aliases.
  const profileDirectory = (path: string) =>
    path.match(/^(.*\/plugins\/data\/agent-system-[^/]+\/declared-bin)(?:\/|$)/u)?.[1];
  const managed = (path: string) => {
    const profile = profileDirectory(path);
    if (profile && !excluded.includes(profile)) excluded.push(profile);
    return excluded.some((root) => isPathContained(root, path));
  };
  const directories: string[] = [];
  for (const path of (environment.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(path)) continue;
    const canonical = await realpath(path).catch(() => undefined);
    if (!canonical || managed(canonical)) continue;
    directories.push(canonical);
  }
  const childDirectories: string[] = [];
  for (const directory of new Set(directories)) {
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => undefined);
    if (!entries) continue;
    // OpenClaw may have installed a separate copy of the packaged launchers on the host PATH.
    if (
      ['agent-system-tool', 'agent-system-git', 'agent-system-gh', 'agent-system-gog'].every(
        (name) => entries.some((entry) => entry.name === name),
      )
    ) {
      excluded.push(directory);
      continue;
    }
    const targets = await Promise.all(
      entries
        .filter((entry) => entry.isSymbolicLink())
        .map((entry) => realpath(join(directory, entry.name)).catch(() => undefined)),
    );
    // Keep the already selected absolute executable, but prevent descendants re-entering a shim alias.
    const linkedBins = new Set(
      targets.flatMap((target) =>
        target && ['git', 'gh', 'gog'].includes(basename(target)) ? [dirname(target)] : [],
      ),
    );
    for (const bin of linkedBins) {
      if (
        await access(join(bin, 'agent-system-tool')).then(
          () => true,
          () => false,
        )
      )
        excluded.push(bin);
    }
    const managedTargets = targets.filter((target) => target && managed(target));
    if (!managedTargets.length) {
      childDirectories.push(directory);
    }
  }
  return {
    searchPath: directories.join(delimiter),
    childPath: childDirectories.join(delimiter),
    excluded,
  };
}

/** Workflow clients keep native account authorization while skipping managed command launchers. */
export async function hostCommandExecutable(
  executable: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  excludedDirectories: readonly string[] = [],
) {
  const paths = await hostCommandSearchPath(environment, excludedDirectories);
  return {
    executable: await resolveToolExecutable(executable, paths.searchPath, paths.excluded),
    childPath: paths.childPath,
  };
}

export async function prepareHostCommand(
  executable: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  excludedDirectories: readonly string[] = [],
): Promise<{ executable: string; environment: Record<string, string> }> {
  const command = await hostCommandExecutable(executable, environment, excludedDirectories);
  const childEnvironment: Record<string, string> = { PATH: command.childPath };
  for (const name of hostEnvironmentNames) {
    const value = environment[name];
    if (value !== undefined) childEnvironment[name] = value;
  }
  return {
    executable: command.executable,
    environment: childEnvironment,
  };
}

/** Replace the launcher, retaining its descriptors, pid, exit status, and signal semantics. */
export default async function runHostCommand(
  executable: string,
  argv: string[],
  environment: Readonly<NodeJS.ProcessEnv>,
  excludedDirectories: readonly string[],
  assertCurrent?: () => Promise<void>,
): Promise<void> {
  const command = await prepareHostCommand(executable, environment, excludedDirectories);
  if (!process.execve)
    throw new Error('Host command handoff requires a supported Node.js runtime.');
  await assertCurrent?.();
  process.execve(command.executable, [command.executable, ...argv], command.environment);
}
