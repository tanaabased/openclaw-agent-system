import gitCommandTimeout from './command-timeout.ts';
import { isAbsolute, relative, resolve } from 'node:path';

import defineAgentSystemCliTool from '../../api/define-cli-tool.ts';
import AgentSystemToolError, { type AgentSystemToolErrorCode } from '../../api/error.ts';
import type { AgentSystemCliResult, AgentSystemCliToolDefinition } from '../../api/types.ts';
import type { AgentManifest } from '../../manifest/types.ts';
import resolveGitAllowedSignersFile from './allowed-signers-file.ts';
import type {
  GitSigningConfiguration,
  GitSshConfiguration,
  GitToolConfiguration,
} from './config-schema.ts';
import {
  gitIdentityConfiguration,
  gitIdentityEnvironment,
  type GitConfigurationEntry,
  resolveGitIdentity,
} from './identity.ts';
import {
  classifyGitOperation,
  gitCommandPosition,
  isRawGitWorktreeMutation,
} from './operation-classifier.ts';
import { authorizeGitOperation } from './policy.ts';
import {
  gitSshRequiredExecutables,
  type default as GitSshResourceService,
} from './ssh-resource-service.ts';
import gitCommandHasSigningControl from './signing-control.ts';
import { gitToolSchema, type GitToolInput } from './tool-schema.ts';
import resolveGitWorktreeLayout from './worktree-layout.ts';

interface ResolvedGitConfiguration {
  externalExtensions: string[];
  identity: ReturnType<typeof resolveGitIdentity>;
  signing?: GitSigningConfiguration;
  ssh?: GitSshConfiguration;
  worktrees?: NonNullable<GitToolConfiguration['git']['worktrees']>;
}

export interface GitToolDependencies {
  extensionAvailable?(name: string): Promise<boolean> | boolean;
  sshResourceService?: Pick<GitSshResourceService, 'acquire'>;
}

export interface GitCommandResult {
  exitCode: number | null;
  stderr: string;
  stdout: string;
  truncated: boolean;
}

function toolError(code: AgentSystemToolErrorCode, message: string): never {
  throw new AgentSystemToolError(code, message);
}

function isConfigRead(argv: readonly string[]): boolean {
  const position = gitCommandPosition(argv);
  const argumentsAfterCommand = position < 0 ? [] : argv.slice(position + 1);
  if (argumentsAfterCommand.some((value) => value === '--')) return false;
  if (
    argumentsAfterCommand.some((value) =>
      [
        '--add',
        '--edit',
        '--file',
        '--global',
        '--local',
        '--remove-section',
        '--rename-section',
        '--replace-all',
        '--system',
        '--unset',
        '--unset-all',
        '--worktree',
        '-e',
        '-f',
      ].some((flag) => value === flag || value.startsWith(`${flag}=`)),
    )
  ) {
    return false;
  }
  const values = argumentsAfterCommand.filter((value) => !value.startsWith('-'));
  return values.length <= 1;
}

function signingConfiguration(
  signing: GitSigningConfiguration | undefined,
  workspaceDir: string,
): GitConfigurationEntry[] {
  if (!signing) return [];
  const configuration: GitConfigurationEntry[] = [
    ['gpg.format', 'ssh'],
    ['commit.gpgSign', 'true'],
    ['tag.gpgSign', 'true'],
  ];
  if (signing.allowedSignersFile) {
    try {
      configuration.push(
        [
          'gpg.ssh.allowedSignersFile',
          resolveGitAllowedSignersFile(signing.allowedSignersFile, workspaceDir),
        ],
        ['gpg.minTrustLevel', 'fully'],
      );
    } catch {
      throw new AgentSystemToolError(
        'configuration_unavailable',
        'The configured Git SSH allowed signers file is unavailable or unsafe.',
      );
    }
  }
  return configuration;
}

