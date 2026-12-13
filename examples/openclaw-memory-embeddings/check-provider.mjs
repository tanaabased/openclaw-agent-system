import { spawnSync } from 'node:child_process';
import {
  captureRuntimeConfigAsyncReader,
  readRuntimeConfig,
} from 'openclaw/plugin-sdk/runtime-config-snapshot';
import { resolveSecretRefValues } from 'openclaw/plugin-sdk/secret-ref-runtime';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.argv[2];
const manifest = JSON.parse(readFileSync(join(root, 'openclaw.plugin.json'), 'utf8'));
const provider = manifest.secretProviderIntegrations.environment;
const id = 'agents/memory-embeddings/environment/EMBEDDINGS_API_KEY';
const result = spawnSync(process.execPath, [join(root, provider.args[0])], {
  cwd: root,
  env: {
    HOME: process.env.HOME,
    OPENCLAW_STATE_DIR: process.env.OPENCLAW_STATE_DIR,
    OPENCLAW_CONFIG_PATH: process.env.OPENCLAW_CONFIG_PATH,
  },
  encoding: 'utf8',
  input: JSON.stringify({ protocolVersion: 1, provider: provider.providerAlias, ids: [id] }),
  timeout: provider.timeoutMs,
});
let outcome = 'process failed';
if (result.status === 0) {
  try {
    const response = JSON.parse(result.stdout);
    outcome = response.values?.[id] === 'synthetic-memory-credential' ? 'resolved' : 'not resolved';
  } catch {
    outcome = 'invalid response';
  }
}
process.stderr.write(
  `Installed memory helper: ${outcome}; exit=${result.status}; signal=${result.signal}\n`,
);

// Compare the saved reference and the host resolver without printing provider data.
let stage = 'read config';
try {
  await captureRuntimeConfigAsyncReader()();
  const config = readRuntimeConfig();
  const ref = config.agents?.entries?.['memory-embeddings']?.memory?.search?.remote?.apiKey;
  const entry = config.secrets?.providers?.[provider.providerAlias];
  const matches =
    ref?.source === 'exec' && ref.provider === provider.providerAlias && ref.id === id;
  process.stderr.write(
    `Memory reference matches: ${matches}; plugin integration: ${Boolean(entry?.pluginIntegration)}\n`,
  );
  if (matches) {
    stage = 'resolve reference';
    const values = await resolveSecretRefValues([ref], { config });
    process.stderr.write(
      `SDK resolved expected binding: ${[...values.values()][0] === 'synthetic-memory-credential'}\n`,
    );
  }
} catch (error) {
  const reason = [
    'not installed',
    'not enabled',
    'not found',
    'not trusted',
    'permissions',
    'timeout',
    'exit code',
    'not allowed',
    'invalid',
    'missing',
  ].find((token) => String(error).toLowerCase().includes(token));
  process.stderr.write(`Memory SDK failure: ${stage}; reason=${reason ?? 'unclassified'}\n`);
}
