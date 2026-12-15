import assert from 'node:assert/strict';
import { resolveConfigPath, resolveStateDir } from 'openclaw/plugin-sdk/state-paths';

const { GITHUB_ACTIONS, RUNNER_ENVIRONMENT, HOME, OPENCLAW_STATE_DIR, OPENCLAW_CONFIG_PATH } =
  process.env;

assert.ok(
  GITHUB_ACTIONS === 'true' && RUNNER_ENVIRONMENT === 'github-hosted' && HOME,
  'Expected disposable GitHub-hosted runner',
);

// resolve independently of overrides before changing default runner state.
const state = resolveStateDir({ HOME });
assert.equal(OPENCLAW_STATE_DIR, state, 'Expected default runner state');
assert.equal(
  OPENCLAW_CONFIG_PATH,
  resolveConfigPath({ HOME }, state),
  'Expected default runner config',
);
