import { privateStateLockSignal } from '../core/private-state-lock-context.ts';
import cliOutputComplete from '../api/cli-output-complete.ts';
import GitHubRequestCooldown from '../core/github-request-cooldown.ts';
import {
  GitHubAccountClientError,
  type ConnectedGitHubAccountClient,
} from '../core/github-account-client.ts';
import { githubCliDiagnostic } from '../credentials/github-diagnostic.ts';
import { parseGitHubApiResponse } from '../channels/github/provider/api-response.ts';

import type {
  GitHubNotificationIntakeClient,
  GitHubNotificationItemContextClient,
} from '../channels/github/provider/work-event-types.ts';
import { hostCommandExecutable } from '../api/host-command.ts';
import { IntakeError } from '../channels/github/intake/record-store.ts';
import GitHubWorkEventApiClient from '../channels/github/provider/work-event-api-client.ts';
import GitHubWorkEventClient from '../channels/github/provider/work-event-client.ts';
import readItemContext from '../channels/github/provider/read-item-context.ts';
import { githubResponseIdentity } from '../channels/github/provider/work-event-normalization.ts';
import runCodexSetupProcess from './codex-process-runner.ts';
import type { SetupProcessRunner } from './lifecycle/setup-runner.ts';

const cooldown = new GitHubRequestCooldown();

export interface CodexGitHubConnection {
  client: GitHubNotificationIntakeClient & GitHubNotificationItemContextClient;
  account: Pick<
    ConnectedGitHubAccountClient,
    'identity' | 'execute' | 'observationScope' | 'credentialFingerprint'
  >;
}

/** ambient host authorization only; no manifest environment, tokens, or managed gh configuration. */
export default async function connectCodexGitHubAccount(
  workspace: string,
  signal: AbortSignal,
  run: SetupProcessRunner = runCodexSetupProcess,
): Promise<CodexGitHubConnection> {
  const { executable, childPath } = await hostCommandExecutable('gh', process.env);
  const execute: ConnectedGitHubAccountClient['execute'] = async (argv, stdin, options) => {
    const blocked = cooldown.inspect('github.com:codex-host', argv);
    if (blocked)
      throw new GitHubAccountClientError(
        'github-account-rate-limited',
        'GitHub requests are paused until the provider cooldown expires.',
        undefined,
        blocked,
      );
    const result = await run([executable, ...argv, '--hostname', 'github.com'], {
      cwd: workspace,
      baseEnv: { ...process.env, PATH: childPath },
      env: { GH_PROMPT_DISABLED: '1', GH_PAGER: 'cat' },
      input: stdin ?? '',
      timeoutMs: options?.timeoutMs ?? 30_000,
      ...(options?.maxOutputBytes === undefined ? {} : { maxOutputBytes: options.maxOutputBytes }),
      killGraceMs: 1000,
      killProcessTree: true,
      signal: privateStateLockSignal(signal),
    });
    const captured = {
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.code,
      termination: result.termination,
      signal: result.signal,
      killed: result.killed,
      stdoutTruncatedBytes: result.stdoutTruncatedBytes,
      stderrTruncatedBytes: result.stderrTruncatedBytes,
      timedOut: result.termination === 'timeout' || result.termination === 'no-output-timeout',
      truncated: Boolean(result.stdoutTruncatedBytes || result.stderrTruncatedBytes),
    };
    cooldown.observe('github.com:codex-host', captured);
    return captured;
  };
  const result = await execute([
    'api',
    '/user',
    '--include',
    '--jq',
    '{login,nodeId:.node_id,type}',
  ]);
  if (result.exitCode !== 0 || !cliOutputComplete(result))
    throw new GitHubAccountClientError(
      'intake-github-auth-unavailable',
      'The native GitHub identity check failed.',
      undefined,
      githubCliDiagnostic(result, 'identity-check'),
    );
  let identity;
  try {
    identity = githubResponseIdentity(
      JSON.parse(
        result.stdout.startsWith('HTTP/')
          ? parseGitHubApiResponse(result.stdout).body
          : result.stdout,
      ),
      'native account',
    );
    if (identity.type !== 'User') throw new Error('unsupported account');
  } catch {
    throw new IntakeError('intake-github-identity-invalid');
  }
  const account = { identity, execute };
  const api = new GitHubWorkEventApiClient(account);
  const client = Object.assign(new GitHubWorkEventClient(account), {
    getItemContext: (
      owner: string,
      name: string,
      number: number,
      itemType: 'issue' | 'pull-request' = 'issue',
      includeRoutingMetadata = true,
      complete = false,
    ) => readItemContext(api, owner, name, number, itemType, includeRoutingMetadata, complete),
  });
  return { client, account };
}

export async function connectCodexGitHub(
  workspace: string,
  signal: AbortSignal,
  run?: SetupProcessRunner,
) {
  return (await connectCodexGitHubAccount(workspace, signal, run)).client;
}
