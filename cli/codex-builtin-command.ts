import type { Readable } from 'node:stream';
import AgentSystemToolError from '../api/error.ts';
import runHostCommand from '../api/host-command.ts';
import readToolCommandStdin from '../api/read-command-stdin.ts';
import { codexCommandScope } from '../agent/identity/codex-command-scope.ts';
import {
  codexBindingSnapshot,
  type CodexSetupDependencies,
} from '../agent/lifecycle/codex-setup.ts';
import { codexCommandTools } from '../agent/lifecycle/codex-command-tools.ts';

export default async function runCodexBuiltin(
  pluginData: string,
  command: 'git' | 'gh' | 'gog',
  argv: string[],
  contextual: boolean,
  input: Readable,
  signal: AbortSignal,
  dependencies: CodexSetupDependencies = {},
) {
  const selected = await codexBindingSnapshot(pluginData, dependencies.inspectBinding);
  // The contextual shim dispatches once per process. Route Git as if started in its target.
  if (contextual && command === 'git') {
    let index = 0;
    while (argv[index] === '-C') {
      const directory = argv[index + 1];
      if (directory === undefined)
        throw new AgentSystemToolError('invalid_arguments', 'git -C requires a directory.');
      if (directory !== '') process.chdir(directory);
      index += 2;
    }
    argv = argv.slice(index);
  }
  const scope = await codexCommandScope(pluginData, selected, process.cwd());
  async function assertScope() {
    const current = await codexCommandScope(pluginData, selected, process.cwd());
    if (scope.root !== current.root || scope.cwd !== current.cwd)
      throw new AgentSystemToolError(
        'agent_not_resolved',
        'the command working directory changed.',
      );
  }
  const tools = await codexCommandTools(pluginData, selected, dependencies, signal, assertScope);
  if (!scope.root) {
    if (!contextual)
      throw new AgentSystemToolError(
        'agent_not_resolved',
        'explicit tool commands require the bound workspace or a verified worktree.',
      );
    const executable = tools.registry.hostFallback(command);
    if (!executable)
      throw new AgentSystemToolError('tool_unavailable', 'this command has no host route.');
    await runHostCommand(
      executable,
      argv,
      dependencies.baseEnvironment ?? process.env,
      tools.exclusions,
      tools.assertCurrent,
    );
    throw new Error('host command did not replace the launcher');
  }
  const result = await tools.registry.invoke(
    command,
    tools.runtime(command),
    argv,
    {
      agentId: selected.agentId,
      source: 'agent-command',
      workspaceDir: scope.cwd,
      admittedWorkingDirectories: [scope.root],
      configurationMode: 'inspect',
    },
    await readToolCommandStdin(input),
    signal,
  );
  if (result.kind !== 'cli') throw new Error('expected a command result');
  return result.commandResult;
}
