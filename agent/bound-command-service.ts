import { realpath } from 'node:fs/promises';
import { delimiter, join } from 'node:path';

import AgentCommandAuthority, {
  agentCommandAuthorityEnvironmentName,
  agentCommandCapabilityEnvironmentName,
  type AgentBoundCommand,
  type AgentBoundCommandResult,
} from './command-authority.ts';
import createSetupCommandRunner, {
  SetupCommandError,
  type SetupCommandResult,
} from './lifecycle/setup-runner.ts';
import AgentSystemToolError from '../api/error.ts';
import type AgentSystemToolRegistry from '../api/registry.ts';
import type AgentSystemToolRuntime from '../api/runtime.ts';
import type { AgentSetupCommand } from '../manifest/setup-schema.ts';
import type AgentManifestService from '../manifest/service.ts';
import type { AutomationLifecycleCommandScope } from './automations/automation-lifecycle-authority.ts';

export interface BoundCommandServiceDependencies {
  authorityRoot?: string;
  baseEnvironment: Readonly<NodeJS.ProcessEnv>;
  currentUid?: number;
  manifestService: Pick<AgentManifestService, 'loadForAgentId'>;
  packageDir: string;
  runCommandWithTimeout: Parameters<typeof createSetupCommandRunner>[0]['runCommandWithTimeout'];
  temporaryDirectory?: string;
  toolRegistry: Pick<AgentSystemToolRegistry, 'invoke' | 'launcherBindings'>;
  toolRuntime: AgentSystemToolRuntime;
  executeLifecycle?(
    command: AgentBoundCommand,
    scope: AutomationLifecycleCommandScope,
    signal: AbortSignal,
  ): Promise<AgentBoundCommandResult>;
}

/** own one bounded command authority; setup and scheduled jobs supply their own admission. */
export default class BoundCommandService {
  constructor(protected readonly dependencies: BoundCommandServiceDependencies) {}
  async run(
    command: AgentSetupCommand,
    target: {
      agentId: string;
      workspaceDir: string;
      mode?: 'check' | 'apply';
      captureOutput?: boolean;
      automation?: AutomationLifecycleCommandScope;
    },
    signal?: AbortSignal,
  ): Promise<SetupCommandResult> {
    const dependencies = this.dependencies;
    let toolFailed = false;
    let executionDeadline: number;
    const authority = new AgentCommandAuthority({
      manifestService: dependencies.manifestService,
      currentUid: dependencies.currentUid ?? process.getuid?.(),
      ...(dependencies.authorityRoot === undefined ? {} : { rootDir: dependencies.authorityRoot }),
      leaseLifetimeMs: command.timeoutSeconds * 1_000,
      async executeCommand(input, binding, commandSignal, streams) {
        try {
          commandSignal.throwIfAborted();
          if (input.command === 'lifecycle') {
            if (
              !target.automation ||
              target.mode ||
              !dependencies.executeLifecycle ||
              binding.agentId !== target.agentId
            )
              return {
                exitCode: 1,
                stdout: '',
                stderr:
                  'agent system operator commands are unavailable to ordinary agent or setup descendants without verified automation lifecycle authority. code=operator-command-denied\n',
              };
            return await dependencies.executeLifecycle(
              input,
              target.automation,
              signal ? AbortSignal.any([signal, commandSignal]) : commandSignal,
            );
          }
          const result = await dependencies.toolRegistry.invoke(
            input.command,
            dependencies.toolRuntime,
            input.argv,
            {
              source: 'agent-command',
              executionDeadline,
              ...(streams ? { stdinStream: streams.input, writeOutput: streams.output } : {}),
              ...(target.mode === 'check' ? { configurationMode: 'inspect' as const } : {}),
              agentId: binding.agentId,
              workspaceDir: binding.workingDirectory,
              admittedWorkingDirectories: binding.admittedWorkingDirectories,
            },
            input.stdin,
            commandSignal,
          );
          if (result.kind === 'cli') {
            const { exitCode, stdout, stderr } = result.commandResult;
            if (result.commandResult.timedOut || exitCode === null) toolFailed = true;
            return { exitCode, stdout, stderr };
          }
          const serialized = JSON.stringify(result.output, undefined, 2);
          return {
            exitCode: 0,
            stdout: serialized === undefined ? '' : `${serialized}\n`,
            stderr: '',
          };
        } catch (error) {
          toolFailed = true;
          const code = error instanceof AgentSystemToolError ? error.code : 'execution_failed';
          return {
            exitCode: 1,
            stdout: '',
            stderr: `Agent System tool command failed (${code}).\n`,
          };
        }
      },
    });
    let result: SetupCommandResult;
    try {
      signal?.throwIfAborted();
      const loaded = await dependencies.manifestService.loadForAgentId(target.agentId, 'service');
      if (
        loaded.status !== 'loaded' ||
        loaded.manifest.agent.id !== target.agentId ||
        (await realpath(loaded.scope.workspaceDir)) !== (await realpath(target.workspaceDir))
      ) {
        throw new SetupCommandError('setup-agent-not-resolved');
      }
      await authority.start();
      const environment = authority.issue(target.agentId, target.mode);
      const binding = await authority.resolve(environment, target.workspaceDir);
      if (!binding?.executeCommand || binding.agentId !== target.agentId) {
        throw new SetupCommandError('setup-agent-not-resolved');
      }
      executionDeadline = performance.now() + command.timeoutSeconds * 1000;
      result = await createSetupCommandRunner(dependencies)(
        command,
        {
          workspaceDir: target.workspaceDir,
          captureOutput: target.captureOutput,
          executableDirectories: (dependencies.baseEnvironment.PATH ?? '').split(delimiter),
          commandBinding: {
            launcherDirectory: join(dependencies.packageDir, 'bin'),
            launcherBindings: dependencies.toolRegistry.launcherBindings(
              loaded.manifest,
              join(dependencies.packageDir, 'bin'),
            ),
            authority: environment[agentCommandAuthorityEnvironmentName]!,
            capability: environment[agentCommandCapabilityEnvironmentName]!,
          },
        },
        signal,
      );
    } catch (error) {
      if (error instanceof SetupCommandError) throw error;
      throw new SetupCommandError('setup-command-context-failed');
    } finally {
      await authority.stop();
    }
    if (toolFailed) throw new SetupCommandError('setup-tool-unavailable');
    return result;
  }
}
