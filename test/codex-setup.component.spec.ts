import assert from 'node:assert/strict';
import { access, chmod, rename, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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

  it('should refuse to recreate missing installation storage while a codex schedule has an owner', async () => {
    await manifest('');
    const deps = { ...dependencies, codexHome: join(root, 'codex') };
    const location = codexStoragePaths(pluginData);
    const bound = bindSqliteStorage(location, 'emori');
    await bound.agent.install();
    await bound.installation.install();
    const scope = automationHash({
      runtime: 'codex',
      workspaceDir: workspace,
      profile: deps.codexHome,
      agentId: 'emori',
    });
    const path = join(location.agentRoot, 'emori.sqlite');
    const sharedPath = join(location.installationRoot, 'agent-system.sqlite');
    {
      using agent = new DatabaseSync(path);
      agent
        .prepare(
          'INSERT INTO automation_state(scope,workspace,codex_home,agent_id,data) VALUES(?,?,?,?,?)',
        )
        .run(scope, workspace, deps.codexHome, 'emori', JSON.stringify({ version: 1, scope }));
    }

    await rename(sharedPath, sharedPath + '.backup');
    const missing = await inspectCodexSetup(pluginData, undefined, deps);
    assert.equal(missing.automations.status, 'blocked');
    assert.ok(missing.findings.some(({ code }) => code === 'automation-storage-source-missing'));
    await assert.rejects(installCodexSetup(pluginData, undefined, deps), {
      code: 'automation-storage-source-missing',
    });
    await assert.rejects(access(sharedPath), { code: 'ENOENT' });
    await rename(sharedPath + '.backup', sharedPath);
    await installCodexSetup(pluginData, undefined, deps);
    const ready = await inspectCodexSetup(pluginData, undefined, deps);
    assert(ready.findings.some((row) => row.code === 'agent-system-storage-ready'));
    assert.equal(ready.automations.status, 'aligned');
    assert.equal((await bound.agent.listScheduleOwners())[0]?.scope, scope);
  });

  it('should report an unrecognized storage journal without reopening it for pickup', async () => {
    await manifest('');
    const location = codexStoragePaths(pluginData);
    const { agent, installation } = bindSqliteStorage(location, 'emori');
    await agent.install();
    await installation.install();
    const file = join(location.agentRoot, 'emori.sqlite');
    {
      using db = new DatabaseSync(file);
      db.prepare('UPDATE __drizzle_migrations SET name = ?').run('unpackaged');
    }
    const before = await readFile(file);
    const result = await inspectCodexSetup(pluginData, undefined, dependencies);
    const code = 'agent-storage-unknown-migration';
    assert.equal(result.intake.code, code);
    assert.equal(result.automations.status, 'blocked');
    const storage = result.findings.find(({ component }) => component === 'agent-storage');
    assert.equal(storage?.code, code);
    assert.match(storage.message, /UPGRADING\.md#sqlite-v1/u);
    assert.ok(
      result.findings.some(
        (finding) => finding.component === 'issue-pickup' && finding.code === code,
      ),
    );
    assert.ok(result.findings.some(({ code }) => code === 'agent-system-storage-ready'));
    assert.deepEqual(await readFile(file), before);
  });

  it('should check shared and other agent journals before initializing the bound agent or running workspace setup', async () => {
    await manifest('setup-agent: { apply: touch .applied }\n');
    const location = codexStoragePaths(pluginData);
    const other = bindSqliteStorage(location, 'other');
    await other.agent.install();
    await other.installation.install();
    const boundPath = join(location.agentRoot, 'emori.sqlite');

    for (const [path, code] of [
      [
        join(location.installationRoot, 'agent-system.sqlite'),
        'agent-system-storage-unknown-migration',
      ],
      [join(location.agentRoot, 'other.sqlite'), 'agent-storage-unknown-migration'],
    ] as const) {
      using db = new DatabaseSync(path);
      db.prepare('INSERT INTO __drizzle_migrations (name, hash) VALUES (?, ?)').run(
        'unpackaged',
        'future',
      );
      await assert.rejects(installCodexSetup(pluginData, undefined, dependencies), { code });
      await assert.rejects(access(join(workspace, '.applied')), { code: 'ENOENT' });
      await assert.rejects(access(boundPath), { code: 'ENOENT' });
      assert.equal(
        db.prepare('DELETE FROM __drizzle_migrations WHERE name = ?').run('unpackaged').changes,
        1,
      );
    }
    await installCodexSetup(pluginData, undefined, dependencies);
    const bound = bindSqliteStorage(location, 'emori');
    assert.equal((await bound.agent.inspect()).status, 'healthy');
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
    const setup = repeated.outcomes.filter(({ component }) => component === 'setup');
    assert.equal(setup[0]?.code, 'setup-unchanged');
    assert.equal(setup[1]?.code, 'setup-applied');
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
        assert.deepEqual(
          error.progress?.outcomes.map(({ status }) => status),
          ['created', 'created', 'updated'],
        );
        return true;
      },
    );
    await access(join(workspace, '.first'));
    await assert.rejects(access(join(workspace, '.never')));
  });

  it('should keep setup progress when a later launcher step fails', async () => {
    await manifest('setup-agent: { apply: touch .applied }\n');
    await writeFile(join(pluginData, 'declared-bin'), 'occupied');
    await assert.rejects(installCodexSetup(pluginData, undefined, dependencies), (error) => {
      assert.ok(error instanceof AgentSystemLifecycleError);
      assert.equal(error.code, 'install-failed');
      assert.ok(error.progress?.outcomes.some(({ code }) => code === 'setup-applied'));
      return true;
    });
    await access(join(workspace, '.applied'));
    const { findings } = await inspectCodexSetup(pluginData, undefined, dependencies);
    const blocked = findings.find(({ component }) => component === 'declared-tools');
    assert.equal(blocked?.status, 'blocked');
    assert.ok(blocked.message.includes(join(pluginData, 'declared-bin')));
    assert.ok(findings.some(({ code }) => code === 'agent-storage-ready'));
    assert.equal(await readFile(join(pluginData, 'declared-bin'), 'utf8'), 'occupied');
  });

  it('should reject missing bindings and stale manifests', async () => {
    await assert.rejects(inspectCodexSetup(pluginData), (error: unknown) => {
      assert.ok(error instanceof CodexSetupError);
      assert.equal(error.code, 'codex-workspace-unbound');
      return true;
    });

    await manifest(`setup:
  steps:
    - id: first
      apply: touch .first
    - id: mutate
      check: exit 1
      apply: printf '\\n' >> agent.yaml
`);
    await assert.rejects(
      installCodexSetup(pluginData, undefined, dependencies),
      (error: unknown) => {
        assert.ok(error instanceof AgentSystemLifecycleError);
        assert.equal(error.code, 'codex-setup-stale');
        assert.equal(error.stepId, 'mutate');
        assert.deepEqual(
          error.progress?.outcomes
            .filter(({ component }) => component === 'setup')
            .map(({ stepId }) => stepId),
          ['first'],
        );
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
        assert.ok(error instanceof AgentSystemLifecycleError);
        assert.equal(error.code, 'codex-setup-stale');
        return true;
      },
    );
    assert.match(await readFile(join(workspace, 'setup.yaml'), 'utf8'), /\n\n$/u);
  });
});
