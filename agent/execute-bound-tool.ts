import type {
  AgentBoundCommand,
  AgentBoundCommandResult,
  AgentCommandBinding,
  AgentCommandAuthorityDependencies,
} from './command-authority.ts';
import type { CommandStreams } from './command-stream.ts';
import type AgentSystemToolRegistry from '../api/registry.ts';
import type AgentSystemToolRuntime from '../api/runtime.ts';

import AgentSystemToolError from '../api/error.ts';
import { formatErrorDiagnostic, formatRedactedErrorDiagnostic } from '../core/logger.ts';

interface BoundToolOwner {
  toolRegistry: Pick<AgentSystemToolRegistry, 'invoke'>;
  toolRuntime: AgentSystemToolRuntime;
  executionDeadline?: number;
  inspect?: boolean;
  onTimeout?(): void;
}

/** Keep Gateway failures as terminal CLI results, never instructions to retry locally. */
export function createGatewayToolExecutor({
  toolRegistry,
  toolRuntime,
}: Pick<BoundToolOwner, 'toolRegistry' | 'toolRuntime'>): NonNullable<
  AgentCommandAuthorityDependencies['executeCommand']
> {
  return async (input, binding, signal, streams) => {
    try {
      return await executeBoundTool({ toolRegistry, toolRuntime }, input, binding, signal, streams);
    } catch (error) {
      const diagnostic =
        error instanceof AgentSystemToolError
          ? formatErrorDiagnostic('tool', error, error.code)
          : formatRedactedErrorDiagnostic('tool', error, 'execution_failed');
      return { exitCode: 1, stdout: '', stderr: diagnostic + '\n' };
    }
  };
}

/** Dispatch only registered tool routes. Lifecycle authority belongs to the automation owner. */
export default async function executeBoundTool(
  owner: BoundToolOwner,
  input: AgentBoundCommand,
  binding: AgentCommandBinding,
  commandSignal: AbortSignal,
  streams?: CommandStreams,
): Promise<AgentBoundCommandResult> {
  commandSignal.throwIfAborted();
  if (input.command === 'lifecycle') {
    return {
      exitCode: 1,
      stdout: '',
      stderr:
        'agent system operator commands are unavailable without verified automation lifecycle authority. code=operator-command-denied\n',
    };
  }
  const result = await owner.toolRegistry.invoke(
    input.command,
    owner.toolRuntime,
    input.argv,
    {
      source: binding.operator ? 'command' : 'agent-command',
      executionDeadline: owner.executionDeadline,
      ...(streams ? { stdinStream: streams.input, writeOutput: streams.output } : {}),
      ...(owner.inspect ? { configurationMode: 'inspect' as const } : {}),
      agentId: binding.agentId,
      workspaceDir: binding.workingDirectory,
      admittedWorkingDirectories: binding.admittedWorkingDirectories,
    },
    input.stdin,
    commandSignal,
  );
  if (result.kind === 'cli') {
    const { exitCode, stdout, stderr } = result.commandResult;
    if (result.commandResult.timedOut || exitCode === null) owner.onTimeout?.();
    return { exitCode, stdout, stderr };
  }
  const serialized = JSON.stringify(result.output, undefined, 2);
  return {
    exitCode: 0,
    stdout: serialized === undefined ? '' : `${serialized}\n`,
    stderr: '',
  };
}
