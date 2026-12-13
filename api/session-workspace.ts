import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';

import type { GitWorktreeConfiguration } from '../tools/git/config-schema.ts';
import resolveGitWorktreeLayout from '../tools/git/worktree-layout.ts';
import isManagedWorktreeWorkspace from '../tools/git/worktree-workspace.ts';

/** Validate a non-home native session directory after binding the active agent. */
export default async function isAgentSessionWorkspace(
  workspaceDir: string,
  configuration: GitWorktreeConfiguration | undefined,
  directory: string,
): Promise<boolean> {
  if (!configuration || !isAbsolute(directory)) return false;
  try {
    const cwd = resolve(directory);
    const { localRepositories } = resolveGitWorktreeLayout(workspaceDir, configuration);
    if (Object.values(localRepositories).includes(cwd)) {
      return (await realpath(cwd)) === cwd && (await stat(cwd)).isDirectory();
    }
    return await isManagedWorktreeWorkspace(workspaceDir, configuration, directory);
  } catch {
    return false;
  }
}