function validateInput(input: GitToolInput): void {
  if (
    input.argv.length === 0 ||
    input.argv.some((argument) => argument.includes('\0')) ||
    (input.stdin !== undefined && Buffer.byteLength(input.stdin) > 65_536)
  ) {
    toolError('invalid_arguments', 'The Git request is invalid.');
  }
  if (
    input.cwd !== undefined &&
    (input.cwd.includes('\0') ||
      (!isAbsolute(input.cwd) && relative('.', input.cwd).split(/[\\/]/u).includes('..')))
  ) {
    toolError(
      'invalid_arguments',
      'The Git working directory must stay inside the agent workspace, configured worktree root, or a declared local repository.',
    );
  }

  const position = gitCommandPosition(input.argv);
  const command = position < 0 ? undefined : input.argv[position]?.toLowerCase();
  const blockedOptions = ['--config-env', '--exec-path', '--git-dir', '--work-tree', '-C', '-c'];
  const hasBoundaryOverride = input.argv.some((argument, index) => {
    if (command === 'switch' && index > position && argument === '-c') return false;
    return blockedOptions.some(
      (option) =>
        argument === option ||
        argument.startsWith(`${option}=`) ||
        (option.length === 2 && argument.startsWith(option) && argument.length > 2),
    );
  });
  if (hasBoundaryOverride) {
    toolError(
      'invalid_arguments',
      'Agent System Git commands may not override executable, configuration, or working-directory boundaries.',
    );
  }

  if (!command && !input.argv.some((value) => value === '--help' || value === '--version')) {
    toolError('invalid_arguments', 'The Git command is missing.');
  }
  if (isRawGitWorktreeMutation(input.argv)) {
    toolError(
      'invalid_arguments',
      'Raw Git worktree mutation is unavailable; use agent_system_git_worktree for managed lifecycle changes.',
    );
  }
  if (command?.startsWith('credential')) {
    toolError('invalid_arguments', 'Agent System Git commands may not manage credentials.');
  }
  const pathsStart = input.argv.indexOf('--', position + 1);
  if (
    command === 'commit' &&
    input.argv
      .slice(position + 1, pathsStart < 0 ? undefined : pathsStart)
      .some((option) => option === '--author' || option.startsWith('--author='))
  ) {
    toolError('invalid_arguments', 'The Git commit author is configured by the agent manifest.');
  }
  if (gitCommandHasSigningControl(input)) {
    toolError(
      'invalid_arguments',
      'Agent System Git signing configuration may not be overridden by command arguments.',
    );
  }
  if (command === 'config' && !isConfigRead(input.argv)) {
    toolError(
      'invalid_arguments',
      'Agent System Git configuration is projected from agent.yaml and may not be mutated by git.',
    );
  }
  if (command === 'remote') {
    const subcommand = input.argv[position + 1]?.toLowerCase();
    if (subcommand && !['get-url', 'show', '-v', '--verbose'].includes(subcommand)) {
      toolError(
        'invalid_arguments',
        'Agent System Git commands may inspect but may not mutate repository remotes.',
      );
    }
  }
}

function normalizeCommand(result: AgentSystemCliResult): GitCommandResult {
  return {
    exitCode: result.exitCode,
    stderr: result.stderr,
    stdout: result.stdout,
    truncated: result.truncated,
  };
}

function readConfiguration(manifest: AgentManifest): GitToolConfiguration | undefined {
  if (manifest.git === undefined) return undefined;
  return {
    agent: {
      ...(manifest.agent.email === undefined ? {} : { email: manifest.agent.email }),
      ...(manifest.agent.name === undefined ? {} : { name: manifest.agent.name }),
    },
    git: manifest.git,
  };
}

/** Build the fixed-executable Git definition shared by model and trusted lifecycle calls. */
export function createGitToolDefinition(
  dependencies: GitToolDependencies = {},
): AgentSystemCliToolDefinition<
  typeof gitToolSchema,
  GitToolConfiguration,
  ResolvedGitConfiguration,
  GitCommandResult
