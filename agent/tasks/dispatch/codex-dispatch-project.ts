import { homedir } from 'node:os';
import { realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { GitWorktreeLayout } from '../../../tools/git/worktree-layout.ts';

import cliOutputComplete from '../../../api/cli-output-complete.ts';
import gitCommandTimeout from '../../../tools/git/command-timeout.ts';
import { commandTerminationGraceMs } from '../../../api/cli-budget.ts';
import { nativeObject } from '../../../utils/native-object.ts';
import type { DispatchProject } from './codex-dispatch-state.ts';
import runCodexSetupProcess from '../../codex-process-runner.ts';
import {
  ensureRepositoryDirectory,
  RepositoryPreparationError,
} from '../../../tools/git/repository-service.ts';
import { gitRemoteIdentity } from '../../../tools/git/worktree-remote.ts';
import { hostCommandExecutable } from '../../../api/host-command.ts';
import isFilesystemAccessError from '../../../utils/is-filesystem-access-error.ts';
import gitDiagnostic from '../../../tools/git/diagnostic.ts';

export type DispatchGit = (cwd: string, argv: string[], signal?: AbortSignal) => Promise<string>;

export const dispatchGit: DispatchGit = async (cwd, argv, signal) => {
  const { executable, childPath } = await hostCommandExecutable('git', process.env);
  const result = await runCodexSetupProcess([executable, ...argv], {
    cwd,
    baseEnv: { ...process.env, PATH: childPath },
    env: { GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
    input: '',
    ...(signal ? { signal } : {}),
    timeoutMs: gitCommandTimeout(argv),
    killGraceMs: commandTerminationGraceMs,
    killProcessTree: true,
  });
  const complete = cliOutputComplete(result);
  if (result.code !== 0 || !complete) {
    if (
      complete &&
      result.code === 128 &&
      argv.length === 1 &&
      argv[0] === 'remote' &&
      /^fatal: not a git repository (?:\(or any of the parent directories\)|\(or any parent up to mount point )/u.test(
        result.stderr,
      )
    )
      throw new RepositoryPreparationError('dispatch-project-workspace-required', cwd);
    const authentication =
      complete &&
      /authentication failed|could not read (?:Username|Password)|terminal prompts disabled|Permission denied \(publickey\)/iu.test(
        result.stderr,
      );
    throw Object.assign(
      new Error(
        authentication
          ? 'dispatch-project-git-auth-unavailable'
          : 'dispatch-project-git-unavailable',
      ),
      {
        providerDiagnostic: gitDiagnostic(
          complete ? result.stderr : '',
          result.termination === 'timeout' || result.termination === 'no-output-timeout',
        ),
      },
    );
  }
  return result.stdout.trim();
};

export function githubOrigin(value: string): string | undefined {
  try {
    const identity = gitRemoteIdentity(value);
    return identity.startsWith('github.com/') && identity.split('/').length === 3
      ? identity.slice('github.com/'.length)
      : undefined;
  } catch {
    return undefined;
  }
}

export function assertDispatchProjectInventory(projects: unknown): asserts projects is unknown[] {
  if (!Array.isArray(projects) || projects.length > 1000)
    throw new Error('dispatch-project-inventory-invalid');
}

export function configuredDispatchProjectPath(
  layout: GitWorktreeLayout,
  repositoryId: string,
  name: string,
) {
  if (Object.hasOwn(layout.localRepositories, repositoryId))
    return layout.localRepositories[repositoryId];
  if (layout.workingDirectory) return join(layout.workingDirectory, name);
}

/** Match and verify a saved local checkout without preparing any refs. */
export async function findDispatchProject(
  input: {
    projects: unknown;
    repository: string;
    workspace: string;
    explicitPath?: string;
    skipIneligiblePaths?: boolean;
  },
  git: DispatchGit = dispatchGit,
) {
  assertDispatchProjectInventory(input.projects);
  const configured = input.explicitPath;
  const expectedPath =
    configured === undefined
      ? undefined
      : resolve(
          configured.startsWith('~/') ? homedir() : input.workspace,
          configured.startsWith('~/') ? configured.slice(2) : configured,
        );
  if (expectedPath && !input.skipIneligiblePaths) {
    const canonical = await realpath(expectedPath).catch((error: unknown) => {
      if (isFilesystemAccessError(error)) throw error;
      throw new Error('dispatch-configured-project-missing', { cause: error });
    });
    if (canonical !== expectedPath) throw new Error('dispatch-project-path-unsafe');
  }
  const isCheckoutRoot = async (path: string) =>
    (await git(path, ['rev-parse', '--is-bare-repository'])) === 'false' &&
    (await git(path, ['rev-parse', '--show-toplevel'])) === path;
  const matches: { id: string; path: string }[] = [];
  for (const project of input.projects) {
    if (
      !nativeObject(project) ||
      project.projectKind !== 'local' ||
      project.hostId !== 'local' ||
      project.isGitRepository !== true ||
      typeof project.path !== 'string' ||
      typeof project.projectId !== 'string'
    )
      continue;
    if (expectedPath && project.path !== expectedPath) continue;
    const path = await realpath(project.path).catch((error: unknown) => {
      if (isFilesystemAccessError(error)) throw error;
      return undefined;
    });
    if (!path) continue;
    if (path !== project.path) {
      if (input.skipIneligiblePaths) continue;
      throw new Error('dispatch-project-path-unsafe');
    }
    try {
      await ensureRepositoryDirectory(path, false);
    } catch (error) {
      if (
        input.skipIneligiblePaths &&
        error instanceof RepositoryPreparationError &&
        ['repository-path-unsafe', 'repository-path-missing'].includes(error.code)
      )
        continue;
      throw error;
    }
    let origin: string;
    try {
      if (!(await git(path, ['remote'])).split('\n').includes('origin')) continue;
      origin = await git(path, ['remote', 'get-url', 'origin']);
    } catch (error) {
      if (isFilesystemAccessError(error)) throw error;
      if (
        input.skipIneligiblePaths &&
        error instanceof RepositoryPreparationError &&
        error.code === 'dispatch-project-workspace-required'
      )
        continue;
      throw new Error('dispatch-project-inventory-unavailable', { cause: error });
    }
    if (githubOrigin(origin) !== input.repository.toLowerCase()) continue;
    if (input.skipIneligiblePaths && !(await isCheckoutRoot(path))) continue;
    matches.push({ id: project.projectId, path });
  }
  if (matches.length > 1) throw new Error('dispatch-project-ambiguous');
  const project = matches[0];
  if (project && !input.skipIneligiblePaths && !(await isCheckoutRoot(project.path)))
    throw new RepositoryPreparationError('dispatch-project-workspace-required', project.path);
  return project;
}

export async function resolveDispatchProject(
  input: Parameters<typeof findDispatchProject>[0] & {
    defaultBranch: string;
    startingHead?: { headRef: string; headSha: string; baseRef?: string };
    reviewHead?: { number: number; sha: string };
  },
  git: DispatchGit = dispatchGit,
): Promise<DispatchProject> {
  const project = await findDispatchProject(input, git);
  if (!project) throw new Error('dispatch-project-missing');
  if (input.reviewHead) {
    const { number, sha } = input.reviewHead;
    if (!Number.isSafeInteger(number) || number < 1 || !/^[a-f0-9]{40,64}$/u.test(sha))
      throw new Error('review-head-invalid');
    const ref = `refs/agent-system/reviews/${number}`;
    await git(project.path, ['fetch', '--no-tags', 'origin', `+refs/pull/${number}/head:${ref}`]);
    const commit = await git(project.path, ['rev-parse', '--verify', ref + '^{commit}']);
    if (commit !== sha) throw new Error('review-head-changed');
    const commonDir = await realpath(
      await git(project.path, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
    );
    return { ...project, commonDir, ref, commit };
  }
  const base = input.startingHead?.baseRef;
  if (base && base !== input.startingHead?.headRef) {
    await git(project.path, ['check-ref-format', `refs/heads/${base}`]);
    await git(project.path, [
      'fetch',
      '--no-tags',
      'origin',
      `refs/heads/${base}:refs/remotes/origin/${base}`,
    ]);
  }
  const branch = input.startingHead?.headRef ?? input.defaultBranch;
  if (!input.startingHead && !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/u.test(branch))
    throw new Error('dispatch-starting-ref-invalid');
  await git(project.path, ['check-ref-format', 'refs/heads/' + branch]);
  const ref = 'refs/remotes/origin/' + branch;
  await git(project.path, ['fetch', '--no-tags', 'origin', 'refs/heads/' + branch + ':' + ref]);
  const commit = await git(project.path, ['rev-parse', '--verify', ref + '^{commit}']);
  if (!/^[a-f0-9]{40,64}$/u.test(commit)) throw new Error('dispatch-starting-ref-invalid');
  if (input.startingHead && commit !== input.startingHead.headSha)
    throw new Error('launch-pull-request-head-changed');
  const commonDir = await realpath(
    await git(project.path, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
  );
  return { ...project, commonDir, ref, commit };
}

/** prove worktree ownership; assessments additionally require the unchanged starting checkout. */
export async function verifyDispatchWorktree(
  project: DispatchProject,
  cwd: string,
  repository: string,
  git: DispatchGit = dispatchGit,
  purpose: 'assessment' | 'handoff' = 'assessment',
) {
  const path = await realpath(cwd);
  if (path === project.path) throw new Error('dispatch-worktree-required');
  if (
    githubOrigin(await git(path, ['remote', 'get-url', 'origin'])) !== repository.toLowerCase() ||
    (await realpath(
      await git(path, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
    )) !== project.commonDir ||
    (purpose === 'assessment' && (await git(path, ['rev-parse', 'HEAD'])) !== project.commit)
  )
    throw new Error('dispatch-worktree-diverged');
  if (purpose === 'assessment' && (await git(path, ['status', '--porcelain=v1'])))
    throw new Error('dispatch-assessment-worktree-changed');
  return path;
}
