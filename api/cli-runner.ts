import { constants } from 'node:os';
import { access, lstat, realpath } from 'node:fs/promises';
import { delimiter, isAbsolute, join, resolve } from 'node:path';

import type { SetupProcessRunner } from '../agent/lifecycle/setup-runner.ts';

import {
  assertPrivateStateLocksHeld,
  privateStateLockSignal,
} from '../core/private-state-lock-context.ts';
import { commandTerminationGraceMs } from './cli-budget.ts';
import isPathContained from '../utils/is-path-contained.ts';
import type { AgentSystemCliRunner } from './types.ts';

async function executableCandidate(path: string): Promise<string | undefined> {
  try {
    const stats = await lstat(path);
    if (!stats.isFile() && !stats.isSymbolicLink()) return undefined;
    await access(path, 1);
    const target = await realpath(path);
    if (!(await lstat(target)).isFile()) return undefined;
    return target;
  } catch {
    return undefined;
  }
}

/** Resolve one executable without accepting higher-priority command overrides or shell lookup. */
export async function resolveToolExecutable(
  executable: string,
  pathValue: string,
  excludedDirectories: readonly string[] = [],
): Promise<string> {
  const resolvedExcludedDirectories = await Promise.all(
    excludedDirectories.map(async (directory) => {
      try {
        return await realpath(directory);
      } catch {
        return resolve(directory);
      }
    }),
  );
  const candidates = isAbsolute(executable)
    ? [executable]
    : pathValue
        .split(delimiter)
        .filter(Boolean)
        .map((directory) => join(directory, executable));

  for (const candidate of candidates) {
    const resolvedCandidate = await executableCandidate(candidate);
    if (!resolvedCandidate) continue;
    if (
      excludedDirectories.some((directory) =>
        isPathContained(resolve(directory), resolve(candidate)),
      ) ||
      resolvedExcludedDirectories.some((directory) => isPathContained(directory, resolvedCandidate))
    ) {
      continue;
    }
    return resolvedCandidate;
  }

  throw new Error('tool executable is unavailable');
}

/** Run a selected executable through the host's bounded command lifecycle. */
export default function createToolCliRunner(
  runCommandWithTimeout: SetupProcessRunner,
): AgentSystemCliRunner {
  return async (request) => {
    const executable = await resolveToolExecutable(
      request.executable,
      request.environment.PATH ?? '',
      request.excludedExecutableDirectories,
    );
    const signal = privateStateLockSignal(request.signal);
    const result = await runCommandWithTimeout([executable, ...request.argv], {
      baseEnv: {},
      cwd: request.cwd,
      env: request.environment,
      input: request.stdin ?? '',
      ...(request.inheritStdio
        ? { inheritStdio: request.stdin === undefined ? 'all' : 'output' }
        : {}),
      ...(request.writeOutput === undefined ? {} : { writeOutput: request.writeOutput }),
      ...(request.stdinStream === undefined ? {} : { stdinStream: request.stdinStream }),
      killGraceMs: commandTerminationGraceMs,
      killProcessTree: true,
      ...(request.maxOutputBytes === undefined ? {} : { maxOutputBytes: request.maxOutputBytes }),
      ...(signal === undefined ? {} : { signal }),
      timeoutMs: request.timeoutMs,
    });
    assertPrivateStateLocksHeld();
    const timedOut = result.termination === 'timeout' || result.termination === 'no-output-timeout';
    return {
      exitCode: timedOut
        ? null
        : (result.code ??
          (request.inheritStdio && result.signal ? 128 + constants.signals[result.signal] : null)),
      resolvedExecutable: executable,
      termination: result.termination,
      signal: result.signal,
      killed: result.killed,
      ...(result.stdoutTruncatedBytes === undefined
        ? {}
        : { stdoutTruncatedBytes: result.stdoutTruncatedBytes }),
      ...(result.stderrTruncatedBytes === undefined
        ? {}
        : { stderrTruncatedBytes: result.stderrTruncatedBytes }),
      stderr: result.stderr,
      stdout: result.stdout,
      timedOut,
      truncated: (result.stdoutTruncatedBytes ?? 0) > 0 || (result.stderrTruncatedBytes ?? 0) > 0,
    };
  };
}
