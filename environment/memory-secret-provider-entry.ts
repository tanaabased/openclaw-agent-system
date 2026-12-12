import type { OpenClawConfig } from 'openclaw/plugin-sdk/config-contracts';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import JSON5 from 'json5';

import { configuredAgentValue } from '../core/configured-agents.ts';
import createCredentialStores from '../credentials/registry.ts';
import OpCredentialService from '../credentials/op-service.ts';
import AgentManifestService from '../manifest/service.ts';
import AgentEnvironmentService from './service.ts';
import OpEnvironmentService from './op-service.ts';
import resolveMemorySecretProviderRequest, {
  parseMemorySecretProviderRequest,
} from './memory-secret-provider.ts';

const maximumInputBytes = 1024 * 1024;

async function readInput(): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += value.byteLength;
    if (bytes > maximumInputBytes) throw new Error('Secret-provider input is too large.');
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// A manifest exec provider runs under plain Node, outside the plugin loader.
// Use the host reader when installed; never retry an SDK configuration failure
// against raw input. An isolated package only needs explicit workspace paths.
async function readProviderConfig(): Promise<OpenClawConfig> {
  try {
    import.meta.resolve('openclaw/plugin-sdk/runtime-config-snapshot');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ERR_MODULE_NOT_FOUND'))
      throw error;
    return readStandaloneConfig();
  }
  const sdk = await import('openclaw/plugin-sdk/runtime-config-snapshot');
  await sdk.captureRuntimeConfigAsyncReader()();
  return sdk.readRuntimeConfig() as OpenClawConfig;
}

async function readStandaloneConfig(): Promise<OpenClawConfig> {
  const state = process.env.OPENCLAW_STATE_DIR || join(homedir(), '.openclaw');
  const path = process.env.OPENCLAW_CONFIG_PATH || join(state, 'openclaw.json');
  if (!isAbsolute(path)) throw new Error('Expected an absolute OpenClaw config path.');
  return JSON5.parse<OpenClawConfig>(await readFile(path, 'utf8'), (key, value) => {
    if (key === '$include') throw new Error('Config includes require the OpenClaw reader.');
    return value;
  });
}

const quietLogger = { debug() {}, error() {}, info() {}, warn() {} };
try {
  const request = parseMemorySecretProviderRequest(await readInput());
  const config = await readProviderConfig();
  const manifestService = new AgentManifestService({
    getConfig: () => config,
    logger: quietLogger,
    parseSessionAgentId: () => undefined,
    resolveAgentWorkspaceDir(config, agentId) {
      const workspaceDir = configuredAgentValue(
        config as unknown as OpenClawConfig,
        agentId,
      )?.workspace?.trim();
      if (!workspaceDir || !isAbsolute(workspaceDir) || workspaceDir.includes('${'))
        throw new Error('The configured agent workspace is unavailable.');
      return workspaceDir;
    },
  });
  const credentialService = new OpCredentialService({
    hostEnvironment: process.env,
    stores: createCredentialStores({
      ...(process.getuid?.() === undefined ? {} : { currentUid: process.getuid!() }),
      environment: process.env,
      platform: process.platform,
    }),
  });
  const environmentService = new AgentEnvironmentService({
    hostEnvironment: process.env,
    logger: quietLogger,
    manifestService,
    opEnvironmentService: new OpEnvironmentService({
      credentialService,
      integrationVersion: 'agent-system-memory',
    }),
  });

  const result = await resolveMemorySecretProviderRequest(request, {
    async resolveBinding(agentId, binding) {
      const loaded = await environmentService.loadForAgentId(agentId, 'service');
      if (
        loaded.status !== 'loaded' ||
        loaded.manifest.memory?.search.provider !== 'openai' ||
        loaded.manifest.memory.search.apiKey !== binding
      ) {
        return;
      }
      return loaded.environment.values[binding];
    },
  });
  process.stdout.write(JSON.stringify(result));
} catch {
  process.exitCode = 1;
}
