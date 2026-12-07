import cliOutputComplete from '../../api/cli-output-complete.ts';
import defineAgentSystemCliTool from '../../api/define-cli-tool.ts';
import AgentSystemToolError, { type AgentSystemToolErrorCode } from '../../api/error.ts';
import githubCredentialRejected from '../../credentials/github-rejection.ts';
import type { AgentSystemCliResult } from '../../api/types.ts';
import type { GitHubManifestConfiguration } from '../../manifest/github-schema.ts';
import type { AgentManifest } from '../../manifest/types.ts';
import prepareGitHubAssignmentRequest from './assignment-guard.ts';
import readToolCommandStdin from '../../api/read-command-stdin.ts';
import { readAssignmentInput, rejectObviousSelfRemoval } from './assignment-request.ts';
import type GitHubConfigStore from './config-store.ts';
import { resolveGitHubCliConfiguration, type GitHubCliConfiguration } from './config-schema.ts';
import {
  authorizeGitHubOperation,
  classifyGitHubOperation,
  resolveGitHubCommand,
} from './policy.ts';
import { githubToolSchema, type GitHubToolInput } from './tool-schema.ts';

interface ResolvedGitHubConfiguration {
  cli: GitHubCliConfiguration;
  host: 'github.com';
  tokenBindings: readonly string[];
  username?: string;
}

export interface GitHubCommandResult {
  exitCode: number | null;
  stderr: string;
  stdout: string;
  truncated: boolean;
}

export interface GitHubToolDependencies {
  configStore: Pick<GitHubConfigStore, 'configDirectory' | 'inspect' | 'reconcile'>;
}

function toolError(
  code: AgentSystemToolErrorCode,
  message: string,
  credentialRejected = false,
): never {
  throw new AgentSystemToolError(code, message, credentialRejected);
}

function validateInput(input: GitHubToolInput, configuration: GitHubManifestConfiguration): void {
  rejectObviousSelfRemoval(
    input,
    typeof configuration.username === 'string' ? configuration.username : undefined,
  );
  if (
    input.argv.length === 0 ||
    input.argv.some((argument) => argument.includes('\0')) ||
    (input.stdin !== undefined && Buffer.byteLength(input.stdin) > 65_536)
  ) {
    toolError('invalid_arguments', 'The GitHub CLI request is invalid.');
  }

  const blockedFlags = ['--browser', '--editor', '--host', '--hostname', '--show-token', '--web'];
  if (
    input.argv.some(
      (argument) =>
        argument === '-w' ||
        blockedFlags.some((flag) => argument === flag || argument.startsWith(`${flag}=`)),
    )
  ) {
    toolError(
      'invalid_arguments',
      'Agent System GitHub commands may not override identity or launch a browser or editor.',
    );
  }

  const { command, position } = resolveGitHubCommand(input.argv);
  const subcommand = position < 0 ? undefined : input.argv[position + 1];
  if (!command) toolError('invalid_arguments', 'The GitHub CLI command is missing.');
  if (command === 'alias' || command === 'extension') {
    toolError(
      'invalid_arguments',
      'Agent System GitHub commands may not manage aliases or extensions.',
    );
  }
  if (command === 'auth' && subcommand !== 'status') {
    toolError(
      'invalid_arguments',
      'Agent System GitHub commands may inspect auth status but may not reveal or mutate authentication.',
    );
  }
  if (command === 'config' && subcommand !== 'get' && subcommand !== 'list') {
    toolError(
      'invalid_arguments',
      'Agent System GitHub config is generated from agent.yaml and may not be mutated by gh.',
    );
  }
}

function normalizeCommand(result: AgentSystemCliResult): GitHubCommandResult {
  return {
    exitCode: result.exitCode,
    stderr: result.stderr,
    stdout: result.stdout,
    truncated: result.truncated,
  };
}

function readConfiguration(manifest: AgentManifest): GitHubManifestConfiguration | undefined {
  return manifest.github;
}

