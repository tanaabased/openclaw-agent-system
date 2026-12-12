import resolveGitProtocol, { type GitProtocol } from './protocol.ts';
import AgentSystemToolError from '../../api/error.ts';
import type { AgentSystemOperation, AgentSystemSemanticToolDefinition } from '../../api/types.ts';
import type { AgentManifest } from '../../manifest/types.ts';
import { Value } from 'typebox/value';

import { authorizeGitOperation } from './policy.ts';
import { gitSshRequiredExecutables } from './ssh-resource-service.ts';
import type {
  GitSshConfiguration,
  GitToolConfiguration,
  GitWorktreeConfiguration,
} from './config-schema.ts';
import { resolveGitIdentity, type ResolvedGitIdentity } from './identity.ts';
import type GitWorktreeGitRunnerFactory from './worktree-git-runner.ts';
import normalizeGitWorktreeRemote, { githubWorktreeRemote } from './worktree-remote.ts';
import type GitWorktreeService from './worktree-service.ts';
import type { GitWorktreeCleanupResult, GitWorktreeResult } from './worktree-service.ts';
import { gitWorktreeToolSchema, type GitWorktreeToolInput } from './worktree-tool-schema.ts';

export interface ResolvedGitWorktreeToolConfiguration {
  protocol?: GitProtocol;
  externalExtensions: string[];
  identity: ResolvedGitIdentity;
  ssh?: GitSshConfiguration;
  worktrees: GitWorktreeConfiguration;
}

export interface GitWorktreeToolDependencies {
  runnerFactory: Pick<GitWorktreeGitRunnerFactory, 'acquire'>;
  service: Pick<GitWorktreeService, 'list' | 'prepare' | 'remove'> &
    Partial<Pick<GitWorktreeService, 'cleanup'>>;
}

type GitWorktreeToolDefinitionBase = AgentSystemSemanticToolDefinition<
  typeof gitWorktreeToolSchema,
  GitToolConfiguration & { protocol: GitProtocol },
  ResolvedGitWorktreeToolConfiguration,
  GitWorktreeResult | GitWorktreeResult[]
>;

type GitWorktreePrepareToolInput = Extract<GitWorktreeToolInput, { action: 'prepare' }>;
type GitWorktreeToolExecutionScope = Parameters<GitWorktreeToolDefinitionBase['execute']>[2];

export type GitWorktreeToolDefinition = GitWorktreeToolDefinitionBase & {
  executeTrustedGitHubCleanup(
    input: { repositoryId: string; workId: string },
    configuration: ResolvedGitWorktreeToolConfiguration,
    scope: GitWorktreeToolExecutionScope,
    expectedBranch?: string,
    verifyOnly?: boolean,
    purge?: boolean,
    confirmRemoved?: () => Promise<void>,
  ): Promise<GitWorktreeCleanupResult>;
  executeTrustedGitHubPrepare(
    input: GitWorktreePrepareToolInput,
    configuration: ResolvedGitWorktreeToolConfiguration,
    scope: GitWorktreeToolExecutionScope,
    issueBranch?: {
      reserveCheckout?(path: string): Promise<void>;
      number: number;
      suffix: string;
      title: string;
      attemptId?: string;
      startingHead?: { headRef: string; headSha: string };
    },
  ): Promise<GitWorktreeResult>;
};

function readConfiguration(
  manifest: AgentManifest,
): (GitToolConfiguration & { protocol: GitProtocol }) | undefined {
  if (!manifest.git?.worktrees) return undefined;
  return {
    agent: {
      ...(manifest.agent.email === undefined ? {} : { email: manifest.agent.email }),
      ...(manifest.agent.name === undefined ? {} : { name: manifest.agent.name }),
    },
    git: manifest.git,
    protocol: resolveGitProtocol(manifest),
  };
}

function classify(input: GitWorktreeToolInput): AgentSystemOperation {
  if (input.action === 'list') {
    return {
      action: 'git.worktree.list',
      risk: 'read',
      ...(input.repositoryId === undefined
        ? {}
        : { resources: [{ type: 'git-repository', id: input.repositoryId }] }),
      summary: 'List Git worktrees',
    };
  }
  if (input.action === 'remove') {
    return {
      action: 'git.worktree.remove',
      risk: 'write',
      resources: [
        { type: 'git-repository', id: input.repositoryId },
        { type: 'git-worktree', id: input.workId },
      ],
      summary: 'Remove a Git worktree',
    };
  }
  return {
    action: `git.worktree.${input.action}`,
    risk: 'write',
    resources: [
      { type: 'git-repository', id: input.repository.id },
      { type: 'git-worktree', id: input.workId },
    ],
    summary: 'Prepare a Git worktree',
  };
}

