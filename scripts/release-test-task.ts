import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { clawHubSourceMaps, withoutClawHubSourceMapReference } from './clawhub-fallback.ts';
import validateClawHubReport from './clawhub-validation.ts';

interface CodexPluginManifest {
  description?: string;
  name?: string;
  skills?: string;
  version?: string;
}

interface PackageMetadata {
  dependencies?: Record<string, string>;
  description?: string;
  name?: string;
  optionalDependencies?: Record<string, string>;
  version?: string;
  openclaw?: {
    agentSystem?: { codexPlugin?: string };
    extensions?: string[];
  };
}

interface PackResult {
  filename?: string;
  files?: Array<{ path: string }>;
}

interface PluginManifest {
  id?: string;
  secretProviderIntegrations?: Record<string, Record<string, unknown>>;
  skills?: string[];
  version?: string;
}

interface RunOptions {
  env?: NodeJS.ProcessEnv;
  input?: string;
  cwd?: string;
}

interface RunResult {
  stdout: string;
  output: string;
}

let attemptedChecks = 0;
let passedChecks = 0;

async function check<T>(label: string, action: () => T | Promise<T>): Promise<T> {
  const checkNumber = ++attemptedChecks;
  try {
    const result = await action();
    passedChecks += 1;
    process.stdout.write(`ok ${checkNumber} - ${label}\n`);
    return result;
  } catch (error) {
    process.stderr.write(`not ok ${checkNumber} - ${label}\n`);
    throw error;
  }
}