> {
  return {
    apiVersion: 1,
    id: 'git',
    requiredExecutables(configuration) {
      return gitSshRequiredExecutables(
        Boolean(configuration.git.ssh?.privateKeys.length),
        Boolean(configuration.git.signing),
      );
    },
    authorization: {
      authorize(operation, configuration) {
        return authorizeGitOperation(operation, configuration, {
          extensionAvailable: dependencies.extensionAvailable,
        });
      },
      policyId: 'agent-system.git',
    },
    configuration: {
      read: readConfiguration,
      resolve(configuration, resolver): ResolvedGitConfiguration {
        return {
          externalExtensions: Object.keys(configuration.git.extensions ?? {}).sort(),
          identity: resolveGitIdentity(configuration, resolver),
          ...(configuration.git.signing === undefined
            ? {}
            : { signing: configuration.git.signing }),
          ...(configuration.git.ssh === undefined ? {} : { ssh: configuration.git.ssh }),
          ...(configuration.git.worktrees === undefined
            ? {}
            : { worktrees: configuration.git.worktrees }),
        };
      },
    },
    guidance: {
      prompt:
        'For Git work, use the $agent-system-git-cli skill and prefer agent_system_git over exec or direct git commands. Pass ordinary non-interactive git arguments in argv; Agent System supplies the active agent identity and contained working directory.',
    },
    runner: {
      acquireResources(_input, configuration, scope) {
        const authentication = configuration.ssh;
        const signing = configuration.signing;
        if (!authentication && !signing) return undefined;
        if (!dependencies.sshResourceService) {
          throw new AgentSystemToolError(
            'credential_unavailable',
            'Git SSH authentication or signing is unavailable in this runtime.',
          );
        }
        const staticSigningConfiguration = signingConfiguration(
          configuration.signing,
          scope.workspaceDir,
        );
        const gitConfigurationOffset =
          gitIdentityConfiguration(
            configuration.identity,
            process.platform,
            configuration.externalExtensions,
          ).length + staticSigningConfiguration.length;
        return dependencies.sshResourceService.acquire(
          {
            ...(authentication === undefined ? {} : { authentication }),
            ...(signing === undefined
              ? {}
              : { signing: { key: signing.key, gitConfigurationOffset } }),
          },
          {
            resolveEnvironment: scope.resolveEnvironment,
            ...(scope.signal === undefined ? {} : { signal: scope.signal }),
            workspaceDir: scope.workspaceDir,
          },
        );
      },
      argv(input) {
        return [...input.argv];
      },
      environment(configuration, scope) {
        return {
          ...gitIdentityEnvironment(
            configuration.identity,
            process.platform,
            configuration.externalExtensions,
            signingConfiguration(configuration.signing, scope.workspaceDir),
          ),
        };
      },
      executable: 'git',
      stdin(input) {
        return input.stdin;
      },
      timeoutMs: (input) => gitCommandTimeout(input.argv),
      admittedWorkingDirectories(_input, configuration, scope) {
        if (!configuration.worktrees) return [];
        const layout = resolveGitWorktreeLayout(scope.workspaceDir, configuration.worktrees);
        const local = Object.values(layout.localRepositories);
        return [
          layout.worktreeRoot,
          ...(scope.source === 'tool' ? local.map((canonicalPath) => ({ canonicalPath })) : local),
        ];
      },
      workingDirectory(input, _configuration, scope) {
        if (scope.source !== 'tool') return scope.commandWorkingDirectory;
        return scope.executionWorkingDirectory
          ? resolve(scope.executionWorkingDirectory, input.cwd ?? '.')
          : (input.cwd ?? '.');
      },
    },
    commands: [{ command: 'git', environmentVariable: 'git', hostFallback: 'git' }],
    tool: {
      classify: classifyGitOperation,
      description:
        'Run Git with the active Agent System agent identity, managed SSH signing, and a contained working directory. Supply ordinary non-interactive git arguments in argv, optional bounded stdin, and an optional cwd inside the agent workspace, configured worktree root, or a local repository declared for the active agent. Configuration mutation, signing overrides, credential commands, hooks, and working-directory escape options are unavailable.',
      inputFromCommand(argv, stdin): GitToolInput {
        return { argv: [...argv], ...(stdin === undefined ? {} : { stdin }) };
      },
      label: 'Agent System Git',
      name: 'agent_system_git',
      normalize: normalizeCommand,
      parameters: gitToolSchema,
      validate: validateInput,
    },
  };
}

export type GitToolDefinition = ReturnType<typeof createGitToolDefinition>;

/** Define the fixed-executable Git tool over one agent-scoped identity. */
export function createGitTool(dependencies: GitToolDependencies = {}) {
  return defineAgentSystemCliTool(createGitToolDefinition(dependencies));
}