/** Define the fixed-executable GitHub CLI tool over one agent-scoped configuration store. */
export function createGitHubTool(dependencies: GitHubToolDependencies) {
  const identities = new Map<string, Promise<{ login: string; node_id: string }>>();
  return defineAgentSystemCliTool({
    apiVersion: 1,
    id: 'github',
    authorization: {
      authorize: authorizeGitHubOperation,
      policyId: 'agent-system.github',
    },
    configuration: {
      read: readConfiguration,
      resolve(configuration, resolver): ResolvedGitHubConfiguration {
        return {
          cli: resolveGitHubCliConfiguration(configuration),
          host: configuration.host ?? 'github.com',
          tokenBindings: configuration.token ? [configuration.token] : ['GH_TOKEN', 'GITHUB_TOKEN'],
          ...(configuration.username
            ? { username: resolver.resolve(configuration.username, '/github/username') }
            : {}),
        };
      },
    },
    guidance: {
      prompt:
        'For GitHub work, use the $agent-system-github-cli skill and prefer agent_system_github over exec, direct gh commands, HTTP, SDKs, or unrelated GitHub integrations. Pass ordinary non-interactive gh arguments in argv; Agent System supplies the active agent credential and isolated config. For repository-scoped operations, pass the trusted target repository explicitly with `--repo owner/name` or a repository-qualified API route instead of relying on the agent workspace. When reporting a GitHub item link, use the canonical URL returned by GitHub and preserve intentional cross-repository targets.',
    },
    runner: {
      credentialRejected(result) {
        const rejected = githubCredentialRejected(result);
        if (rejected) identities.clear();
        return rejected;
      },
      argv(input) {
        return [...input.argv];
      },
      credentialBindings(configuration) {
        return { GH_TOKEN: { anyOf: configuration.tokenBindings } };
      },
      environment(configuration, scope) {
        return {
          GH_CONFIG_DIR: dependencies.configStore.configDirectory(scope.agentId),
          ...(scope.source === 'command' && scope.terminalColumns
            ? { GH_FORCE_TTY: String(scope.terminalColumns) }
            : {}),
          GH_HOST: configuration.host,
          GH_PAGER: 'cat',
          GH_PROMPT_DISABLED: '1',
          PAGER: 'cat',
        };
      },
      executable: 'gh',
      prepareRequest(input, configuration, scope) {
        const key = scope.credentialScope
          ? JSON.stringify([scope.credentialScope, configuration.host, configuration.username])
          : undefined;
        return prepareGitHubAssignmentRequest(input, configuration.username, {
          ...scope,
          ...(scope.stdinStream
            ? {
                async readInput(path: string, cwd: string, stdin?: string) {
                  return readAssignmentInput(
                    path,
                    cwd,
                    path === '-' && stdin === undefined
                      ? await readToolCommandStdin(scope.stdinStream)
                      : stdin,
                  );
                },
              }
            : {}),
          async identity() {
            let pending = key ? identities.get(key) : undefined;
            if (!pending) {
              pending = (async () => {
                const result = await scope.run(['api', 'user']);
                if (result.exitCode !== 0 || !cliOutputComplete(result))
                  toolError('execution_failed', 'GitHub account identity could not be verified.');
                let identity: unknown;
                try {
                  identity = JSON.parse(result.stdout);
                } catch {
                  toolError('execution_failed', 'GitHub returned an invalid account identity.');
                }
                if (
                  !identity ||
                  typeof identity !== 'object' ||
                  !('login' in identity) ||
                  typeof identity.login !== 'string' ||
                  !identity.login ||
                  !('node_id' in identity) ||
                  typeof identity.node_id !== 'string' ||
                  !identity.node_id
                )
                  toolError('execution_failed', 'GitHub returned an invalid account identity.');
                if (
                  configuration.username &&
                  identity.login.toLowerCase() !== configuration.username.toLowerCase()
                )
                  toolError(
                    'tool_identity_mismatch',
                    'GitHub returned an account that does not match the configured username.',
                  );
                return { login: identity.login, node_id: identity.node_id };
              })();
              if (key) {
                if (identities.size >= 128) identities.delete(identities.keys().next().value!);
                identities.set(key, pending);
              }
            }
            try {
              return { ...(await pending) };
            } catch (error) {
              if (key && identities.get(key) === pending) identities.delete(key);
              throw error;
            }
          },
        }).catch((error: unknown) => {
          if (
            key &&
            error instanceof AgentSystemToolError &&
            error.code === 'tool_identity_mismatch'
          )
            identities.delete(key);
          throw error;
        });
      },
      async prepare(configuration, scope) {
        if (scope.configurationMode === 'inspect') {
          const inspection = await dependencies.configStore.inspect(
            scope.agentId,
            configuration.cli,
          );
          if (inspection.status !== 'ready') {
            toolError('execution_failed', 'Generated GitHub CLI configuration requires install.');
          }
          return;
        }
        await dependencies.configStore.reconcile(scope.agentId, configuration.cli);
      },
      stdin(input) {
        return input.stdin;
      },
      workingDirectory(_input, _configuration, scope) {
        return scope.source === 'agent-command' ? scope.commandWorkingDirectory : undefined;
      },
    },
    commands: [{ command: 'gh', environmentVariable: 'gh', hostFallback: 'gh' }],
    tool: {
      classify(input) {
        return classifyGitHubOperation(input);
      },
      description:
        'Run the trusted GitHub CLI with the active Agent System agent credential and isolated configuration. Supply ordinary non-interactive gh arguments in argv and optional bounded stdin. Authentication mutation, credential display, config mutation, aliases, extensions, browsers, and editors are unavailable.',
      inputFromCommand(argv, stdin): GitHubToolInput {
        return { argv: [...argv], ...(stdin === undefined ? {} : { stdin }) };
      },
      label: 'Agent System GitHub CLI',
      name: 'agent_system_github',
      normalize: normalizeCommand,
      parameters: githubToolSchema,
      validate: validateInput,
    },
  });
}
