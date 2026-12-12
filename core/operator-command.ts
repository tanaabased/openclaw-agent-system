import { realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/plugin-entry';
import {
  type default as AgentCommandAuthority,
  type AgentCommandBinding,
  agentCommandAuthorityEnvironmentName,
  agentCommandCapabilityEnvironmentName,
} from '../agent/command-authority.ts';
import type AgentManifestService from '../manifest/service.ts';

const method = 'agent-system.command.bind';
const scope = 'operator.admin';

interface Target {
  agentId: string;
  workspace: string;
  directory: string;
  state: string;
  packageDir: string;
}

type RequestBinding = (
  target: Target,
  signal?: AbortSignal,
) => Promise<Record<string, string> | undefined>;

// This RPC only negotiates a local socket. Never send arguments, stdin or tool output over it.
const requestBinding: RequestBinding = async (target, signal) => {
  const { callGatewayFromCli, isImplicitLocalGatewayTargetFromCli, isGatewayTransportError } =
    await import('openclaw/plugin-sdk/gateway-runtime');
  if (!(await isImplicitLocalGatewayTargetFromCli({}))) return;
  try {
    const result = await callGatewayFromCli(method, { timeout: '2000' }, target, {
      progress: false,
      scopes: [scope],
      signal,
    });
    if (result.binding === undefined) return;
    if (!result.binding || typeof result.binding !== 'object') throw new Error('Invalid binding.');
    const values = result.binding as Record<string, unknown>;
    const issuer = values[agentCommandAuthorityEnvironmentName];
    const token = values[agentCommandCapabilityEnvironmentName];
    if (typeof issuer !== 'string' || typeof token !== 'string')
      throw new Error('Invalid binding.');
    return {
      [agentCommandAuthorityEnvironmentName]: issuer,
      [agentCommandCapabilityEnvironmentName]: token,
    };
  } catch (error) {
    signal?.throwIfAborted();
    if (isGatewayTransportError(error)) return;
    throw error;
  }
};

interface Installation {
  state: string;
  packageDir: string;
}

export function registerOperatorCommand(
  api: Pick<OpenClawPluginApi, 'registerGatewayMethod'>,
  authority: Pick<AgentCommandAuthority, 'issueOperator'>,
  installation: Installation,
) {
  api.registerGatewayMethod(
    method,
    ({ client, params, respond }) => {
      if (
        !client ||
        client.invalidated ||
        client.connect.role !== 'operator' ||
        !client.connect.scopes?.includes(scope) ||
        typeof params.agentId !== 'string' ||
        typeof params.directory !== 'string' ||
        !isAbsolute(params.directory) ||
        typeof params.workspace !== 'string' ||
        !isAbsolute(params.workspace) ||
        Object.keys(params).some(
          (key) => !['state', 'packageDir', 'agentId', 'directory', 'workspace'].includes(key),
        )
      ) {
        respond(false, undefined, {
          code: 'INVALID_REQUEST',
          message: 'Invalid operator binding request.',
        });
        return;
      }
      if (params.state !== installation.state || params.packageDir !== installation.packageDir) {
        respond(true, {});
        return;
      }
      respond(true, {
        binding: authority.issueOperator(params.agentId, params.directory, params.workspace),
      });
    },
    { scope },
  );
}

export function operatorCommandResolver(
  authority: Pick<AgentCommandAuthority, 'resolve'>,
  manifestService: Pick<AgentManifestService, 'loadForAgentId' | 'loadForCommandDirectory'>,
  installation: Installation,
  request: RequestBinding = requestBinding,
) {
  return async (
    cwd: string,
    agentId?: string,
    signal?: AbortSignal,
  ): Promise<AgentCommandBinding | undefined> => {
    const loaded = agentId
      ? await manifestService.loadForAgentId(agentId, 'cli')
      : await manifestService.loadForCommandDirectory(cwd, 'cli');
    if (loaded.status !== 'loaded') return;
    const directory = await realpath(cwd);
    const workspace = await realpath(loaded.scope.workspaceDir);
    // An explicit operator may run outside the workspace. Keep the original local cwd rules.
    if (agentId && directory !== workspace) return;
    const target = { ...installation, agentId: loaded.manifest.agent.id, directory, workspace };
    const environment = await request(target, signal);
    signal?.throwIfAborted();
    if (!environment) return;
    const binding = await authority.resolve(environment, directory);
    if (
      !binding?.executeCommand ||
      binding.agentId !== target.agentId ||
      binding.workingDirectory !== directory ||
      binding.admittedWorkingDirectories[0] !== workspace
    )
      throw new Error('Invalid operator binding.');
    return binding;
  };
}
