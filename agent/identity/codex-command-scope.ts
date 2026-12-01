import { lstat, realpath } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';

import AgentSystemToolError from '../../api/error.ts';
import { discoverManifestFromDirectory } from '../../manifest/discover.ts';
import isPathContained from '../../utils/is-path-contained.ts';
import resolveGitWorktreeLayout from '../../tools/git/worktree-layout.ts';
import isManagedWorktreeWorkspace, {
  registeredWorktreeRepository,
} from '../../tools/git/worktree-workspace.ts';
import type { codexBindingSnapshot } from '../lifecycle/codex-setup.ts';
import { intakeLocation } from '../../channels/github/intake/record-store.ts';
import { bindStorage } from '../storage/backend.ts';
import codexStorageLocation, { canonicalCodexHome } from '../storage/codex-storage.ts';
import { sqliteDispatchPersistence } from '../storage/dispatch-backend.ts';
import { requireCurrentStorage } from '../storage/storage-lifecycle.ts';
import CodexDispatchStore from '../tasks/dispatch/codex-dispatch-state.ts';

function uncertain(): never {
  throw new AgentSystemToolError(
    'agent_not_resolved',
    'cannot verify this directory belongs to the bound Codex profile.',
  );
}

/** Classify a pinned profile's real cwd before loading any tool environment. */
export async function codexCommandScope(
  pluginData: string,
  selected: Awaited<ReturnType<typeof codexBindingSnapshot>>,
  directory: string,
) {
  const cwd = await realpath(directory);
  const workspace = selected.workspaceDir;
  const configuration = selected.manifest.manifest.git?.worktrees;
  const discovered = await discoverManifestFromDirectory(cwd);
  if (configuration) {
    const { worktreeRoot } = resolveGitWorktreeLayout(workspace, configuration);
    if (isPathContained(worktreeRoot, cwd)) {
      const [repository, task] = relative(worktreeRoot, cwd).split(sep);
      if (!repository || !task) return uncertain();
      const root = join(worktreeRoot, repository, task);
      if (await isManagedWorktreeWorkspace(workspace, configuration, root)) return { cwd, root };
      return uncertain();
    }
  }
  if (isPathContained(workspace, cwd)) {
    if (discovered.workspaceDir !== workspace || discovered.selected?.status !== 'readable')
      return uncertain();
    return { cwd, root: workspace };
  }
  // A linked checkout is managed only with a live profile-owned record and reciprocal Git registration.
  const profile = await canonicalCodexHome();
  const { agent } = await bindStorage(
    selected.agentId,
    codexStorageLocation(pluginData, selected.manifest.manifest),
    selected.manifest.manifest.storage?.backend,
  );
  await requireCurrentStorage(agent);
  const { scope } = intakeLocation({
    runtime: 'codex',
    root: pluginData,
    namespace: profile,
    workspaceDir: workspace,
    agentId: selected.agentId,
  });
  const state = await new CodexDispatchStore(scope, sqliteDispatchPersistence(agent, scope)).read();
  const owners = state.records.filter(
    (record) => record.worktree && isPathContained(record.worktree, cwd),
  );
  if (state.isolatedRecords?.length) return uncertain();
  const [owner] = owners;
  if (owner) {
    if (
      owners.length !== 1 ||
      !owner.worktree ||
      !owner.threadId ||
      owner.dispatchedAt === undefined ||
      !owner.effective ||
      !owner.project ||
      owner.retirement ||
      owner.reset ||
      owner.supersededBy ||
      owner.nativeInactive ||
      owner.cleanupPending
    )
      return uncertain();
    if ((await registeredWorktreeRepository(owner.worktree)) !== owner.project.commonDir)
      return uncertain();
    return { cwd, root: owner.worktree };
  }
  if (discovered.selected || isPathContained(profile, cwd)) return uncertain();
  let root = cwd;
  for (;;) {
    const marker = await lstat(join(root, '.git')).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (marker && !marker.isDirectory()) return uncertain();
    if (marker || root === dirname(root)) break;
    root = dirname(root);
  }
  return { cwd, root: undefined };
}