function parseCommand(argv: string[]): GitWorktreeToolInput {
  const [action, ...arguments_] = argv;
  if (action === 'list') {
    if (arguments_.length > 1) throw new Error('Usage: worktree list [repository-id].');
    return {
      action,
      ...(arguments_[0] === undefined ? {} : { repositoryId: arguments_[0] }),
    };
  }
  if (action === 'remove') {
    if (arguments_.length !== 2) {
      throw new Error('Usage: worktree remove <repository-id> <work-id>.');
    }
    return { action, repositoryId: arguments_[0] ?? '', workId: arguments_[1] ?? '' };
  }
  if (action !== 'prepare') {
    throw new Error('Usage: worktree <prepare|list|remove>.');
  }

  const positional: string[] = [];
  let cloneUrl: string | undefined;
  for (let index = 0; index < arguments_.length; index += 1) {
    const value = arguments_[index] ?? '';
    if (value === '--clone-url') {
      const optionValue = arguments_[index + 1];
      if (!optionValue) throw new Error(`The ${value} option requires a value.`);
      cloneUrl = optionValue;
      index += 1;
    } else if (value.startsWith('-')) {
      throw new Error(`Unknown worktree option: ${value}.`);
    } else {
      positional.push(value);
    }
  }
  if (positional.length !== 3) {
    throw new Error(
      'Usage: worktree prepare <repository-id> <work-id> <base-ref> [--clone-url <url>].',
    );
  }
  return {
    action,
    baseRef: positional[2] ?? '',
    repository: {
      id: positional[0] ?? '',
      ...(cloneUrl === undefined ? {} : { cloneUrl }),
    },
    workId: positional[1] ?? '',
  };
}

function normalizeToolError(error: unknown): AgentSystemToolError {
  if (error instanceof AgentSystemToolError) return error;
  const normalized = new AgentSystemToolError(
    'execution_failed',
    error instanceof Error ? error.message : 'The Git worktree request failed.',
  );
  Object.defineProperty(normalized, 'cause', { configurable: true, value: error, writable: true });
  return normalized;
}

