import { spawnSync } from 'node:child_process';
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
