import { realpath } from 'node:fs/promises';
import type { CommandOutput } from '../api/types.ts';
import type { Readable } from 'node:stream';

import AgentSystemToolError from '../api/error.ts';
import { parseGoogleCommand } from '../tools/google/command.ts';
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
  input: Readable,
  signal: AbortSignal,
  dependencies: CodexSetupDependencies = {},
  writeOutput?: CommandOutput,
  inheritStdio = false,
) {
  const selected = await codexBindingSnapshot(pluginData, dependencies.inspectBinding);
  // Git resolves chained leading -C arguments relative to each preceding directory.
  if (command === 'git') {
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
  const cwd = await realpath(process.cwd());
  // Only local Google file transfers need an additional verified worktree root.
  const usesFiles =
    command === 'gog' &&
    parseGoogleCommand({ argv }).paths.some((path) => path.mode !== 'read' || path.value !== '-');
  const fileScope = usesFiles ? await codexCommandScope(pluginData, selected, cwd) : undefined;
  async function assertScope() {
    if (
      (await realpath(process.cwd())) !== cwd ||
      (fileScope && (await codexCommandScope(pluginData, selected, cwd)).root !== fileScope.root)
    )
      throw new AgentSystemToolError(
        'agent_not_resolved',
        'the command working directory changed.',
      );
  }
  const tools = await codexCommandTools(pluginData, selected, dependencies, signal, assertScope);
  const result = await tools.registry.invoke(
    command,
    tools.runtime(command),
    argv,
    {
      agentId: selected.agentId,
      source: 'agent-command',
      workspaceDir: cwd,
      inheritedWorkingDirectory: cwd,
      admittedWorkingDirectories: fileScope?.root ? [fileScope.root] : [],
      configurationMode: 'inspect',
      ...(inheritStdio ? { inheritStdio: true } : {}),
      ...(!inheritStdio && writeOutput ? { writeOutput } : {}),
      ...((input as Readable & { isTTY?: boolean }).isTTY === true ? {} : { stdinStream: input }),
    },
    undefined,
    signal,
  );
  if (result.kind !== 'cli') throw new Error('expected a command result');
  return result.commandResult;
}
