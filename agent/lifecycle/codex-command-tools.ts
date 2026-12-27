import { homedir } from 'node:os';
import { join } from 'node:path';
import { codexPackageRoot } from '../codex-paths.ts';

import BoundToolRuntime from '../../api/bound-runtime.ts';
import createToolCliRunner from '../../api/cli-runner.ts';
import { excludedToolExecutableDirectories } from '../../api/executable-requirements.ts';
import { hostCommandSearchPath } from '../../api/host-command.ts';
import AgentSystemToolError from '../../api/error.ts';
import AgentSystemToolRegistry from '../../api/registry.ts';
import runCodexSetupProcess from '../codex-process-runner.ts';
import {
  codexBindingSnapshot,
  sameBindingSnapshot,
  resolveCodexSelectedEnvironment,
  type CodexSetupDependencies,
} from './codex-setup.ts';
import codexStorageLocation from '../storage/codex-storage.ts';
import type { AgentManifest } from '../../manifest/types.ts';
import type { ResolvableString } from '../../manifest/value-types.ts';
import { codexShimDirectory } from '../../paths/codex-declared-shims.ts';
import { createGitTool } from '../../tools/git/tool.ts';
import createGitExtensionResolver from '../../tools/git/extension.ts';
import { createGitSshResources } from '../../tools/git/ssh-resource-service.ts';
import GitHubConfigStore from '../../tools/github/config-store.ts';
import AgentSystemLifecycleRegistry from '../../core/lifecycle-registry.ts';
import GitHubAccountClient from '../../core/github-account-client.ts';
import GitHubAccountKeyService from '../../tools/github/account-key-service.ts';
import createGitHubLifecycleContribution from '../../tools/github/lifecycle.ts';
import { createGitHubTool } from '../../tools/github/tool.ts';
import createGoogleCapability from '../../tools/google/capability.ts';

type Command = 'git' | 'gh' | 'gog';
type Snapshot = Awaited<ReturnType<typeof codexBindingSnapshot>>;

export function builtinCommand(id: string): id is Command {
  return id === 'git' || id === 'gh' || id === 'gog';
}

function environmentNames(command: Command, manifest: AgentManifest, accountKeys: boolean) {
  const names = new Set<string>();
  const reference = (value?: ResolvableString) => {
    if (typeof value === 'object') names.add(value.fromEnvironment);
  };
  if (command === 'git' || accountKeys) {
    reference(manifest.git?.name ?? manifest.agent.name);
    reference(manifest.git?.email ?? manifest.agent.email);
  }
  if (command === 'git') {
    if (manifest.git?.signing) names.add(manifest.git.signing.key);
    for (const key of manifest.git?.ssh?.privateKeys ?? [])
      if ('fromEnvironment' in key) names.add(key.fromEnvironment);
  } else if (command === 'gh') {
    reference(manifest.github?.username);
    for (const name of manifest.github?.token
      ? [manifest.github.token]
      : ['GH_TOKEN', 'GITHUB_TOKEN'])
      names.add(name);
  } else if (manifest.google) {
    reference(manifest.google.account ?? manifest.agent.email);
    names.add(manifest.google.oauthClient);
    names.add(manifest.google.oauthToken);
    names.add(manifest.google.keyringPassword);
  }
  return names;
}

/** Supply Codex-owned resources to the same policy, account, signing and execution owners. */
export async function codexCommandTools(
  pluginData: string,
  selected: Snapshot,
  dependencies: CodexSetupDependencies = {},
  signal?: AbortSignal,
  assertScope?: () => Promise<void>,
) {
  const manifest = selected.manifest.manifest;
  const exclusions = excludedToolExecutableDirectories(manifest, selected.workspaceDir, [
    join(codexPackageRoot, 'bin'),
    codexShimDirectory(pluginData),
  ]);
  const base = dependencies.baseEnvironment ?? process.env;
  const paths = await hostCommandSearchPath(base, exclusions);
  const baseEnvironment = { ...base, PATH: paths.searchPath, GOG_HOME: undefined };
  const root = join(pluginData, 'tool-state', selected.credentialScope ?? selected.agentId);
  const configStore = new GitHubConfigStore({ rootDir: root, currentUid: process.getuid?.() });
  const processRunner = dependencies.runCommandWithTimeout ?? runCodexSetupProcess;
  // Resolve the top-level executable first, then remove directories with launcher aliases for descendants.
  const run = createToolCliRunner((argv, options) =>
    processRunner(argv, {
      ...options,
      env: { ...options.env, PATH: paths.childPath },
    }),
  );
  async function assertCurrent() {
    await assertScope?.();
    if (
      !sameBindingSnapshot(
        selected,
        await codexBindingSnapshot(pluginData, dependencies.inspectBinding),
      )
    )
      throw new AgentSystemToolError('agent_not_resolved', 'the Codex profile binding changed.');
  }
  const runCli: typeof run = async (request) => {
    await assertCurrent();
    return run(request);
  };
  const loadEnvironment =
    (command: Command, accountKeys = false) =>
    async () => {
      await assertCurrent();
      const names = environmentNames(command, manifest, accountKeys);
      const values: Record<string, string> = {};
      if (names.size) {
        const resolved = await resolveCodexSelectedEnvironment(
          pluginData,
          selected,
          names,
          dependencies,
          signal,
        );
        if (resolved.status !== 'resolved')
          throw new AgentSystemToolError(
            'credential_unavailable',
            resolved.diagnostics.some(({ code }) => code === 'credential-keychain-unavailable')
              ? 'cannot read the macOS Keychain. check that the login Keychain is unlocked and the command has approved host access.'
              : 'the configured tool environment is unavailable.',
          );
        for (const name of names)
          if (resolved.environment.values[name] !== undefined)
            values[name] = resolved.environment.values[name]!;
      }
      return { ...selected.manifest, environment: { values, variables: [] } };
    };
  const shared = {
    runCli,
    baseEnvironment,
    currentUid: process.getuid?.(),
    excludedExecutableDirectories: paths.excluded,
  };
  const github = createGitHubLifecycleContribution({
    configStore,
    accountKeyService: new GitHubAccountKeyService({
      homeDirectory: homedir(),
      client: new GitHubAccountClient({
        ...shared,
        configStore,
        environmentService: { loadForWorkspace: loadEnvironment('gh', true) },
      }),
    }),
  });
  const google = createGoogleCapability({
    ...shared,
    privateStateRoot: root,
    sqliteInstallation: codexStorageLocation(pluginData, manifest),
    environmentService: { loadForWorkspace: loadEnvironment('gog') },
  });
  const ssh = createGitSshResources(codexPackageRoot, {
    ...shared,
    baseEnvironment: { ...baseEnvironment, PATH: paths.childPath },
    homeDirectory: homedir(),
  });
  const registry = new AgentSystemToolRegistry([
    createGitTool({
      sshResourceService: ssh,
      extensionAvailable: createGitExtensionResolver({
        path: paths.childPath,
        excludedExecutableDirectories: paths.excluded,
      }),
    }),
    createGitHubTool({ configStore }),
    ...google.tools,
  ]);
  return {
    registry,
    assertCurrent,
    lifecycle: new AgentSystemLifecycleRegistry([github, ...(google.lifecycleContributions ?? [])]),
    runtime(command: Command) {
      return new BoundToolRuntime({
        baseEnvironment,
        runCli,
        excludedExecutableDirectories: paths.excluded,
        async loadManifest() {
          await assertCurrent();
          return selected.manifest;
        },
        environmentService: { loadForAgentId: loadEnvironment(command) },
        logger: { info() {}, error() {} },
      });
    },
  };
}