/** Define the semantic Git worktree operation contract shared by native and CLI surfaces. */
export function createGitWorktreeToolDefinition(
  dependencies: GitWorktreeToolDependencies,
): GitWorktreeToolDefinition {
  async function execute(
    input: GitWorktreeToolInput,
    configuration: ResolvedGitWorktreeToolConfiguration,
    scope: GitWorktreeToolExecutionScope,
    reconcileOrigin: boolean,
    issueBranch?: {
      reserveCheckout?(path: string): Promise<void>;
      number: number;
      suffix: string;
      title: string;
      attemptId?: string;
      startingHead?: { headRef: string; headSha: string };
    },
  ): Promise<GitWorktreeResult | GitWorktreeResult[]> {
    const lease = await dependencies.runnerFactory.acquire(
      configuration,
      {
        resolveEnvironment: scope.resolveEnvironment,
        ...(scope.executionDeadline === undefined
          ? {}
          : { executionDeadline: scope.executionDeadline }),
        ...(scope.signal === undefined ? {} : { signal: scope.signal }),
        workspaceDir: scope.workspaceDir,
      },
      { authentication: input.action === 'prepare' },
    );
    const context = {
      agentId: scope.agentId,
      configuration: configuration.worktrees,
      git: lease.git,
      ...(scope.signal === undefined ? {} : { signal: scope.signal }),
      workspaceDir: scope.workspaceDir,
    };
    let operationError: AgentSystemToolError | undefined;
    let result: GitWorktreeResult | GitWorktreeResult[] | undefined;
    try {
      if (input.action === 'prepare') {
        const cloneUrl = input.repository.cloneUrl;
        result = await dependencies.service.prepare(context, {
          baseRef: input.baseRef,
          ...(cloneUrl === undefined
            ? {}
            : {
                cloneUrl: githubWorktreeRemote(
                  cloneUrl,
                  configuration.protocol ?? resolveGitProtocol({}),
                ),
              }),
          ...(reconcileOrigin ? { reconcileOrigin: true } : {}),
          ...(issueBranch === undefined ? {} : { issueBranch }),
          repositoryId: input.repository.id,
          workId: input.workId,
        });
      } else if (input.action === 'list') {
        result = await dependencies.service.list(context, input.repositoryId);
      } else {
        result = await dependencies.service.remove(context, input.repositoryId, input.workId);
      }
    } catch (error) {
      operationError = normalizeToolError(error);
    }
    try {
      await lease.dispose();
    } catch {
      throw new AgentSystemToolError(
        'resource_cleanup_failed',
        'The Git worktree tool could not clean up invocation resources.',
      );
    }
    if (operationError) throw operationError;
    if (result === undefined) {
      throw new AgentSystemToolError(
        'execution_failed',
        'The Git worktree request returned no result.',
      );
    }
    return result;
  }

  async function executeCleanup(
    input: { repositoryId: string; workId: string },
    configuration: ResolvedGitWorktreeToolConfiguration,
    scope: GitWorktreeToolExecutionScope,
    expectedBranch?: string,
    verifyOnly?: boolean,
    purge?: boolean,
    confirmRemoved?: () => Promise<void>,
  ): Promise<GitWorktreeCleanupResult> {
    if (!dependencies.service.cleanup) {
      throw new AgentSystemToolError(
        'execution_failed',
        'Trusted Git worktree cleanup is unavailable.',
      );
    }
    const lease = await dependencies.runnerFactory.acquire(
      configuration,
      {
        resolveEnvironment: scope.resolveEnvironment,
        ...(scope.executionDeadline === undefined
          ? {}
          : { executionDeadline: scope.executionDeadline }),
        ...(scope.signal === undefined ? {} : { signal: scope.signal }),
        workspaceDir: scope.workspaceDir,
      },
      { authentication: false },
    );
    try {
      const result = await dependencies.service.cleanup(
        {
          configuration: configuration.worktrees,
          git: lease.git,
          ...(scope.signal === undefined ? {} : { signal: scope.signal }),
          workspaceDir: scope.workspaceDir,
        },
        input.repositoryId,
        input.workId,
        expectedBranch,
        verifyOnly,
        purge,
      );
      if (!verifyOnly && result.status === 'removed') await confirmRemoved?.();
      return result;
    } finally {
      await lease.dispose();
    }
  }

  return {
    apiVersion: 1,
    id: 'git-worktree',
    requiredExecutables(configuration) {
      return [
        'git',
        ...gitSshRequiredExecutables(Boolean(configuration.git.ssh?.privateKeys.length), false),
      ];
    },
    authorization: {
      authorize: authorizeGitOperation,
      policyId: 'agent-system.git-worktree',
    },
    configuration: {
      read: readConfiguration,
      resolve(configuration, resolver) {
        return {
          protocol: configuration.protocol,
          externalExtensions: Object.keys(configuration.git.extensions ?? {}).sort(),
          identity: resolveGitIdentity(configuration, resolver),
          ...(configuration.git.ssh === undefined ? {} : { ssh: configuration.git.ssh }),
          worktrees: configuration.git.worktrees ?? {},
        };
      },
    },
    execute(input, configuration, scope) {
      return execute(input, configuration, scope, false);
    },
    executeTrustedGitHubCleanup: executeCleanup,
    async executeTrustedGitHubPrepare(input, configuration, scope, issueBranch) {
      const result = await execute(input, configuration, scope, true, issueBranch);
      if (Array.isArray(result)) {
        throw new AgentSystemToolError(
          'execution_failed',
          'The trusted GitHub worktree request returned an unexpected result.',
        );
      }
      return result;
    },
    guidance: {
      prompt:
        'For managed worktrees, use the $agent-system-git-worktree skill and agent_system_git_worktree to prepare, list, or remove them. Pass the returned path as cwd to agent_system_git for ordinary Git work.',
    },
    commands: [{ command: 'worktree', environmentVariable: 'git-worktree' }],
    tool: {
      classify,
      description:
        'Prepare, list, and remove deterministic agent-scoped Git worktrees. Preparation may clone a missing managed repository from a network remote and never pushes.',
      inputFromCommand: parseCommand,
      label: 'Agent System Git Worktree',
      name: 'agent_system_git_worktree',
      parameters: gitWorktreeToolSchema,
      validate(input) {
        if (!Value.Check(gitWorktreeToolSchema, input)) {
          throw new Error('The Git worktree request is invalid.');
        }
        if (input.action === 'prepare' && input.repository.cloneUrl !== undefined) {
          normalizeGitWorktreeRemote(input.repository.cloneUrl);
        }
      },
    },
  };
}
