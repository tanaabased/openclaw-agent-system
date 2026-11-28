import { credentialSource } from './operator-contract.ts';
import { presentCredential } from './credential-output.ts';
import presentCliCommand from './presentation.ts';
import loadCommandManifest from './load-command-manifest.ts';
import type AgentManifestService from '../manifest/service.ts';
import type OpCredentialInput from '../credentials/op-input.ts';
import type OpCredentialManager from '../credentials/op-manager.ts';
import {
  type CliOutput,
  type CliStyles,
  writeCliError,
  writeCliDiagnosticNotices,
  writeCliJson,
} from './output.ts';
import { formatDiagnostic } from '../core/logger.ts';

export interface SetCredentialsAgentSystemOptions {
  agentId?: string;
  credential: string;
  credentialInput: Pick<OpCredentialInput, 'read'>;
  credentialManager: Pick<OpCredentialManager, 'set'>;
  json?: boolean;
  fromEnvironment: boolean;
  fromStdin: boolean;
  manifestService: Pick<AgentManifestService, 'loadForAgentId' | 'loadForCommandDirectory'>;
  output: CliOutput;
  setExitCode(code: number): void;
  storeId?: string;
  styles?: CliStyles;
  workspaceDir: string;
}

/** Validate and persist an OP service-account token from one explicit or interactive source. */
async function setCredentialsAgentSystem(options: SetCredentialsAgentSystemOptions): Promise<void> {
  let source: ReturnType<typeof credentialSource>;
  try {
    source = credentialSource(options.credential, options.fromEnvironment, options.fromStdin);
  } catch (error) {
    const message = (error as Error).message;
    if (options.json) writeCliJson(options.output, { status: 'blocked', message });
    writeCliError(options.output, message, options);
    options.setExitCode(1);
    return;
  }
  const loaded = await loadCommandManifest(options);
  if (!loaded) return;
  const input = await options.credentialInput.read(source);
  if (input.status === 'invalid') {
    if (options.json) writeCliJson(options.output, input);
    writeCliError(
      options.output,
      formatDiagnostic({ code: input.code, component: 'credentials', message: input.message }),
      options,
    );
    options.setExitCode(1);
    return;
  }

  const result = await options.credentialManager.set(loaded.manifest, input.token, options.storeId);
  if (result.gatewayInvalidation === 'pending') {
    writeCliDiagnosticNotices(options, [
      {
        severity: 'warning',
        message:
          'credentials: Gateway invalidation is pending. Run openclaw agent-system credentials cache flush after Gateway access is restored; the store mutation will not be replayed.',
      },
    ]);
  }
  if (result.status === 'invalid') {
    if (options.json) writeCliJson(options.output, result);
    writeCliError(
      options.output,
      formatDiagnostic({ code: result.code, component: 'credentials', message: result.message }),
      options,
    );
    options.setExitCode(1);
    return;
  }
  presentCredential(
    options,
    result,
    {
      style: result.status === 'stored' ? 'action' : 'status',
      value: `op for ${result.agentId} ${result.status}`,
    },
    input.source,
    result.storeId,
    {
      label: 'gateway cache',
      style:
        result.gatewayInvalidation === 'pending'
          ? 'warning'
          : result.gatewayInvalidation === 'confirmed'
            ? 'status'
            : 'field',
      value: result.gatewayInvalidation
        ? `invalidation ${result.gatewayInvalidation}`
        : 'invalidation not required',
    },
  );
}

export default presentCliCommand(setCredentialsAgentSystem);
