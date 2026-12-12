import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import runAgentSystemTool from '../cli/tool.ts';
import { execFile, execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, readdir, rm, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import AgentCommandAuthority from '../agent/command-authority.ts';
import { createGatewayToolExecutor } from '../agent/execute-bound-tool.ts';
import BoundCommandService from '../agent/bound-command-service.ts';
import SetupCommandService, {
  type SetupCommandServiceDependencies,
} from '../agent/lifecycle/setup-command-service.ts';
import AgentSystemToolRegistry from '../api/registry.ts';
import AgentSystemToolRuntime from '../api/runtime.ts';
import type { AgentSystemCliRunRequest } from '../api/types.ts';
import type { AgentManifestLoadResult } from '../manifest/service.ts';
import { normalizeAgentSetup, type AgentSetupCommand } from '../manifest/setup-schema.ts';
import { createGitHubTool } from '../tools/github/tool.ts';
import { createGitTool } from '../tools/git/tool.ts';
import automationLifecycleCommand from '../cli/automation-lifecycle.ts';

const projectDir = dirname(dirname(fileURLToPath(import.meta.url)));
const childFixture = join(projectDir, 'test', 'setup-command-child.ts');
const quote = (value: string) => `'${value.replace(/'/gu, "'\\''")}'`;
type HostRunner = SetupCommandServiceDependencies['runCommandWithTimeout'];
const success = {
  code: 0,
  killed: false,
  signal: null,
  stdout: '',
  stderr: '',
  termination: 'exit' as const,
};

describe('agent/setup-command-service', function () {
  this.timeout(30_000);
  let childJavascript: string;
  let root: string;
  let workspaceDir: string;
  let otherWorkspace: string;
  let hostBin: string;
  let authorityRoot: string;
  let loaded: Extract<AgentManifestLoadResult, { status: 'loaded' }>;
  let environmentCalls: string[];
  let requests: AgentSystemCliRunRequest[];
  let childEnvironments: NodeJS.ProcessEnv[];
  let credentials: Record<string, string>;
  let dependencies: SetupCommandServiceDependencies;
  let sshDisposals: number;
  let configurationStatus: 'ready' | 'missing' | 'drift';
  let configurationRepairs: number;

  before(async () => {
    childJavascript = join(projectDir, 'test', `.setup-command-child-${process.pid}.mjs`);
    // The fixture stays one directory below the root, just like api/host-command.ts.
    execFileSync(
      'bun',
      [
        'build',
        childFixture,
        '--target=node',
        '--packages=external',
        `--outfile=${childJavascript}`,
      ],
      { cwd: projectDir, stdio: 'pipe' },
    );
  });

  after(async () => {
    if (childJavascript) await rm(childJavascript, { force: true });
  });

  beforeEach(async () => {
    root = await realpath(await mkdtemp('/tmp/setup-binding-'));
    workspaceDir = join(root, 'emori');
    otherWorkspace = join(root, 'other');
    hostBin = join(root, 'bin');
    authorityRoot = join(root, 'authority');
    await Promise.all([workspaceDir, otherWorkspace, hostBin].map((path) => mkdir(path)));
    await mkdir(join(workspaceDir, 'repo'));
    await writeFile(
      join(hostBin, 'openclaw'),
      `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(childJavascript)} ${quote(authorityRoot)} "$@"\n`,
      { mode: 0o700 },
    );
    loaded = {
      status: 'loaded',
      scope: { agentId: 'emori', workspaceDir },
      path: join(workspaceDir, 'agent.yaml'),
      digest: 'test',
      diagnostics: [],
      validationChecks: [],
      manifest: {
        schemaVersion: 1,
        agent: { id: 'emori', name: 'Emori', email: 'emori@example.invalid' },
        git: {
          ssh: { privateKeys: [{ fromEnvironment: 'EMORI_SSH_KEY' }] },
          worktrees: {
            repositories: { local: { missing: join(root, 'missing-repository') } },
          },
        },
        github: { username: 'emori', token: 'EMORI_TOKEN', policy: { releases: 'deny' } },
      },
    };
    environmentCalls = [];
    requests = [];
    childEnvironments = [];
    credentials = {
      EMORI_TOKEN: 'agent-private-token',
      EMORI_SSH_KEY: 'agent-private-key-fixture',
    };
    sshDisposals = 0;
    configurationStatus = 'ready';
    configurationRepairs = 0;
    const manifestService = {
      async loadForAgentId(id: string): Promise<AgentManifestLoadResult> {
        return id === 'emori' ? loaded : { status: 'unresolved', diagnostics: [] };
      },
      async loadForCommandDirectory(cwd: string): Promise<AgentManifestLoadResult> {
        return cwd === otherWorkspace
          ? { ...loaded, manifest: { ...loaded.manifest, agent: { id: 'other' } } }
          : { status: 'unmanaged', scope: { workspaceDir: cwd }, diagnostics: [] };
      },
    };
    const toolRegistry = new AgentSystemToolRegistry([
      createGitTool({
        sshResourceService: {
          async acquire(request, scope) {
            assert.deepEqual(request.authentication?.privateKeys, [
              { fromEnvironment: 'EMORI_SSH_KEY' },
            ]);
            assert.equal(scope.resolveEnvironment('EMORI_SSH_KEY'), 'agent-private-key-fixture');
            assert.ok(scope.signal);
            return {
              environment: { GIT_SSH_COMMAND: 'fixture-agent-ssh' },
              sensitiveValues: ['agent-private-key-fixture'],
              async dispose() {
                sshDisposals++;
              },
            };
          },
        },
      }),
      createGitHubTool({
        fetchIdentity: async () => Response.json({ login: 'emori', node_id: 'U_emori' }),
        configStore: {
          configDirectory: (agentId) => join(root, agentId, 'gh-config'),
          async inspect(agentId) {
            return { configDir: join(root, agentId, 'gh-config'), status: configurationStatus };
          },
          async reconcile(agentId) {
            configurationRepairs++;
            return { configDir: join(root, agentId, 'gh-config'), status: 'unchanged' };
          },
        },
      }),
    ]);
    const toolRuntime = new AgentSystemToolRuntime({
      baseEnvironment: { PATH: hostBin, GH_TOKEN: 'operator-private-token' },
      resolveExecutable: async (name) => join(hostBin, name),
      manifestService,
      environmentService: {
        async loadForAgentId(id) {
          environmentCalls.push(id);
          return { ...loaded, environment: { values: credentials, variables: [] } };
        },
      },
      logger: { info() {}, error() {} },
      async runCli(request) {
        requests.push(request);
        return {
          exitCode: 0,
          stdout:
            request.executable === 'git'
              ? 'agent-private-key-fixture\n'
              : request.argv[1] === 'user'
                ? request.argv.includes('--jq')
                  ? 'emori\n'
                  : JSON.stringify({ login: 'emori', node_id: 'U_emori' })
                : 'agent-private-token\n',
          stderr: '',
          timedOut: false,
          truncated: false,
        };
      },
    });
    const runCommandWithTimeout: HostRunner = async (argv, options) => {
      assert.ok(typeof options === 'object');
      childEnvironments.push(options.env ?? {});
      return new Promise((resolveResult, reject) => {
        const child = execFile(
          argv[0]!,
          argv.slice(1),
          {
            cwd: options.cwd,
            env: options.env,
            timeout: options.timeoutMs,
            encoding: 'utf8',
            maxBuffer: 65_536,
            ...(options.signal ? { signal: options.signal } : {}),
          },
          (error, stdout, stderr) => {
            if (error && typeof error.code !== 'number') {
              reject(error);
              return;
            }
            resolveResult({
              ...success,
              code: typeof error?.code === 'number' ? error.code : 0,
              stdout,
              stderr,
            });
          },
        );
        child.stdin?.end(options.input ?? '');
      });
    };
    dependencies = {
      authorityRoot,
      baseEnvironment: {
        PATH: [hostBin, '/bin', '/usr/bin'].join(delimiter),
        OPENCLAW_PROFILE: 'fixture',
        OPENCLAW_STATE_DIR: join(root, 'profile'),
        OPENCLAW_CONFIG_PATH: join(root, 'profile', 'openclaw.json'),
        GH_TOKEN: 'operator-private-token',
        EMORI_TOKEN: 'agent-private-token',
      },
      manifestService,
      packageDir: projectDir,
      runCommandWithTimeout,
      toolRegistry,
      toolRuntime,
    };
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function command(apply: unknown): AgentSetupCommand {
    const result = normalizeAgentSetup({ apply });
    assert.equal(result.status, 'valid');
    return result.setup.steps[0]!.apply;
  }

  function run(apply: unknown, mode: 'check' | 'apply' = 'apply') {
    return new SetupCommandService(dependencies).run(command(apply), {
      agentId: 'emori',
      workspaceDir,
      mode,
    });
  }

  it('should exit a bound launcher while its caller leaves stdin open', async () => {
    const check = `
      const { spawn } = require('node:child_process');
      const child = spawn('git', ['ls-files', '--cached', '-z'], {
        stdio: ['pipe', 1, 2], env: { ...process.env, TEST_STREAM_COMMAND: '1' },
      });
      child.once('exit', (code) => {
        if (code !== 0 || child.stdin.writableEnded) process.exitCode = 1;
        child.stdin.destroy();
      });
    `;
    assert.equal((await run([process.execPath, '-e', check])).exitCode, 0);
    assert.deepEqual(requests[0]?.argv, ['ls-files', '--cached', '-z']);
  });

  it('should execute deterministic maintenance in its admitted owner through real descendant sockets', async () => {
    const calls: string[] = [];
    const service = new BoundCommandService({
      ...dependencies,
      executeLifecycle: (input, scope, signal) =>
        automationLifecycleCommand(input, scope, signal, {
          manifestService: {
            async withSnapshot(_loaded, _signal, execute) {
              return execute();
            },
          },
          doctorService: {
            async inspect(input) {
              await input.assertCurrent?.();
              calls.push('doctor');
              return { agentId: 'emori', workspaceDir, status: 'healthy', findings: [] };
            },
          },
          installService: {
            async install(input) {
              await input.assertCurrent?.();
              input.assertEnrollmentCurrent?.();
              assert.equal(input.sessionDispatchConsent, true);
              assert.equal(input.skipSetupHost, undefined);
              assert.equal(input.skipSetupAgent, undefined);
              calls.push('install');
              return { agentId: 'emori', workspaceDir, outcomes: [], warnings: [] };
            },
          },
        }),
    });
    const result = await service.run(
      command('openclaw agent-system status --json && openclaw agent-system install --json'),
      {
        agentId: 'emori',
        workspaceDir,
        captureOutput: true,
        automation: { loaded, assertActive() {}, async assertCurrent() {} },
      },
    );
    assert.equal(result.exitCode, 0);
    assert.deepEqual(calls, ['doctor', 'install']);
    assert.deepEqual(environmentCalls, []);
    const client = new AgentCommandAuthority({
      rootDir: authorityRoot,
      manifestService: dependencies.manifestService,
    });
    await assert.rejects(client.resolve(childEnvironments.at(-1)!, workspaceDir));
  });

  it('should deny ordinary setup and explicit lifecycle target overrides before owner effects', async () => {
    let calls = 0;
    const service = new BoundCommandService({
      ...dependencies,
      async executeLifecycle() {
        calls++;
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });
    const ordinary = await service.run(command('openclaw agent-system install --json'), {
      agentId: 'emori',
      workspaceDir,
      mode: 'apply',
    });
    assert.equal(ordinary.exitCode, 1);
    const overridden = await service.run(
      command('openclaw agent-system doctor --agent emori --json'),
      {
        agentId: 'emori',
        workspaceDir,
        captureOutput: true,
        automation: { loaded, assertActive() {}, async assertCurrent() {} },
      },
    );
    assert.equal(overridden.exitCode, 1);
    assert.equal(calls, 0);
    assert.deepEqual(environmentCalls, []);
  });

  function useBoundRunner(command: string, argv: string[], catchFailure = false) {
    dependencies.runCommandWithTimeout = async (_argv, options) => {
      assert.ok(typeof options === 'object');
      const environment = options.env ?? {};
      childEnvironments.push(environment);
      const client = new AgentCommandAuthority({
        manifestService: dependencies.manifestService,
        rootDir: authorityRoot,
      });
      const binding = await client.resolve(environment, options.cwd!);
      assert.ok(binding?.executeCommand);
      const result = await binding.executeCommand({ command, argv });
      return {
        ...success,
        code: catchFailure ? 0 : result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
      };
    };
  }

  it('should opt into bound output without changing setup privacy or authority cleanup', async () => {
    dependencies.runCommandWithTimeout = async () => ({
      ...success,
      code: 17,
      stdout: 'command output',
      stderr: 'command error',
    });
    const target = { agentId: 'emori', workspaceDir };
    const result = await new BoundCommandService(dependencies).run(command('exit 17'), {
      ...target,
      captureOutput: true,
    });
    assert.equal(result.exitCode, 17);
    assert.equal(result.output?.stdout, 'command output');
    assert.equal(result.output?.stderr, 'command error');
    assert.deepEqual(await readdir(authorityRoot), []);
    assert.equal(
      (await new SetupCommandService(dependencies).run(command('exit 17'), target)).output,
      undefined,
    );
    assert.deepEqual(await readdir(authorityRoot), []);
  });

  it('should run pre-agent commands with host tools and without managed authority or secrets', async () => {
    const service = new SetupCommandService(dependencies);
    await service.runPreAgent(command('touch pre-agent-ready'), {
      agentId: 'emori',
      workspaceDir,
      mode: 'apply',
    });
    assert.equal((await readFile(join(workspaceDir, 'pre-agent-ready'))).length, 0);
    assert.deepEqual(requests, []);
    assert.deepEqual(environmentCalls, []);
    assert.equal(childEnvironments.length, 1);
    const environment = childEnvironments[0]!;
    for (const name of [
      'AGENT_SYSTEM_EXEC_AUTHORITY',
      'AGENT_SYSTEM_EXEC_CAPABILITY',
      'AGENT_SYSTEM_GH',
      'GH_TOKEN',
      'EMORI_TOKEN',
      'OPENCLAW_PROFILE',
    ])
      assert.equal(environment[name], undefined);
  });

  it('should prepare configured tool credentials and key resources before launching any setup command', async () => {
    const service = new SetupCommandService(dependencies);
    await service.prepare({ manifest: loaded.manifest, workspaceDir });
    assert.deepEqual(
      requests.map(({ executable }) => executable),
      ['git', 'gh'],
    );
    assert.equal(sshDisposals, 1);
    assert.equal(configurationRepairs, 0);
    assert.deepEqual(childEnvironments, []);
    credentials = {};
    await assert.rejects(service.prepare({ manifest: loaded.manifest, workspaceDir }), {
      code: 'setup-prerequisite-blocked',
    });
    assert.deepEqual(childEnvironments, []);
  });

  it('should bind each command form without exposing credentials to the command environment', async () => {
    useBoundRunner('gh', ['api', 'user', '--jq', '.login']);
    for (const apply of [
      'gh api user --jq .login',
      ['gh', 'api', 'user', '--jq', '.login'],
      { command: 'gh', args: ['api', 'user', '--jq', '.login'] },
    ]) {
      assert.equal((await run(apply)).exitCode, 0);
    }
    assert.deepEqual(environmentCalls, ['emori', 'emori', 'emori']);
    assert.equal(requests.filter(({ argv }) => argv.includes('--jq')).length, 3);
    for (const request of requests) {
      assert.equal(request.environment.GH_TOKEN, 'agent-private-token');
      assert.equal(request.environment.GH_CONFIG_DIR, join(root, 'emori', 'gh-config'));
      assert.ok(request.signal);
    }
    for (const environment of childEnvironments) {
      assert.equal(environment.GH_TOKEN, undefined);
      assert.equal(environment.EMORI_TOKEN, undefined);
      assert.ok(environment.AGENT_SYSTEM_EXEC_CAPABILITY);
      assert.equal(environment.AGENT_SYSTEM_GIT, join(projectDir, 'bin', 'agent-system-git'));
      assert.equal(environment.AGENT_SYSTEM_GH, join(projectDir, 'bin', 'agent-system-gh'));
      assert.equal(environment.AGENT_SYSTEM_GIT_WORKTREE, undefined);
      assert.equal(environment.OPENCLAW_PROFILE, 'fixture');
      assert.equal(environment.OPENCLAW_STATE_DIR, join(root, 'profile'));
      assert.equal(environment.OPENCLAW_CONFIG_PATH, join(root, 'profile', 'openclaw.json'));
    }
    assert.deepEqual(await readdir(authorityRoot), []);
  });

  for (const executable of ['git', 'gh']) {
    it(`should route host ${executable} descendants outside scope while direct commands remain managed`, async () => {
      const outside = join(root, 'host-work');
      await mkdir(outside);
      for (const binary of ['git', 'gh']) {
        await writeFile(
          join(hostBin, binary),
          `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({ argv: process.argv.slice(2), env: process.env }));\n`,
          { mode: 0o700 },
        );
      }
      assert.equal(
        (
          await run(
            `git --version > managed-result\n(cd ${quote(outside)} && ${executable} --version > host-result)`,
          )
        ).exitCode,
        0,
      );
      assert.equal(requests.length, 1);
      assert.equal(requests[0]?.environment.GIT_AUTHOR_NAME, 'Emori');
      const result = JSON.parse(await readFile(join(outside, 'host-result'), 'utf8'));
      assert.deepEqual(result.argv, ['--version']);
      assert.equal(result.env.AGENT_SYSTEM_EXEC_CAPABILITY, undefined);
      assert.equal(result.env.AGENT_SYSTEM_TOOL_LAUNCHER_DIR, undefined);
      assert.equal(result.env.GH_TOKEN, undefined);
      assert.equal(result.env.GIT_AUTHOR_NAME, undefined);
      assert.equal(result.env.PATH.includes(join(projectDir, 'bin')), false);
    });
  }

  it('should route git cloning through agent identity and invocation-scoped ssh resources', async () => {
    assert.equal(
      (await run('git clone git@github.com:owner/repo.git repo > git-result')).exitCode,
      0,
    );
    assert.deepEqual(requests[0]?.argv, ['clone', 'git@github.com:owner/repo.git', 'repo']);
    assert.equal(requests[0]?.environment.GIT_AUTHOR_NAME, 'Emori');
    assert.equal(requests[0]?.environment.GIT_AUTHOR_EMAIL, 'emori@example.invalid');
    assert.equal(requests[0]?.environment.GIT_SSH_COMMAND, 'fixture-agent-ssh');
    assert.equal(requests[0]?.environment.GH_TOKEN, undefined);
    assert.equal(childEnvironments[0]?.EMORI_SSH_KEY, undefined);
    assert.equal(childEnvironments[0]?.GIT_SSH_COMMAND, undefined);
    assert.equal(await readFile(join(workspaceDir, 'git-result'), 'utf8'), '[REDACTED]\n');
    assert.equal(sshDisposals, 1);
  });

  it('should retain identity after an admitted cwd change and redact provider output before returning it', async () => {
    assert.equal(
      (
        await run(
          '(cd repo && git var GIT_AUTHOR_IDENT) > git-result\ncd repo\ngh api repos/owner/repo > result',
        )
      ).exitCode,
      0,
    );
    assert.deepEqual(requests[0]?.argv, ['var', 'GIT_AUTHOR_IDENT']);
    assert.equal(requests[0]?.cwd, join(workspaceDir, 'repo'));
    assert.equal(requests[0]?.environment.GIT_AUTHOR_NAME, 'Emori');
    assert.equal(requests[0]?.environment.GIT_AUTHOR_EMAIL, 'emori@example.invalid');
    assert.equal(await readFile(join(workspaceDir, 'git-result'), 'utf8'), '[REDACTED]\n');
    assert.equal(requests.at(-1)?.cwd, join(workspaceDir, 'repo'));
    assert.equal(await readFile(join(workspaceDir, 'repo', 'result'), 'utf8'), '[REDACTED]\n');
  });

  it('should reject cross-agent cwd and explicit agent selection without resolving credentials', async () => {
    for (const script of [
      `cd ${quote(otherWorkspace)}\ngh api user`,
      'openclaw as tool gh --agent other -- api user',
    ]) {
      assert.equal((await run(script)).exitCode, 1);
    }
    assert.deepEqual(environmentCalls, []);
    assert.deepEqual(requests, []);
  });

  it('should preserve bound stdin, separate binary output and status with and without warm execution', async () => {
    const bytes = Buffer.from([0, 13, 10, 255]);
    const owner = {
      toolRuntime: dependencies.toolRuntime,
      toolRegistry: {
        async invoke(...args: Parameters<AgentSystemToolRegistry['invoke']>) {
          const [, , , scope] = args;
          assert.equal(scope.source, 'agent-command');
          assert.equal(scope.agentId, 'emori');
          assert.equal(scope.workspaceDir, workspaceDir);
          assert.ok(scope.stdinStream && scope.writeOutput);
          for await (const chunk of scope.stdinStream) await scope.writeOutput('stdout', chunk);
          await scope.writeOutput('stderr', Buffer.from('notice'));
          return {
            kind: 'cli' as const,
            auditId: 'test',
            output: {},
            operation: { action: 'probe', risk: 'read' as const, summary: 'probe' },
            commandResult: {
              exitCode: 23,
              stdout: '',
              stderr: '',
              timedOut: false,
              truncated: false,
            },
          };
        },
        hostFallback() {
          assert.fail('must not use host credentials');
        },
      },
    };
    for (const warm of [false, true]) {
      const authority = new AgentCommandAuthority({
        rootDir: authorityRoot,
        manifestService: dependencies.manifestService,
        executeCommand: warm ? createGatewayToolExecutor(owner) : undefined,
      });
      await authority.start();
      try {
        const environment = authority.issue('emori');
        const output = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
        let status = 0;
        await runAgentSystemTool({
          ...owner,
          workspaceDir,
          invocationMode: 'managed',
          command: 'probe',
          argv: [],
          manifestService: {
            async loadForCommandDirectory() {
              assert.fail('bound');
            },
          },
          resolveCommandBinding: () => authority.resolve(environment, workspaceDir),
          input: Readable.from([bytes]),
          inheritStdio: true,
          async writeOutput(stream, chunk) {
            output[stream].push(chunk);
          },
          output: {
            writeStdout(value) {
              output.stdout.push(Buffer.from(value));
            },
            writeStderr(value) {
              output.stderr.push(Buffer.from(value));
            },
          },
          setExitCode(value) {
            status = value;
          },
        });
        assert.deepEqual(Buffer.concat(output.stdout), bytes);
        assert.equal(Buffer.concat(output.stderr).toString(), 'notice');
        assert.equal(status, 23);
      } finally {
        await authority.stop();
      }
    }
  });

  it('should recheck warm gateway policy before credentials and deny lifecycle commands', async () => {
    const authority = new AgentCommandAuthority({
      rootDir: authorityRoot,
      manifestService: dependencies.manifestService,
      executeCommand: createGatewayToolExecutor(dependencies),
    });
    await authority.start();
    try {
      const binding = await authority.resolve(authority.issue('emori'), workspaceDir);
      assert.ok(binding?.executeCommand);
      const command = { command: 'gh', argv: ['--version'] };
      const result = await binding.executeCommand(command);
      assert.equal(result.exitCode, 0);
      assert.ok(!result.stdout.includes('agent-private-token'));
      assert.deepEqual(environmentCalls, ['emori']);
      assert.equal(requests.length, 1);
      loaded = { ...loaded, manifest: { ...loaded.manifest, github: undefined } };
      const rejected = await binding.executeCommand(command);
      assert.equal(rejected.exitCode, 1);
      assert.match(rejected.stderr, /capability_not_configured|tool_unavailable/u);
      const lifecycle = await binding.executeCommand({ command: 'lifecycle', argv: ['install'] });
      assert.equal(lifecycle.exitCode, 1);
      assert.match(lifecycle.stderr, /operator-command-denied/u);
      assert.deepEqual(environmentCalls, ['emori']);
      assert.equal(requests.length, 1);
    } finally {
      await authority.stop();
    }
  });

  it('should apply tool policy before resolving credentials', async () => {
    useBoundRunner('gh', ['release', 'delete', 'v1', '--repo', 'owner/repo', '--yes']);
    await assert.rejects(run('gh release delete v1 --repo owner/repo --yes'), {
      code: 'setup-tool-unavailable',
    });
    assert.deepEqual(environmentCalls, []);
    assert.deepEqual(requests, []);
  });

  it('should fail when credentials are missing without using operator credentials', async () => {
    useBoundRunner('gh', ['api', 'user']);
    credentials = {};
    await assert.rejects(run('gh api user'), { code: 'setup-tool-unavailable' });
    assert.deepEqual(environmentCalls, ['emori']);
    assert.deepEqual(requests, []);
  });

  it('should inspect managed configuration during checks without repairing it', async () => {
    useBoundRunner('gh', ['api', 'user'], true);
    assert.equal((await run('gh api user', 'check')).exitCode, 0);
    assert.equal(configurationRepairs, 0);
    requests.length = 0;
    for (const status of ['missing', 'drift'] as const) {
      configurationStatus = status;
      await assert.rejects(run('gh api user || true', 'check'), { code: 'setup-tool-unavailable' });
      assert.deepEqual(requests, []);
      assert.equal(configurationRepairs, 0);
    }
  });

  it('should distinguish ordinary tool exit one from unavailable tool execution', async () => {
    useBoundRunner('gh', ['api', 'repos/owner/missing']);
    loaded.manifest.github = { token: 'EMORI_TOKEN' };
    const original = dependencies.toolRegistry.invoke.bind(dependencies.toolRegistry);
    const launcherBindings = dependencies.toolRegistry.launcherBindings.bind(
      dependencies.toolRegistry,
    );
    dependencies.toolRegistry = {
      launcherBindings,
      async invoke(...args) {
        const result = await original(...args);
        assert.equal(result.kind, 'cli');
        if (result.kind === 'cli') result.commandResult.exitCode = 1;
        return result;
      },
    };
    assert.equal((await run('gh api repos/owner/missing', 'check')).exitCode, 1);
    assert.equal(configurationRepairs, 0);
  });

  it('should surface managed tool timeouts and signals even when a script catches failure', async () => {
    useBoundRunner('gh', ['api', 'user'], true);
    const original = dependencies.toolRegistry.invoke.bind(dependencies.toolRegistry);
    const launcherBindings = dependencies.toolRegistry.launcherBindings.bind(
      dependencies.toolRegistry,
    );
    for (const timedOut of [true, false]) {
      dependencies.toolRegistry = {
        launcherBindings,
        async invoke(...args) {
          const result = await original(...args);
          assert.equal(result.kind, 'cli');
          if (result.kind === 'cli') {
            result.commandResult.timedOut = timedOut;
            result.commandResult.exitCode = timedOut ? 1 : null;
          }
          return result;
        },
      };
      await assert.rejects(run('gh api user || true', 'check'), {
        code: 'setup-tool-unavailable',
      });
    }
  });

  it('should reject an operator route in a real setup descendant before invoking services', async () => {
    assert.equal((await run('if openclaw as doctor 2> rejection; then exit 99; fi')).exitCode, 0);
    assert.match(
      await readFile(join(workspaceDir, 'rejection'), 'utf8'),
      /operator commands.*setup descendants/u,
    );
    assert.deepEqual(environmentCalls, []);
  });

  it('should reject mismatched or unregistered target workspaces before launching setup', async () => {
    const service = new SetupCommandService(dependencies);
    for (const target of [
      { agentId: 'other', workspaceDir },
      { agentId: 'emori', workspaceDir: otherWorkspace },
    ]) {
      await assert.rejects(service.run(command('exit 0'), target), {
        code: 'setup-agent-not-resolved',
      });
    }
    assert.deepEqual(childEnvironments, []);
  });

  it('should revoke authority on success, timeout, cancellation, and launch failure', async () => {
    for (const outcome of ['success', 'timeout', 'cancel', 'throw'] as const) {
      let environment: NodeJS.ProcessEnv = {};
      dependencies.runCommandWithTimeout = async (_argv, options) => {
        assert.ok(typeof options === 'object');
        environment = options.env ?? {};
        if (outcome === 'throw') throw new Error('private launch error');
        return {
          ...success,
          code: outcome === 'success' ? 0 : null,
          termination: outcome === 'timeout' ? 'timeout' : outcome === 'cancel' ? 'signal' : 'exit',
        };
      };
      if (outcome === 'throw')
        await assert.rejects(run('exit 0'), { code: 'setup-execution-failed' });
      else await run('exit 0');
      const client = new AgentCommandAuthority({
        manifestService: dependencies.manifestService,
        rootDir: authorityRoot,
      });
      await assert.rejects(client.resolve(environment, workspaceDir));
      assert.deepEqual(await readdir(authorityRoot), []);
    }
  });
});
