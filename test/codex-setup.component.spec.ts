import assert from 'node:assert/strict';
import {
  access,
  chmod,
  cp,
  readdir,
  rename,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { bindSqliteStorage } from '../agent/storage/agent-database.ts';
import { automationHash } from '../agent/automation-hash.ts';
import { codexStoragePaths } from '../agent/storage/codex-storage.ts';
import { join } from 'node:path';

import { bindCodexWorkspace } from '../agent/identity/codex-workspace-binding.ts';
import {
  CodexSetupError,
  inspectCodexSetup,
  installCodexSetup,
} from '../agent/lifecycle/codex-setup.ts';
import { AgentSystemLifecycleError } from '../core/lifecycle-registry.ts';
import {
  codexCleanupConfiguration,
  parseCleanupConfiguration,
} from '../agent/cleanup-configuration.ts';

describe('agent/codex-setup', () => {
  let root: string;
  let pluginData: string;
  let workspace: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'agent-system-codex-setup-'));
    pluginData = join(root, 'plugin-data');
    workspace = join(root, 'workspace');
    await mkdir(workspace);
  });

  afterEach(async () => {
    await rm(root, { force: true, recursive: true });
  });

  async function manifest(contents: string): Promise<void> {
    await writeFile(
      join(workspace, 'agent.yaml'),
      `schema-version: 1\nagent:\n  id: emori\n${contents}`,
    );
    const bound = await bindCodexWorkspace(pluginData, workspace);
    assert.equal(bound.status, 'bound', JSON.stringify(bound));
  }

  const dependencies = {
    baseEnvironment: { HOME: '/tmp', PATH: '/bin:/usr/bin' },
  };

  it('defaults omitted codex cleanup and preserves configured cleanup when install retires installation settings', async () => {
    assert.deepEqual(await codexCleanupConfiguration(pluginData), parseCleanupConfiguration());
    await manifest('');
    const instance = join(pluginData, 'instance');
    const settings = join(instance, 'config.json');
    await mkdir(instance, { recursive: true, mode: 0o700 });
    await writeFile(settings, '{}', { mode: 0o600 });
    assert.deepEqual(await codexCleanupConfiguration(pluginData), parseCleanupConfiguration());
    const cleanup = { graceMinutes: 17 };
    await writeFile(
      settings,
      JSON.stringify({
        storage: { backend: 'sqlite' },
        onePassword: { environmentId: 'old', variable: 'PASSWORD' },
        cleanup,
      }),
    );
    const legacy = await readFile(settings, 'utf8');
    await inspectCodexSetup(pluginData, undefined, dependencies);
    assert.equal(await readFile(settings, 'utf8'), legacy);
    await installCodexSetup(pluginData, undefined, dependencies);
    assert.deepEqual(JSON.parse(await readFile(settings, 'utf8')), {
      cleanup,
    });
    assert.deepEqual(
      await codexCleanupConfiguration(pluginData),
      parseCleanupConfiguration(cleanup),
    );
    await writeFile(settings, '{broken');
    assert.deepEqual(await codexCleanupConfiguration(pluginData), {
      status: 'blocked',
      code: 'retirement-configuration-invalid',
    });
    await chmod(settings, 0o644);
    assert.deepEqual(await codexCleanupConfiguration(pluginData), {
      status: 'blocked',
      code: 'retirement-configuration-unavailable',
    });
  });

  it('should preview a pending schedule transfer and finish it in one install', async () => {
    await manifest('');
    const deps = { ...dependencies, codexHome: join(root, 'codex') };
    const location = codexStoragePaths(pluginData),
      previous = join(root, 'prior');
    for (const chain of ['migrations', 'installation-migrations'])
      for (const name of await readdir(join(location.schemaRoot, chain)))
        if (name < '20261130020651')
          await cp(join(location.schemaRoot, chain, name), join(previous, chain, name), {
            recursive: true,
          });
    const prior = bindSqliteStorage({ ...location, schemaRoot: previous }, 'emori');
    await prior.agent.install();
    await prior.installation.install();
    const binding = { workspace, codexHome: deps.codexHome, agentId: 'emori' };
    const scope = automationHash({
      runtime: 'codex',
      workspaceDir: workspace,
      profile: deps.codexHome,
      agentId: 'emori',
    });
    const agent = new DatabaseSync(join(location.agentRoot, 'emori.sqlite'));
    const sharedPath = join(location.installationRoot, 'agent-system.sqlite');
    const shared = new DatabaseSync(sharedPath);
    try {
      agent
        .prepare('INSERT INTO automation_state(scope,data) VALUES(?,?)')
        .run(scope, JSON.stringify({ version: 1, scope, binding }));
      shared
        .prepare(
          'INSERT INTO automation_state(scope,workspace,codex_home,agent_id,data) VALUES(?,?,?,?,?)',
        )
        .run(scope, workspace, deps.codexHome, 'emori', JSON.stringify({ version: 1, scope }));
    } finally {
      agent.close();
      shared.close();
    }
    await rename(sharedPath, sharedPath + '.backup');
    const missing = await inspectCodexSetup(pluginData, undefined, deps);
    assert(
      missing.automations.findings.some((row) => row.code === 'automation-storage-source-missing'),
    );
    assert(
      missing.findings.some(
        (row) => row.status === 'blocked' && row.code === 'automation-storage-source-missing',
      ),
    );
    await assert.rejects(installCodexSetup(pluginData, undefined, deps), {
      code: 'automation-storage-source-missing',
    });
    await rename(sharedPath + '.backup', sharedPath);
    const preview = await inspectCodexSetup(pluginData, undefined, deps);
    assert.equal(preview.automations.status, 'blocked');
    assert(
      preview.automations.findings.some(
        (row) => row.code === 'automation-storage-migration-pending',
      ),
    );
    assert(preview.findings.some((row) => row.code === 'agent-system-storage-migrations-pending'));
    await installCodexSetup(pluginData, undefined, deps);
    const ready = await inspectCodexSetup(pluginData, undefined, deps);
    assert(ready.findings.some((row) => row.code === 'agent-system-storage-ready'));
    assert.equal(ready.automations.status, 'aligned');
  });

  it('should defer schema-dependent checks and preserve pins through install', async () => {
    await manifest('');
    const location = codexStoragePaths(pluginData);
    const old = join(root, 'pre-pins');
    for (const name of await readdir(join(location.schemaRoot, 'migrations'))) {
      if (name < '20261129133526')
        await cp(join(location.schemaRoot, 'migrations', name), join(old, 'migrations', name), {
          recursive: true,
        });
    }
    await bindSqliteStorage({ ...location, schemaRoot: old }, 'emori').agent.install();
    const path = join(location.agentRoot, 'emori.sqlite');
    const pin = { login: 'operator', nodeId: 'U_operator', type: 'User' };
    const db = new DatabaseSync(path);
    try {
      db.prepare('INSERT INTO github_identity_pins (scope,id,value) VALUES (?,?,?)').run(
        'fixture',
        '@operator',
        JSON.stringify(pin),
      );
    } finally {
      db.close();
    }
    const before = await readFile(path);
    const preview = await inspectCodexSetup(pluginData, undefined, dependencies);
    assert.equal(preview.intake.code, 'agent-storage-migrations-pending');
    assert(
      preview.findings.some(({ storageMigration }) =>
        storageMigration?.pending.includes('20261129133526_extract-github-identity-pins'),
      ),
    );
    assert(preview.findings.some(({ component }) => component === 'issue-pickup'));
    assert.deepEqual(await readFile(path), before);
    await installCodexSetup(pluginData, undefined, dependencies);
    const ready = await inspectCodexSetup(pluginData, undefined, dependencies);
    assert(ready.findings.some(({ code }) => code === 'agent-storage-ready'));
    assert.notEqual(ready.intake.code, preview.intake.code);
    const current = bindSqliteStorage(location, 'emori');
    assert.deepEqual(await current.agent.readIdentityPins('fixture'), { '@operator': pin });
  });

  it('should report an orphaned active registration through doctor', async () => {
    await manifest('');
    const deps = { ...dependencies, codexHome: join(root, 'codex') };
    await installCodexSetup(pluginData, undefined, deps);
    const scope = automationHash({
      runtime: 'codex',
      profile: deps.codexHome,
      workspaceDir: workspace,
      agentId: 'emori',
    });
    const db = new DatabaseSync(join(codexStoragePaths(pluginData).agentRoot, 'emori.sqlite'));
    try {
      db.prepare(
        'INSERT INTO automation_registrations(scope,id,data,removed,position) VALUES(?,?,?,0,0)',
      ).run(scope, 'orphaned-job', '{}');
      const result = await inspectCodexSetup(pluginData, undefined, deps);
      assert.equal(result.automations.status, 'blocked');
      const finding = result.findings.find((f) => f.code === 'automation-ownership-invalid');
      assert(finding?.message.includes(scope) && finding.message.includes('orphaned-job'));
    } finally {
      db.close();
    }
  });

  it('should identify the unreadable automation thread through doctor', async () => {
    await manifest('');
    const deps = { ...dependencies, codexHome: join(root, 'codex') };
    await installCodexSetup(pluginData, undefined, deps);
    const db = new DatabaseSync(join(codexStoragePaths(pluginData).agentRoot, 'emori.sqlite'));
    try {
      db.prepare('INSERT INTO automation_threads(scope,id,phase,data) VALUES(?,?,?,?)').run(
        'saved-scope',
        'saved-thread',
        'ready',
        '{}',
      );
      const result = await inspectCodexSetup(pluginData, undefined, deps);
      assert.equal(result.automations.status, 'blocked');
      const finding = result.findings.find((f) => f.code === 'automation-thread-ownership-invalid');
      assert.match(finding?.message ?? '', /scope=saved-scope, key=saved-thread/);
    } finally {
      db.close();
    }
  });

  it('should report a damaged active dispatch journal alongside the installation findings', async () => {
    await manifest('');
    const deps = { ...dependencies, codexHome: join(root, 'codex') };
    await installCodexSetup(pluginData, undefined, deps);
    const { intake } = await inspectCodexSetup(pluginData, undefined, deps);
    assert.ok(intake.scope);
    const db = new DatabaseSync(join(codexStoragePaths(pluginData).agentRoot, 'emori.sqlite'));
    try {
      db.prepare('INSERT INTO dispatch_records(scope,id,data) VALUES (?,?,?)').run(
        intake.scope,
        'item',
        '{"id":"item"}',
      );
      const inspected = await inspectCodexSetup(pluginData, undefined, deps);
      assert.equal(inspected.intake.code, 'dispatch-state-invalid');
      const storage = inspected.findings.find((f) => f.component === 'agent-storage');
      assert.equal(storage?.status, 'blocked');
      assert.ok(storage.message.includes(intake.scope));
      assert.ok(
        inspected.findings.some(
          (f) => f.component === 'agent-system-storage' && f.status === 'healthy',
        ),
      );
      await assert.rejects(
        installCodexSetup(pluginData, undefined, deps),
        /dispatch-state-invalid/,
      );
    } finally {
      db.close();
    }
  });

  it('should plan paused assignment and review workflows without github access', async () => {
    await manifest(`models:
  default: {model: openai/gpt-6-luna, effort: medium}
  low: {model: openai/gpt-6-luna, effort: medium}
  medium: {model: openai/gpt-6-luna, effort: medium}
  high: {model: openai/gpt-6-luna, effort: medium}
github:
  username: pirog
  schema-version: 3
  runtimes: [codex]
  routing: ['tanaabased/*']
  issue-assignment:
    paused: true
    allowed: [{login: pirog, node-id: U_pirog}]
  review-request:
    paused: true
    allowed: [{login: pirog, node-id: U_pirog}]
    feedback: {}
`);
    const deps = {
      ...dependencies,
      codexHome: join(root, 'codex'),
      intake: {
        connect: async () => {
          throw new Error('must not authenticate');
        },
      },
    };
    const installed = await installCodexSetup(pluginData, undefined, deps);
    assert.equal(installed.status, 'requires-native-app-sync');
    assert.equal(installed.automations.status, 'requires-fresh-inspection');
    const inspected = await inspectCodexSetup(pluginData, undefined, deps);
    assert.deepEqual(inspected.automations.conversations?.map(({ id }) => id).sort(), [
      'github-issue-assignment',
      'github-review-request',
    ]);
    assert.ok(
      !inspected.findings.some(({ code }) => code === 'github-notification-runtime-unsupported'),
    );
  });

  it('should plan supported reviews alongside independent setup and assignment scheduling', async () => {
    await manifest(`models:
  default: { model: openai/gpt-6-luna, effort: medium }
  low: { model: openai/gpt-6-luna, effort: medium }
  medium: { model: openai/gpt-6-luna, effort: medium }
  high: { model: openai/gpt-6-luna, effort: medium }
github:
  username: pirog
  schema-version: 3
  review-request:
    allowed:
      - login: pirog
        node-id: U_pirog
  runtimes: [codex]
  routing: ['tanaabased/*']
  issue-assignment:
    mode: plan
    allowed:
      - login: pirog
        node-id: U_pirog
setup-agent:
  apply: touch .setup-applied
`);
    const deps = { ...dependencies, codexHome: join(root, 'codex') };
    const inspected = await inspectCodexSetup(pluginData, undefined, deps);
    assert.ok(
      !inspected.findings.some(({ code }) => code === 'github-notification-runtime-unsupported'),
    );
    await assert.rejects(access(join(workspace, '.setup-applied')));
    const installed = await installCodexSetup(pluginData, undefined, deps);
    assert.ok(
      !installed.warnings.some(({ code }) => code === 'github-notification-runtime-unsupported'),
    );
    assert.deepEqual(inspected.automations.conversations?.map(({ id }) => id).sort(), [
      'github-issue-assignment',
      'github-review-request',
    ]);
    await access(join(workspace, '.setup-applied'));
  });

  it('should inspect and install only setup steps applicable to codex', async () => {
    await writeFile(
      join(workspace, 'setup.yaml'),
      `steps:
  - id: codex-only
    runtimes: [codex]
    apply: touch .codex-applied
  - id: openclaw-only
    runtimes: [openclaw]
    check: touch .openclaw-checked
    apply: touch .openclaw-applied
`,
    );
    await manifest(
      'setup-host:\n  check: test -f .shared-ready\n  apply: touch .shared-ready\nsetup-agent:\n  file: ./setup.yaml\n',
    );

    const inspected = await inspectCodexSetup(pluginData, undefined, dependencies);
    assert.deepEqual(
      inspected.findings
        .filter(({ component }) => component === 'setup')
        .map(({ code, status, stepId }) => ({ code, status, stepId })),
      [
        { code: 'setup-drift', status: 'drift', stepId: 'default' },
        { code: 'setup-manual', status: 'manual', stepId: 'codex-only' },
        { code: 'setup-not-applicable', status: 'skipped', stepId: 'openclaw-only' },
      ],
    );

    const installed = await installCodexSetup(pluginData, undefined, dependencies);
    assert.deepEqual(
      installed.outcomes
        .filter(({ component }) => component === 'setup')
        .map(({ code, status, stepId }) => ({ code, status, stepId })),
      [
        { code: 'setup-applied', status: 'updated', stepId: 'default' },
        { code: 'setup-applied', status: 'updated', stepId: 'codex-only' },
        { code: 'setup-not-applicable', status: 'skipped', stepId: 'openclaw-only' },
      ],
    );
    await Promise.all([
      access(join(workspace, '.shared-ready')),
      access(join(workspace, '.codex-applied')),
    ]);
    await assert.rejects(access(join(workspace, '.openclaw-checked')));
    await assert.rejects(access(join(workspace, '.openclaw-applied')));

    const repeated = await installCodexSetup(pluginData, undefined, dependencies);
    assert.equal(repeated.outcomes[0]?.code, 'setup-unchanged');
    assert.equal(repeated.outcomes[1]?.code, 'setup-applied');
  });

  it('should finish setup without reading scheduler state that needs the updated runtime', async () => {
    const codexHome = join(root, 'codex');
    const automationDirectory = join(codexHome, 'automations', 'future-format');
    await mkdir(automationDirectory, { recursive: true });
    await writeFile(join(automationDirectory, 'automation.toml'), 'unsupported saved format');
    await manifest(
      'automations: [{ id: check, schedule: every 1 hour, prompt: check }]\nsetup-agent: { apply: touch .setup-applied }\n',
    );
    const deps = { ...dependencies, codexHome };
    const installed = await installCodexSetup(pluginData, undefined, deps);
    await access(join(workspace, '.setup-applied'));
    assert.equal(installed.automations.status, 'requires-fresh-inspection');
    await assert.rejects(
      inspectCodexSetup(pluginData, undefined, deps),
      /automation-saved-invalid/u,
    );
  });

  it('should report secret-safe doctor findings without applying setup', async () => {
    await manifest(`setup:
  steps:
    - id: healthy
      check: |
        printf 'private healthy output\\n'
        exit 0
      apply: touch .healthy-applied
    - id: drift
      check: |
        printf 'private drift output\\n'
        exit 1
      apply: touch .drift-applied
    - id: blocked
      check: |
        printf 'private blocked output\\n' >&2
        exit 2
      apply: touch .blocked-applied
    - id: skipped
      runtimes: [openclaw]
      check: touch .skipped-checked
      apply: touch .skipped-applied
`);

    const inspected = await inspectCodexSetup(pluginData, undefined, dependencies);

    assert.deepEqual(
      inspected.findings
        .filter(({ component }) => component === 'setup')
        .map(({ code, status, stepId }) => ({ code, status, stepId })),
      [
        { code: 'setup-healthy', status: 'healthy', stepId: 'healthy' },
        { code: 'setup-drift', status: 'drift', stepId: 'drift' },
        { code: 'setup-blocked', status: 'blocked', stepId: 'blocked' },
        { code: 'setup-not-applicable', status: 'skipped', stepId: 'skipped' },
      ],
    );
    assert.doesNotMatch(JSON.stringify(inspected), /private (?:healthy|drift|blocked) output/u);
    await Promise.all(
      [
        '.healthy-applied',
        '.drift-applied',
        '.blocked-applied',
        '.skipped-checked',
        '.skipped-applied',
      ].map((path) => assert.rejects(access(join(workspace, path)))),
    );
  });

  it('should wire runner debug diagnostics to the standalone adapter stderr boundary', async () => {
    await manifest(`setup:
  check: 'true'
  apply: 'true'
`);
    const diagnostics: string[] = [];

    const inspected = await inspectCodexSetup(pluginData, undefined, {
      baseEnvironment: { ...dependencies.baseEnvironment, RUNNER_DEBUG: '1' },
      writeDebug: (value) => diagnostics.push(value),
      runCommandWithTimeout: async (_argv, options) => {
        assert.equal(options.env.RUNNER_DEBUG, '1');
        return {
          code: 0,
          killed: false,
          signal: null,
          stdout: 'debug: private stdout\n',
          stderr: 'error: private stderr\ndebug: visible setup diagnostic\n',
          termination: 'exit',
        };
      },
    });

    assert.equal(
      inspected.findings.find((item) => item.component === 'setup')?.code,
      'setup-healthy',
    );
    assert.deepEqual(diagnostics, ['debug: visible setup diagnostic\n']);
  });

  it('should stop on the first failure while preserving earlier effects', async () => {
    await manifest(`setup:
  steps:
    - id: first
      apply: touch .first
    - id: failure
      apply: exit 2
    - id: never
      apply: touch .never
`);

    await assert.rejects(
      installCodexSetup(pluginData, undefined, dependencies),
      (error: unknown) => {
        assert.ok(error instanceof AgentSystemLifecycleError);
        assert.equal(error.code, 'setup-apply-failed');
        assert.equal(error.stepId, 'failure');
        return true;
      },
    );
    await access(join(workspace, '.first'));
    await assert.rejects(access(join(workspace, '.never')));
  });

  it('should reject missing bindings and stale manifests', async () => {
    await assert.rejects(inspectCodexSetup(pluginData), (error: unknown) => {
      assert.ok(error instanceof CodexSetupError);
      assert.equal(error.code, 'codex-workspace-unbound');
      return true;
    });

    await manifest(`setup:
  steps:
    - id: mutate
      check: exit 1
      apply: printf '\\n' >> agent.yaml
`);
    await assert.rejects(
      installCodexSetup(pluginData, undefined, dependencies),
      (error: unknown) => {
        assert.ok(error instanceof CodexSetupError);
        assert.equal(error.code, 'codex-setup-stale');
        return true;
      },
    );
    assert.match(await readFile(join(workspace, 'agent.yaml'), 'utf8'), /\n\n$/u);

    await writeFile(
      join(workspace, 'setup.yaml'),
      "check: exit 1\napply: printf '\\n' >> setup.yaml\n",
    );
    await manifest('setup:\n  file: ./setup.yaml\n');
    await assert.rejects(
      installCodexSetup(pluginData, undefined, dependencies),
      (error: unknown) => {
        assert.ok(error instanceof CodexSetupError);
        assert.equal(error.code, 'codex-setup-stale');
        return true;
      },
    );
    assert.match(await readFile(join(workspace, 'setup.yaml'), 'utf8'), /\n\n$/u);
  });
});