async function run(command: string, args: string[], options: RunOptions = {}): Promise<RunResult> {
  const child = spawn(command, args, {
    env: options.env ?? process.env,
    cwd: options.cwd,
    stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
  let output = '';
  const stdout: Buffer[] = [];
  child.stdout!.on('data', (chunk: Buffer) => {
    stdout.push(chunk);
    output += chunk.toString();
  });
  child.stderr!.on('data', (chunk: Buffer) => (output += chunk.toString()));
  if (options.input !== undefined) child.stdin!.end(options.input);
  const code = await new Promise<number>((resolveExit, reject) => {
    child.once('error', reject);
    child.once('close', (exitCode) => resolveExit(exitCode ?? 1));
  });

  if (code !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed (${code})\n${output}`);
  }

  return { output, stdout: Buffer.concat(stdout).toString() };
}

const temporaryRoot = await mkdtemp(join(tmpdir(), 'openclaw-agent-system-package-'));
const suppliedArchivePath = process.env.AGENT_SYSTEM_PACKAGE?.trim();
const withoutSourceMaps = process.env.AGENT_SYSTEM_PACKAGE_WITHOUT_SOURCE_MAPS === 'true';
assert.ok(!withoutSourceMaps || suppliedArchivePath, 'fallback checks require a supplied archive');
const environment = {
  ...process.env,
  npm_config_cache: join(temporaryRoot, 'npm-cache'),
};

try {
  // supplied archives must match the checkout already built and validated by the caller.
  if (!suppliedArchivePath) {
    await check('build the plugin runtime', () => run('bun', ['run', 'build']));
    await check('validate plugin metadata', () => run('bun', ['run', 'plugin:check']));
  }

  const { archivePath, packageResult } = await check(
    suppliedArchivePath
      ? 'inspect the supplied npm package archive'
      : 'create the npm package archive',
    async () => {
      if (suppliedArchivePath) {
        const archivePath = resolve(suppliedArchivePath);
        await access(archivePath);
        assert.match(archivePath, /\.tgz$/);
        const inspected = await run(
          'npm',
          ['pack', archivePath, '--dry-run', '--ignore-scripts', '--json', '--silent', '--offline'],
          { env: environment },
        );
        const result = Object.values(
          JSON.parse(inspected.output) as PackResult[] | Record<string, PackResult>,
        )[0];
        if (!result?.filename) throw new Error('npm pack did not inspect the supplied archive');
        return { archivePath, packageResult: result };
      }

      const packed = await run(
        'npm',
        [
          'pack',
          './dist',
          '--ignore-scripts',
          '--json',
          '--silent',
          '--pack-destination',
          temporaryRoot,
        ],
        { env: environment },
      );
      const result = Object.values(
        JSON.parse(packed.output) as PackResult[] | Record<string, PackResult>,
      )[0];
      if (!result?.filename) throw new Error('npm pack did not report an archive');
      assert.match(result.filename, /\.tgz$/);
      const path = join(temporaryRoot, result.filename);
      await access(path);
      return { archivePath: path, packageResult: result };
    },
  );

  const packedPaths = new Set(packageResult.files?.map(({ path }) => path));
  const requiredArtifactPaths = [
    '.codex-plugin/plugin.json',
    'package.json',
    'openclaw.plugin.json',
    'index.js',
    'manifest.js',
    'types/manifest/public.d.ts',
    'memory-secret-provider-entry.js',
    'codex/codex-runtime.js',
    'codex/agent-system.cjs',
    'codex/op-sdk-core.cjs',
    'codex/core_bg.wasm',
    'codex/keyring.darwin-arm64.node',
    'codex/keyring.darwin-x64.node',
    'hooks/hooks.json',
    'agent/automations/automation-report.schema.json',
    'bin/agent-system-ssh',
    'bin/agent-system-ssh-keygen',
    'bin/agent-system-ssh-signing-key',
    'bin/agent-system-gh',
    'bin/agent-system-git',
    'bin/agent-system-tool',
    'bin/agent-system-worktree',
    'bin/git',
    'bin/gh',
    'bin/gog',
    'bin/agent-system-gog',
    'channels/github/CLI.md',
    'channels/github/CONFIG.md',
    'channels/github/PRESENTATION.md',
    'skills/git-cli/SKILL.md',
    'skills/git-cli/agents/openai.yaml',
    'skills/github-cli/SKILL.md',
    'skills/github-cli/agents/openai.yaml',
    'skills/google-cli/SKILL.md',
    'skills/google-cli/agents/openai.yaml',
    'skills/google-cli/assets/icon-small.svg',
    'skills/google-cli/assets/icon-large.svg',
    'tools/google/README.md',
    'skills/task-update/SKILL.md',
    'skills/task-update/agents/openai.yaml',
    'tools/install/README.md',
    'tools/doctor/README.md',
    'skills/task-implementation/SKILL.md',
    'skills/task-implementation/agents/openai.yaml',
    'skills/task-implementation/assets/icon-small.svg',
    'skills/task-implementation/assets/icon-large.svg',
    'skills/doctor/SKILL.md',
    'skills/doctor/agents/openai.yaml',
    'skills/install/SKILL.md',
    'skills/install/agents/openai.yaml',
    'assets/icon.png',
    'assets/git-icon-large.svg',
    'assets/github-icon-large.svg',
    'README.md',
    'API.md',
    'MANIFEST.md',
    'CLI.md',
    'CONFIG.md',
    'DEVELOPMENT.md',
    'DOCUMENTATION.md',
    'CODEX.md',
    'CHANGELOG.md',
    'LICENSE',
  ];
  await check('include required package files', () => {
    for (const path of clawHubSourceMaps) {
      assert.equal(packedPaths.has(path), !withoutSourceMaps, `unexpected source map: ${path}`);
    }
    for (const path of requiredArtifactPaths) {
      assert.equal(packedPaths.has(path), true, `packed plugin is missing ${path}`);
    }
  });
  await check('exclude repository-only files', () => {
    for (const path of [
      'index.ts',

      'AGENTS.md',
      '.github/OPTIMIZATION.md',
      'examples/os-install/README.md',
      'scripts/openclaw-aimock',
      'scripts/aimock-server.ts',
      'test/encode.spec.ts',
    ]) {
      assert.equal(packedPaths.has(path), false, `packed plugin must exclude ${path}`);
    }
  });

  const packageRoot = await check('extract the npm package archive', async () => {
    const unpackedRoot = join(temporaryRoot, 'plugin with spaces');
    await mkdir(unpackedRoot);
    await run('tar', ['-xzf', archivePath, '-C', unpackedRoot]);
    return join(unpackedRoot, 'package');
  });

  await check('match package and plugin metadata', async () => {
    const [packageContents, manifestContents, codexManifestContents] = await Promise.all([
      readFile(join(packageRoot, 'package.json'), 'utf8'),
      readFile(join(packageRoot, 'openclaw.plugin.json'), 'utf8'),
      readFile(join(packageRoot, '.codex-plugin', 'plugin.json'), 'utf8'),
    ]);
    const packageMetadata = JSON.parse(packageContents) as PackageMetadata;
    const manifest = JSON.parse(manifestContents) as PluginManifest;
    const codexManifest = JSON.parse(codexManifestContents) as CodexPluginManifest;
    assert.equal(packageMetadata.name, '@tanaab/openclaw-agent-system');
    assert.equal(packageMetadata.dependencies, undefined);
    assert.equal(packageMetadata.optionalDependencies, undefined);
    assert.deepEqual(packageMetadata.openclaw?.agentSystem, {
      codexPlugin: '@openclaw/codex@2026.12.10',
      codexPluginBefore: [
        { hostVersion: '2026.12.1', spec: '@openclaw/codex@2026.11.12' },
        { hostVersion: '2026.12.8', spec: '@openclaw/codex@2026.12.1' },
        { hostVersion: '2026.12.9', spec: '@openclaw/codex@2026.12.8' },
        { hostVersion: '2026.12.10', spec: '@openclaw/codex@2026.12.9' },
      ],
    });
    assert.equal(packageMetadata.dependencies?.['@openclaw/codex'], undefined);
    assert.equal(packageMetadata.optionalDependencies?.['@openclaw/codex'], undefined);
    assert.equal(packageMetadata.version, manifest.version);
    assert.equal(packageMetadata.version, codexManifest.version);
    assert.equal(manifest.id, 'agent-system');
    assert.deepEqual(manifest.skills, ['./skills']);
    assert.equal(codexManifest.name, 'agent-system');
    assert.equal(codexManifest.description, packageMetadata.description);
    assert.equal(codexManifest.skills, './skills/');
    assert.deepEqual(manifest.secretProviderIntegrations?.environment, {
      providerAlias: 'agent-system-environment',
      displayName: 'Agent System environment',
      description:
        'Resolves one manifest-authorized agent environment binding for built-in memory search.',
      source: 'exec',
      command: '${node}',
      args: ['./memory-secret-provider-entry.js'],
      timeoutMs: 90_000,
      noOutputTimeoutMs: 90_000,
      maxOutputBytes: 1_048_576,
      jsonOnly: true,
      passEnv: [
        'DBUS_SESSION_BUS_ADDRESS',
        'HOME',
        'OPENAI_API_KEY',
        'OPENCLAW_CONFIG_PATH',
        'OPENCLAW_STATE_DIR',
        'XDG_CONFIG_HOME',
        'XDG_RUNTIME_DIR',
      ],
    });
    assert.deepEqual(packageMetadata.openclaw?.extensions, ['./index.js']);
  });

  await check('type-check a manifest consumer without checkout dependencies', async () => {
    const consumer = join(temporaryRoot, 'consumer');
    const scope = join(consumer, 'node_modules', '@tanaab');
    await mkdir(scope, { recursive: true });
    await symlink(packageRoot, join(scope, 'openclaw-agent-system'), 'dir');
    await writeFile(
      join(consumer, 'manifest.mts'),
      `import { loadManifest, type AgentManifest } from '@tanaab/openclaw-agent-system/manifest';
const result = await loadManifest({workspaceDir: '.'});
export function id(manifest: AgentManifest): string {return manifest.agent.id;}
`,
    );
    await writeFile(
      join(consumer, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          module: 'NodeNext',
          strict: true,
          types: ['node'],
          typeRoots: [resolve('node_modules/@types')],
          noEmit: true,
          skipLibCheck: false,
        },
        files: ['manifest.mts'],
      }),
    );
    await run(process.execPath, [resolve('node_modules/typescript/bin/tsc'), '-p', consumer]);
  });

  await check('ship discoverable Codex skills', async () => {
    const skillsRoot = join(packageRoot, 'skills');
    const skillDirectories = (await readdir(skillsRoot, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map(({ name }) => name);
    assert.notEqual(skillDirectories.length, 0, 'Codex plugin must ship at least one skill');
    for (const name of skillDirectories) {
      await access(join(skillsRoot, name, 'SKILL.md'));
      await access(join(skillsRoot, name, 'agents', 'openai.yaml'));
    }
  });

  await check('ship a valid canonical OpenClaw plugin icon', async () => {
    const icon = await readFile(join(packageRoot, 'assets', 'icon.png'));
    assert.deepEqual([...icon.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    assert.equal(icon.subarray(12, 16).toString('ascii'), 'IHDR');
    const width = icon.readUInt32BE(16);
    const height = icon.readUInt32BE(20);
    assert.equal(width, height, 'plugin icon must be square');
    assert.ok(width >= 16, 'plugin icon must remain usable at 16 px');
  });

  await check('resolve only the configured memory binding without a host SDK', async () => {
    const home = join(temporaryRoot, 'memory-home');
    await mkdir(home);
    const config = join(home, 'openclaw.json');
    await writeFile(
      config,
      JSON.stringify({ agents: { entries: { example: { workspace: home } } } }),
    );
    await writeFile(
      join(home, 'agent.yaml'),
      [
        'schema-version: 1',
        'agent: { id: example }',
        'memory: { search: { provider: openai, api-key: EMBEDDINGS_KEY } }',
        'environment: { set: { EMBEDDINGS_KEY: synthetic-value, OTHER: unrelated } }',
      ].join('\n'),
    );
    const allowed = 'agents/example/environment/EMBEDDINGS_KEY';
    const denied = 'agents/example/environment/OTHER';
    const { stdout } = await run(
      process.execPath,
      [join(packageRoot, 'memory-secret-provider-entry.js')],
      {
        cwd: home,
        env: { HOME: home, OPENCLAW_STATE_DIR: home, OPENCLAW_CONFIG_PATH: config },
        input: JSON.stringify({
          protocolVersion: 1,
          provider: 'agent-system-environment',
          ids: [allowed, denied],
        }),
      },
    );
    assert.deepEqual(JSON.parse(stdout), {
      protocolVersion: 1,
      values: { [allowed]: 'synthetic-value' },
      errors: { [denied]: { code: 'NOT_FOUND' } },
    });
  });

  await check('ship the built Agent System plugin entry', async () => {
    const [localEntry, packedEntry] = await Promise.all([
      readFile(join(process.cwd(), 'dist', 'index.js')),
      readFile(join(packageRoot, 'index.js')),
    ]);
    assert.deepEqual(
      packedEntry,
      withoutSourceMaps ? withoutClawHubSourceMapReference('index.js', localEntry) : localEntry,
    );

    // supply only the host peer; the extracted plugin must resolve its own runtime.
    const peers = join(temporaryRoot, 'node_modules');
    await mkdir(peers);
    await symlink(resolve('node_modules/openclaw'), join(peers, 'openclaw'), 'dir');
    const manifestApi = await import(pathToFileURL(join(packageRoot, 'manifest.js')).href);
    assert.equal(typeof manifestApi.loadManifest, 'function');
    const entryUrl = pathToFileURL(join(packageRoot, 'index.js'));
    const builtModule = (await import(entryUrl.href)) as {
      default?: { id?: string; name?: string; register?: unknown };
    };
    assert.equal(builtModule.default?.id, 'agent-system');
    assert.equal(builtModule.default?.name, 'Agent System');
    assert.equal(typeof builtModule.default?.register, 'function');
  });

  await check('ship the built Agent System memory secret provider entry', async () => {
    const [localEntry, packedEntry] = await Promise.all([
      readFile(join(process.cwd(), 'dist', 'memory-secret-provider-entry.js')),
      readFile(join(packageRoot, 'memory-secret-provider-entry.js')),
    ]);
    assert.deepEqual(
      packedEntry,
      withoutSourceMaps
        ? withoutClawHubSourceMapReference('memory-secret-provider-entry.js', localEntry)
        : localEntry,
    );
  });

  await check('ship an executable Codex session hook', async () => {
    const hooks = JSON.parse(await readFile(join(packageRoot, 'hooks', 'hooks.json'), 'utf8')) as {
      hooks: { SessionStart: Array<{ hooks: Array<{ command: string }> }> };
    };
    const command = hooks.hooks.SessionStart[0]?.hooks[0]?.command;
    assert.ok(command, 'the packaged session hook must declare its command');
    const result = await run('/bin/sh', ['-c', command], {
      env: {
        ...environment,
        PLUGIN_DATA: join(temporaryRoot, 'codex-plugin-data'),
        PLUGIN_ROOT: packageRoot,
      },
      input: `${JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup' })}\n`,
    });
    const response = JSON.parse(result.output) as {
      hookSpecificOutput?: { additionalContext?: string; hookEventName?: string };
    };
    assert.equal(response.hookSpecificOutput?.hookEventName, 'SessionStart');
    assert.match(response.hookSpecificOutput?.additionalContext ?? '', /"status": "unbound"/u);
  });

  await check(
    'ship a permission hook that leaves unrelated requests to native approval',
    async () => {
      const hooks = JSON.parse(await readFile(join(packageRoot, 'hooks/hooks.json'), 'utf8'));
      const command = hooks.hooks.PermissionRequest[0].hooks[0].command;
      const result = await run('/bin/sh', ['-c', command], {
        env: {
          ...environment,
          PLUGIN_DATA: join(temporaryRoot, 'permission-data'),
          PLUGIN_ROOT: packageRoot,
        },
        input:
          JSON.stringify({
            hook_event_name: 'PermissionRequest',
            tool_name: 'Bash',
            session_id: 'fixture',
            turn_id: 'fixture-turn',
            cwd: temporaryRoot,
            tool_input: { command: 'git push', description: 'approved by operator' },
          }) + '\n',
      });
      assert.deepEqual(JSON.parse(result.output), {});
    },
  );

  await check('run the installed shell launcher across a Codex plugin upgrade', async () => {
    // keep the extensionless launcher from inheriting the checkout's module type under a local TMPDIR.
    await writeFile(join(temporaryRoot, 'package.json'), '{}');
    const home = join(temporaryRoot, 'cli profile');
    const bin = join(temporaryRoot, 'user-bin');
    const cache = join(home, 'plugins/cache/local/agent-system');
    const manifest = JSON.parse(
      await readFile(join(packageRoot, '.codex-plugin/plugin.json'), 'utf8'),
    );
    await mkdir(cache, { recursive: true });
    await mkdir(bin, { mode: 0o700 });
    // Codex owns the installed inventory. Use two revisions to exercise the packed
    // launcher without accessing a real operator profile or running the desktop app.
    const inventory = join(home, 'inventory.json');
    await writeFile(
      join(bin, 'codex'),
      '#!/bin/sh\n[ "$*" = "plugin list --json" ] || exit 1\ncat "$CODEX_HOME/inventory.json"\n',
      { mode: 0o755 },
    );
    async function select(version: string) {
      await writeFile(
        inventory,
        JSON.stringify({
          installed: [
            {
              name: 'agent-system',
              marketplaceName: 'local',
              version,
              installed: true,
              enabled: true,
            },
          ],
        }),
      );
    }
    await symlink(packageRoot, join(cache, manifest.version), 'dir');
    await select(manifest.version);
    const options = {
      env: {
        ...environment,
        HOME: home,
        CODEX_HOME: home,
        PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
      },
      cwd: temporaryRoot,
    };
    const metadata = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'));
    const packaged = join(packageRoot, metadata.bin['agent-system']);
    const cli = join(bin, 'agent-system');
    const workspace = join(home, 'workspace');
    await mkdir(workspace);
    await writeFile(join(workspace, 'agent.yaml'), 'schema-version: 1\nagent: {id: example}\n');
    const bind = ['binding', 'bind', '--workspace', workspace, '--confirm', '--json'];
    const npmBin = join(temporaryRoot, 'npm-exec', 'node_modules', '.bin');
    await mkdir(npmBin, { recursive: true });
    await symlink(packaged, join(npmBin, 'agent-system'));
    const installation = await run(process.execPath, [packaged, ...bind], {
      ...options,
      env: { ...options.env, PATH: npmBin + ':' + options.env.PATH },
    });
    assert.equal(JSON.parse(installation.output).launcher.path, cli);
    assert.equal((await run(cli, ['--version'], options)).output.trim(), manifest.version);
    const binding = await run(cli, ['binding', 'inspect', '--json'], options);
    assert.equal(JSON.parse(binding.output).status, 'bound');
    assert.equal(
      JSON.parse(binding.output).path,
      join(home, 'plugins/data/agent-system-local/workspace-binding.json'),
    );

    const conflict = join(home, 'other-bin');
    await mkdir(conflict, { mode: 0o700 });
    const unrelated = join(conflict, 'agent-system');
    await writeFile(unrelated, '#!/bin/sh\nexit 9\n', { mode: 0o755 });
    const collided = JSON.parse(
      (await run(cli, [...bind, '--destination', conflict], options)).output,
    );
    assert.equal(collided.status, 'bound');
    assert.equal(collided.launcher.code, 'launcher-install-failed');
    assert.equal(await readFile(unrelated, 'utf8'), '#!/bin/sh\nexit 9\n');

    await rm(cli);
    const runtime = join(packageRoot, 'codex/codex-runtime.js');
    const data = join(home, 'plugins/data/agent-system-local');
    const inspect = async (invocation = options) =>
      JSON.parse(
        (
          await run(
            process.execPath,
            [runtime, 'setup', 'inspect', '--plugin-data', data],
            invocation,
          )
        ).output,
      );
    const finding = (
      report: { findings: { code: string; status: string; message: string }[] },
      code: string,
    ) => report.findings.find((entry) => entry.code === code);
    assert.ok(
      (await inspect()).findings.some(
        (finding: { code: string }) => finding.code === 'launcher-unverified',
      ),
    );
    await assert.rejects(access(cli));
    await run(
      process.execPath,
      [
        runtime,
        'binding',
        'bind',
        '--plugin-data',
        data,
        '--workspace',
        workspace,
        '--confirm',
        '--launcher',
      ],
      options,
    );
    assert.ok(
      (await inspect()).findings.some(
        (finding: { code: string }) => finding.code === 'launcher-ready',
      ),
    );
    const shadowed = {
      ...options,
      env: { ...options.env, PATH: conflict + ':' + options.env.PATH },
    };
    const shadowedGui = await inspect(shadowed);
    assert.equal(finding(shadowedGui, 'launcher-ready')?.message, cli);
    assert.equal(finding(shadowedGui, 'terminal-launcher-not-checked')?.status, 'skipped');
    assert.equal(await readFile(unrelated, 'utf8'), '#!/bin/sh\nexit 9\n');
    await chmod(cli, 0o600);
    const repaired = JSON.parse((await run(process.execPath, [packaged, ...bind], options)).output);
    assert.equal(repaired.launcher.code, 'launcher-ready');
    assert.deepEqual(repaired.binding, JSON.parse(binding.output).binding);

    const bindingPath = join(data, 'workspace-binding.json');
    const legacyBinding = JSON.parse(await readFile(bindingPath, 'utf8'));
    assert.deepEqual(Object.keys(legacyBinding).sort(), [
      'credentialScope',
      'schemaVersion',
      'workspaceDir',
    ]);
    const databasePath = join(data, 'instance', 'agent-system.sqlite');
    using database = new DatabaseSync(databasePath);
    assert.equal(
      database.prepare("SELECT name FROM sqlite_schema WHERE name='__drizzle_migrations'").get(),
      undefined,
    );
    const savedLauncher = () => database.prepare('SELECT path, sha256 FROM codex_launchers').get()!;
    assert.equal(savedLauncher().path, cli);
    database.exec('DELETE FROM codex_launchers');
    assert.equal(finding(await inspect(), 'launcher-ready')?.message, cli);

    const customBin = join(temporaryRoot, 'custom launcher bin');
    await mkdir(customBin, { mode: 0o700 });
    const custom = join(customBin, 'agent-system');
    const relocated = JSON.parse(
      (await run(cli, [...bind, '--destination', customBin], options)).output,
    );
    assert.equal(relocated.launcher.path, custom);
    assert.equal(savedLauncher().path, custom);
    assert.deepEqual(JSON.parse(await readFile(bindingPath, 'utf8')), legacyBinding);
    const guiReport = await inspect();
    assert.equal(finding(guiReport, 'launcher-ready')?.message, custom);
    assert.equal(finding(guiReport, 'launcher-off-path')?.status, 'skipped');
    assert.equal(finding(guiReport, 'terminal-launcher-not-checked')?.status, 'skipped');
    await chmod(custom, 0o600);
    assert.equal(finding(await inspect(), 'launcher-unusable')?.status, 'drift');
    const repairedCustom = JSON.parse((await run(cli, bind, options)).output);
    assert.equal(repairedCustom.launcher.path, custom);
    assert.equal(savedLauncher().path, custom);
    assert.deepEqual(JSON.parse(await readFile(bindingPath, 'utf8')), legacyBinding);
    assert.equal(finding(await inspect(), 'launcher-ready')?.message, custom);
    await run(cli, [...bind, '--destination', bin], options);

    // Exercise the installed command and generated shim together, including host PATH
    // lookup when the shim has the same name as its target.
    const declaration = [
      'schema-version: 1',
      'agent: {id: example}',
      'environment: {set: {SELECTED: fixture, PRIVATE: unrelated}}',
      'tools: {site-cli: {executable: site-cli, environment: [SELECTED]}}',
    ].join('\n');
    const manifestPath = join(workspace, 'agent.yaml');
    await writeFile(manifestPath, declaration);
    await writeFile(
      join(bin, 'site-cli'),
      [
        '#!/bin/sh',
        'test "$SELECTED" = fixture && test -z "$PRIVATE" || exit 8',
        'printf "%s\\n" "$@"',
      ].join('\n'),
      { mode: 0o755 },
    );
    const shimDirectory = join(data, 'declared-bin');
    const shim = join(shimDirectory, 'site-cli');
    assert.ok(
      (await inspect()).findings.some(
        (finding: { code: string }) => finding.code === 'declared-shims-drift',
      ),
    );
    await assert.rejects(access(shim));
    const beforeInstall = savedLauncher();
    assert.equal(beforeInstall.path, cli);
    assert.equal(
      beforeInstall.sha256,
      createHash('sha256')
        .update(await readFile(cli))
        .digest('hex'),
    );
    await run(cli, ['install', '--non-interactive', '--json'], options);
    assert.deepEqual(
      database.prepare('SELECT launcher_path AS path, sha256 FROM codex_launchers').get(),
      beforeInstall,
    );
    assert.deepEqual(
      database
        .prepare('SELECT name FROM __drizzle_migrations ORDER BY id')
        .all()
        .map((row) => row.name),
      (await readdir(join(packageRoot, 'agent/storage/installation-migrations'))).sort(),
    );
    const terminalDoctor = async (invocation: typeof options) =>
      JSON.parse((await run(cli, ['doctor', '--json'], invocation)).output);
    const terminalReport = await terminalDoctor(options);
    assert.equal(terminalReport.status, 'healthy');
    assert.equal(finding(terminalReport, 'terminal-launcher-ready')?.message, cli);
    const terminalShadowed = await terminalDoctor(shadowed);
    assert.equal(terminalShadowed.status, 'healthy');
    assert.ok(finding(terminalShadowed, 'launcher-shadowed')?.message.includes(unrelated));

    const dependencyBin = join(temporaryRoot, 'dependency-bin');
    await mkdir(dependencyBin);
    await symlink(join(bin, 'codex'), join(dependencyBin, 'codex'));
    const terminalMissing = await terminalDoctor({
      ...options,
      env: {
        ...options.env,
        PATH: [dependencyBin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
      },
    });
    assert.equal(terminalMissing.status, 'healthy');
    assert.equal(finding(terminalMissing, 'terminal-launcher-missing')?.status, 'warning');

    const shell = {
      ...options,
      env: {
        ...options.env,
        PATH: shimDirectory + ':' + options.env.PATH,
        CODEX_HOME: join(home, 'other-profile'),
      },
    };
    for (const cwd of [workspace, temporaryRoot]) {
      for (const executable of ['site-cli', shim]) {
        assert.equal(
          (await run(executable, ['--help', '--', 'two words', ''], { ...shell, cwd })).output,
          '--help\n--\ntwo words\n\n',
        );
      }
    }
    await writeFile(manifestPath, 'schema-version: 1\nagent: {id: example}\n');
    await assert.rejects(run(shim, [], shell), /declared tool is unavailable/iu);
    await run(cli, ['install', '--non-interactive', '--json'], options);
    await assert.rejects(access(shim));
    await writeFile(manifestPath, declaration);
    await run(cli, ['install', '--non-interactive', '--json'], options);

    const upgraded = join(cache, 'next-version');
    await mkdir(join(upgraded, '.codex-plugin'), { recursive: true });
    await writeFile(
      join(upgraded, '.codex-plugin/plugin.json'),
      JSON.stringify({ name: 'agent-system', version: 'next-version' }),
    );
    await mkdir(join(upgraded, 'codex'), { recursive: true });
    await writeFile(join(upgraded, 'codex/codex-runtime.js'), "console.log('upgraded');");
    await select('next-version');
    await rm(join(cache, manifest.version));
    assert.equal((await run(cli, ['--version'], options)).output.trim(), 'upgraded');
    assert.equal((await run(shim, ['unchanged-shim'], shell)).output.trim(), 'upgraded');
  });

  await check(
    'resolve routing from packaged codex profiles without an openclaw gateway',
    async () => {
      const runtime = join(packageRoot, 'codex', 'codex-runtime.js');
      const pluginData = join(temporaryRoot, 'routing-data');
      const workspace = join(temporaryRoot, 'routing-workspace');
      await mkdir(workspace);
      const manifest =
        'schema-version: 1\nagent:\n  id: routing-package\nmodels:\n  default: {model: openai/package-default, effort: high}\n';
      await writeFile(join(workspace, 'agent.yaml'), manifest);
      await run(process.execPath, [
        runtime,
        'binding',
        'bind',
        '--plugin-data',
        pluginData,
        '--workspace',
        workspace,
        '--confirm',
      ]);
      const resolveRouting = async (input: unknown) =>
        JSON.parse(
          (
            await run(process.execPath, [runtime, 'model-routing', '--plugin-data', pluginData], {
              input: JSON.stringify(input),
            })
          ).output,
        );
      const inspected = await resolveRouting({ action: 'inspect' });
      assert.equal(inspected.profiles.default.model, 'package-default');
      const input = {
        action: 'resolve',
        context: 'Insufficient scope.',
        assessment: { complexity: 'unset', reason: 'No work tier is defensible.' },
        fallback: 'default',
      };
      const result = await resolveRouting(input);
      assert.equal(result.status, 'unresolved');
      assert.deepEqual(result.candidate, inspected.profiles.default);
      assert.equal(result.application, 'not-requested');
      assert.match(inspected.reportGuidance, /## 🧠 MODEL ROUTING/);
      const overridden = await resolveRouting({
        ...input,
        overrides: { model: 'manual', effort: 'low' },
      });
      assert.equal(overridden.candidate.model, 'manual');
      assert.equal(overridden.candidate.thinking, 'low');
      await assert.rejects(
        resolveRouting({ ...input, overrides: { model: 'anthropic/other' } }),
        /codex-model-provider-unsupported/,
      );
      assert.equal(await readFile(join(workspace, 'agent.yaml'), 'utf8'), manifest);
    },
  );

  await check('ship a confirmed Codex workspace binding interface', async () => {
    const runtime = join(packageRoot, 'codex', 'codex-runtime.js');
    const pluginData = join(temporaryRoot, 'codex-binding-data');
    const workspace = join(temporaryRoot, 'codex-binding-workspace');
    await mkdir(workspace);
    await writeFile(
      join(workspace, 'agent.yaml'),
      'schema-version: 1\nagent:\n  id: package-test\n',
    );
    const binding = (...args: string[]) => run(process.execPath, [runtime, 'binding', ...args]);

    const preview = JSON.parse((await binding('preview', '--workspace', workspace)).output) as {
      manifest?: { agentId?: string };
      status?: string;
    };
    assert.equal(preview.status, 'ready');
    assert.equal(preview.manifest?.agentId, 'package-test');
    await assert.rejects(
      binding('bind', '--plugin-data', pluginData, '--workspace', workspace),
      /binding changes require --confirm/u,
    );

    const bound = JSON.parse(
      (await binding('bind', '--plugin-data', pluginData, '--workspace', workspace, '--confirm'))
        .output,
    ) as { status?: string };
    assert.equal(bound.status, 'bound');
    const inspected = JSON.parse(
      (await binding('inspect', '--plugin-data', pluginData)).output,
    ) as { binding?: { workspaceDir?: string }; status?: string };
    assert.equal(inspected.status, 'bound');
    assert.equal(inspected.binding?.workspaceDir, await realpath(workspace));

    const unbound = JSON.parse(
      (await binding('unbind', '--plugin-data', pluginData, '--confirm')).output,
    ) as { status?: string };
    assert.equal(unbound.status, 'unbound');

    const inactiveWorkspace = join(temporaryRoot, 'codex-binding-inactive-workspace');
    await mkdir(inactiveWorkspace);
    await binding('preview', '--workspace', inactiveWorkspace);
    const confirmationRequired = JSON.parse(
      (
        await binding(
          'bind',
          '--plugin-data',
          pluginData,
          '--workspace',
          inactiveWorkspace,
          '--confirm',
        )
      ).output,
    ) as { status?: string };
    assert.equal(confirmationRequired.status, 'confirmation-required');
    const inactiveBound = JSON.parse(
      (
        await binding(
          'bind',
          '--plugin-data',
          pluginData,
          '--workspace',
          inactiveWorkspace,
          '--confirm',
          '--allow-inactive',
        )
      ).output,
    ) as { status?: string };
    assert.equal(inactiveBound.status, 'bound');
  });

  await check('ship the Codex runtime-aware setup interface', async () => {
    const runtime = join(packageRoot, 'codex', 'codex-runtime.js');
    const pluginData = join(temporaryRoot, 'codex-setup-data');
    const workspace = join(temporaryRoot, 'codex-setup-workspace');
    await mkdir(workspace);
    await writeFile(
      join(workspace, 'agent.yaml'),
      [
        'schema-version: 1',
        'agent:',
        '  id: package-test',
        'setup:',
        '  steps:',
        '    - id: shared',
        '      check: test -f .codex-installed',
        '      apply: touch .codex-installed',
        '    - id: openclaw-only',
        '      runtimes: [openclaw]',
        '      apply: touch .openclaw-installed',
        '',
      ].join('\n'),
    );
    await run(process.execPath, [
      runtime,
      'binding',
      'bind',
      '--plugin-data',
      pluginData,
      '--workspace',
      workspace,
      '--confirm',
    ]);
    const config = join(temporaryRoot, 'codex-setup-config.json');
    await writeFile(config, '{}');
    const setup = (...args: string[]) =>
      run(process.execPath, [runtime, 'setup', ...args], {
        env: { ...process.env, OPENCLAW_CONFIG_PATH: config },
      });
    const setupInspection = JSON.parse(
      (await setup('inspect', '--plugin-data', pluginData)).output,
    ) as { findings?: Array<{ component?: string; code?: string; stepId?: string }> };
    assert.deepEqual(
      setupInspection.findings
        ?.filter(
          ({ component }) =>
            !['shell-launcher', 'shell-launcher-path', 'terminal-launcher'].includes(
              component ?? '',
            ),
        )
        .map(({ code, stepId }) => ({ code, stepId })),
      [
        { code: 'setup-drift', stepId: 'shared' },
        { code: 'setup-not-applicable', stepId: 'openclaw-only' },
        { code: 'agent-storage-missing', stepId: undefined },
        { code: 'agent-system-storage-missing', stepId: undefined },
        { code: 'instance-identity-missing', stepId: undefined },
      ],
    );
    const setupInstalled = JSON.parse(
      (await setup('install', '--plugin-data', pluginData)).output,
    ) as { outcomes?: Array<{ code?: string; stepId?: string }> };
    assert.deepEqual(
      setupInstalled.outcomes?.map(({ code, stepId }) => ({ code, stepId })),
      [
        { code: 'agent-storage-ready', stepId: undefined },
        { code: 'agent-system-storage-ready', stepId: undefined },
        { code: 'setup-applied', stepId: 'shared' },
        { code: 'setup-not-applicable', stepId: 'openclaw-only' },
        { code: 'instance-identity-ready', stepId: undefined },
      ],
    );
    const store = join(pluginData, 'agent-system-storage');
    const database = new DatabaseSync(join(store, 'package-test.sqlite'), { readOnly: true });
    try {
      assert.equal(
        database.prepare('SELECT count(*) AS count FROM dispatch_records').get()?.count,
        0,
      );
    } finally {
      database.close();
    }
    const shared = new DatabaseSync(join(pluginData, 'instance', 'agent-system.sqlite'), {
      readOnly: true,
    });
    try {
      assert.equal(
        shared.prepare('SELECT count(*) AS count FROM installation_identity').get()?.count,
        1,
      );
      assert.equal(
        shared.prepare('SELECT count(*) AS count FROM assignment_claims').get()?.count,
        0,
      );
    } finally {
      shared.close();
    }
    await access(join(workspace, '.codex-installed'));
    await assert.rejects(access(join(workspace, '.openclaw-installed')));
  });

  await check('ship an executable Agent System gh command', async () => {
    const commandPath = join(packageRoot, 'bin', 'gh');
    await access(commandPath);
    const result = await run(commandPath, ['--agent-system']);
    assert.equal(result.output, 'agent-system\n');
  });

  await check('ship an executable Agent System git command', async () => {
    const commandPath = join(packageRoot, 'bin', 'git');
    await access(commandPath);
    const result = await run(commandPath, ['--agent-system']);
    assert.equal(result.output, 'agent-system\n');
  });

  await check('ship the reusable Agent System tool launcher', async () => {
    const commandPath = join(packageRoot, 'bin', 'agent-system-tool');
    await access(commandPath);
    const result = await run(commandPath, ['git', '--agent-system']);
    assert.equal(result.output, 'agent-system\n');
  });

  await check('ship executable strict managed tool launchers', async () => {
    for (const name of [
      'agent-system-gh',
      'agent-system-gog',
      'agent-system-git',
      'agent-system-worktree',
    ]) {
      const commandPath = join(packageRoot, 'bin', name);
      await access(commandPath);
      const result = await run(commandPath, ['--agent-system']);
      assert.equal(result.output, 'agent-system\n');
    }
  });

  await check('ship an executable Agent System ssh launcher', async () => {
    const commandPath = join(packageRoot, 'bin', 'agent-system-ssh');
    await access(commandPath);
    await run(commandPath, ['github.com'], {
      env: {
        ...environment,
        AGENT_SYSTEM_SSH_CONFIG: '/dev/null',
        AGENT_SYSTEM_SSH_EXECUTABLE: '/usr/bin/true',
      },
    });
  });

  await check('ship an executable Agent System ssh signing-key helper', async () => {
    const commandPath = join(packageRoot, 'bin', 'agent-system-ssh-signing-key');
    await access(commandPath);
    const result = await run(commandPath, [], {
      env: {
        ...environment,
        AGENT_SYSTEM_SSH_ADD_EXECUTABLE: '/bin/echo',
        AGENT_SYSTEM_SSH_SIGNING_SOCKET: '/tmp/agent-system-signing.sock',
      },
    });
    assert.equal(result.output, 'key::-L\n');
  });

  await check('ship an executable Agent System ssh-keygen helper', async () => {
    const commandPath = join(packageRoot, 'bin', 'agent-system-ssh-keygen');
    await access(commandPath);
    await run(commandPath, ['-Y', 'verify'], {
      env: {
        ...environment,
        AGENT_SYSTEM_SSH_KEYGEN_EXECUTABLE: '/usr/bin/true',
        AGENT_SYSTEM_SSH_SIGNING_SOCKET: '/tmp/agent-system-signing.sock',
      },
    });
  });

  await check(
    'pass ClawHub package validation with only justified compatibility warnings',
    async () => {
      const clawHubReports = join(temporaryRoot, 'clawhub-reports');
      const clawHubResult = await run('clawhub', [
        'package',
        'validate',
        packageRoot,
        '--openclaw',
        resolve('node_modules/openclaw'),
        '--out',
        clawHubReports,
      ]);
      const clawHubValidation = JSON.parse(
        await readFile(join(clawHubReports, 'plugin-inspector-report.json'), 'utf8'),
      );
      const clawHubOutput = clawHubResult.output.trim();
      process.stderr.write(`${clawHubOutput}\n`);
      const sdkRoot = resolve('node_modules/openclaw');
      const sdk = JSON.parse(await readFile(join(sdkRoot, 'package.json'), 'utf8')) as {
        version: string;
      };
      validateClawHubReport(clawHubValidation, { path: sdkRoot, version: sdk.version });
    },
  );
} catch (error) {
  process.stderr.write(
    `release package checks: failed (${passedChecks}/${attemptedChecks} passed)\n`,
  );
  throw error;
} finally {
  await rm(temporaryRoot, { recursive: true, force: true });
}

process.stdout.write(`release package checks: ok (${passedChecks} passed)\n`);
