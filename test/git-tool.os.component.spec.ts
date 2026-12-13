import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { OpenClawPluginToolFactory } from 'openclaw/plugin-sdk/plugin-entry';

import AgentSystemToolError from '../api/error.ts';
import AgentSystemToolRegistry from '../api/registry.ts';
import AgentSystemToolRuntime from '../api/runtime.ts';
import executeOpenClawDeliveryGit from '../core/openclaw-delivery-git.ts';
import type { AgentSystemCliRunner, AgentSystemCliRunRequest } from '../api/types.ts';
import { createGitSshResources } from '../tools/git/ssh-resource-service.ts';
import { createGitTool, createGitToolDefinition } from '../tools/git/tool.ts';
import type { AgentManifest } from '../manifest/types.ts';

describe('tools/git/tool', () => {
  it('should declare openssh executables only for configured transport and signing', () => {
    const definition = createGitToolDefinition();
    const plain = definition.configuration.read({
      schemaVersion: 1,
      agent: { id: 'data' },
      git: {},
    });
    const ssh = definition.configuration.read({
      schemaVersion: 1,
      agent: { id: 'data' },
      git: { ssh: { privateKeys: [{ fromEnvironment: 'GIT_SSH_PRIVATE_KEY' }] } },
    });
    const signing = definition.configuration.read({
      schemaVersion: 1,
      agent: { id: 'data' },
      git: { signing: { key: 'GIT_SIGNING_KEY' } },
    });
    assert.ok(plain && ssh && signing);
    assert.deepEqual(definition.requiredExecutables?.(plain), []);
    assert.deepEqual(definition.requiredExecutables?.(ssh), ['ssh-agent', 'ssh-add', 'ssh']);
    assert.deepEqual(definition.requiredExecutables?.(signing), [
      'ssh-agent',
      'ssh-add',
      'ssh-keygen',
    ]);
  });

  let root = '';
  let workspaceDir = '';
  let repositoryDir = '';
  let manifest: AgentManifest;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'agent-system-git-tool-')));
    workspaceDir = join(root, 'workspace');
    repositoryDir = join(workspaceDir, 'project');
    await mkdir(repositoryDir, { recursive: true });
    manifest = {
      schemaVersion: 1,
      agent: {
        id: 'data',
        email: { fromEnvironment: 'AGENT_EMAIL' },
        name: 'Data',
      },
      environment: { set: { AGENT_EMAIL: 'data@example.com' } },
      git: {},
    };
  });

  afterEach(async () => {
    await rm(root, { recursive: true });
  });

  function loadedManifest() {
    return {
      status: 'loaded' as const,
      scope: { agentId: 'data', workspaceDir },
      path: join(workspaceDir, 'agent.yaml'),
      digest: 'manifest-digest',
      manifest,
      diagnostics: [],
      validationChecks: [],
    };
  }

  const runFixtureGit: AgentSystemCliRunner = async (request) => {
    const result = spawnSync(request.executable, request.argv, {
      cwd: request.cwd,
      encoding: 'utf8',
      env: request.environment,
      timeout: request.timeoutMs,
    });
    if (result.error) throw result.error;
    return {
      exitCode: result.status,
      stderr: result.stderr,
      stdout: result.stdout,
      timedOut: false,
      truncated: false,
    };
  };

  function createRuntime(
    requests: AgentSystemCliRunRequest[],
    environmentCalls: string[] = [],
    runGit?: AgentSystemCliRunner,
    fixtures?: { other: ReturnType<typeof loadedManifest>; signingKey: string },
  ): AgentSystemToolRuntime {
    return new AgentSystemToolRuntime({
      resolveExecutable: async (name) => `/usr/bin/${name}`,
      baseEnvironment: {
        HOME: '/home/runner',
        PATH: '/usr/bin',
        SHOULD_NOT_INHERIT: 'host-private',
      },
      environmentService: {
        async loadForAgentId(agentId) {
          environmentCalls.push(agentId);
          return {
            ...(fixtures && agentId === fixtures.other.scope.agentId
              ? fixtures.other
              : loadedManifest()),
            environment: {
              values: {
                AGENT_EMAIL: 'data@example.com',
                GIT_SIGNING_KEY: fixtures?.signingKey ?? 'private-key-material',
              },
              variables: [],
            },
          };
        },
      },
      logger: { error() {}, info() {} },
      manifestService: {
        async loadForAgentId(agentId) {
          return fixtures && agentId === fixtures.other.scope.agentId
            ? fixtures.other
            : loadedManifest();
        },
        async loadForCommandDirectory(path) {
          assert.equal(path, repositoryDir);
          return loadedManifest();
        },
      },
      async runCli(request) {
        requests.push(request);
        if (runGit) return runGit(request);
        return {
          exitCode: 0,
          stderr: '',
          stdout: 'Data <data@example.com>\n',
          timedOut: false,
          truncated: false,
        };
      },
    });
  }

  it('should create branches in the declared checkout from a session there or from home', async () => {
    const checkout = join(root, 'declared');
    await mkdir(checkout);
    for (const cwd of [workspaceDir, checkout]) {
      const setup = spawnSync(
        '/usr/bin/git',
        ['-c', 'init.defaultBranch=main', 'init', '--quiet'],
        { cwd, encoding: 'utf8' },
      );
      assert.equal(setup.status, 0, setup.stderr);
      const commit = spawnSync(
        '/usr/bin/git',
        [
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=fixture@example.com',
          '-c',
          'commit.gpgSign=false',
          'commit',
          '--quiet',
          '--allow-empty',
          '-m',
          'initial',
        ],
        { cwd, encoding: 'utf8' },
      );
      assert.equal(commit.status, 0, commit.stderr);
    }
    manifest.git = { worktrees: { repositories: { local: { 'owner/repo': '../declared' } } } };
    const runtime = createRuntime([], [], runFixtureGit);
    const git = createGitToolDefinition();
    const scope = (cwd: string) => ({
      source: 'tool' as const,
      toolContext: {
        agentId: 'data',
        sessionKey: 'agent:data:dashboard:fixture',
        sessionId: 'one',
        workspaceDir: cwd,
      },
    });
    const fromCheckout = await runtime.executeCli(
      git,
      { argv: ['branch', 'from-checkout'] },
      scope(checkout),
    );
    assert.equal(fromCheckout.output.exitCode, 0, fromCheckout.output.stderr);
    const fromHome = await runtime.executeCli(
      git,
      { argv: ['branch', 'from-home'], cwd: checkout },
      scope(workspaceDir),
    );
    assert.equal(fromHome.output.exitCode, 0, fromHome.output.stderr);
    for (const branch of ['from-checkout', 'from-home']) {
      assert.match(
        await readFile(join(checkout, '.git/refs/heads', branch), 'utf8'),
        /^[a-f0-9]+\n$/u,
      );
      await assert.rejects(readFile(join(workspaceDir, '.git/refs/heads', branch)), {
        code: 'ENOENT',
      });
    }
  });

  it('should execute native git in a local backed worktree using canonical agent identity', async () => {
    manifest.git = { worktrees: {} };
    const cwd = join(workspaceDir, '.agent-system/worktrees/repo-id/issue-id');
    const admin = join(root, 'source/.git/worktrees/issue-id');
    await mkdir(join(cwd, 'src'), { recursive: true });
    await mkdir(admin, { recursive: true });
    await writeFile(join(cwd, '.git'), `gitdir: ${admin}\n`);
    await writeFile(join(admin, 'gitdir'), `${cwd}/.git\n`);
    await writeFile(join(admin, 'commondir'), '../..\n');
    const requests: AgentSystemCliRunRequest[] = [];
    const environmentCalls: string[] = [];
    const runtime = createRuntime(requests, environmentCalls);
    const scope = {
      source: 'tool' as const,
      toolContext: {
        agentId: 'data',
        sessionKey: 'agent:data:dashboard:fixture',
        sessionId: 'one',
        workspaceDir: cwd,
      },
    };
    await runtime.executeCli(createGitToolDefinition(), { argv: ['status', '--short'] }, scope);
    await runtime.executeCli(createGitToolDefinition(), { argv: ['status'], cwd: 'src' }, scope);
    assert.deepEqual(
      requests.map((request) => request.cwd),
      [cwd, join(cwd, 'src')],
    );
    assert.deepEqual(environmentCalls, ['data', 'data']);
    assert.equal(requests[0]!.environment.GIT_AUTHOR_NAME, 'Data');
    await writeFile(join(admin, 'gitdir'), `${workspaceDir}/.git\n`);
    await assert.rejects(
      runtime.executeCli(createGitToolDefinition(), { argv: ['status'] }, scope),
    );
    assert.equal(requests.length, 2);
    assert.equal(environmentCalls.length, 2);
  });

  it('should prepare delivery through managed git and reject a changed worktree binding', async () => {
    manifest.git = { worktrees: {} };
    const worktree = join(workspaceDir, '.agent-system/worktrees/repo-id/issue-id');
    const admin = join(workspaceDir, '.agent-system/repositories/repo-id.git/worktrees/issue-id');
    await mkdir(worktree, { recursive: true });
    await mkdir(admin, { recursive: true });
    await writeFile(join(worktree, '.git'), `gitdir: ${admin}\n`);
    await writeFile(join(admin, 'gitdir'), `${worktree}/.git\n`);
    await writeFile(join(admin, 'commondir'), '../..\n');
    const requests: AgentSystemCliRunRequest[] = [];
    const environmentCalls: string[] = [];
    const input = {
      runtime: createRuntime(requests, environmentCalls),
      definition: createGitToolDefinition(),
      agentId: 'data',
      worktree,
      caller: { sessionKey: 'agent:data:dashboard:fixture', sessionId: 'one', runId: 'operator' },
      signal: new AbortController().signal,
      argv: ['branch', '--show-current'],
    };
    assert.equal(await executeOpenClawDeliveryGit(input), 'Data <data@example.com>\n');
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.cwd, worktree);
    assert.deepEqual(requests[0]!.argv, ['branch', '--show-current']);
    assert.equal(requests[0]!.environment.GIT_AUTHOR_NAME, 'Data');
    await writeFile(join(admin, 'gitdir'), `${workspaceDir}/.git\n`);
    await assert.rejects(executeOpenClawDeliveryGit(input), { code: 'agent_not_resolved' });
    assert.equal(requests.length, 1);
    assert.deepEqual(environmentCalls, ['data']);
  });

  it('should preserve a nested command directory and project the agent git identity', async () => {
    const requests: AgentSystemCliRunRequest[] = [];
    const registry = new AgentSystemToolRegistry([createGitTool()]);

    const result = await registry.invoke(
      'git',
      createRuntime(requests),
      ['log', '-1', '--format=%an <%ae>'],
      { source: 'command', workspaceDir: repositoryDir },
    );

    assert.equal(
      result.output && (result.output as { stdout: string }).stdout,
      'Data <data@example.com>\n',
    );
    assert.equal(requests[0]?.cwd, await realpath(repositoryDir));
    assert.deepEqual(requests[0]?.argv, ['log', '-1', '--format=%an <%ae>']);
    assert.equal(requests[0]?.environment.GIT_AUTHOR_NAME, 'Data');
    assert.equal(requests[0]?.environment.GIT_COMMITTER_EMAIL, 'data@example.com');
    assert.equal(requests[0]?.environment.GIT_CONFIG_GLOBAL, '/dev/null');
    assert.equal(requests[0]?.environment.SHOULD_NOT_INHERIT, undefined);
  });

  it('should create and check out a branch through managed Git', async () => {
    const registry = new AgentSystemToolRegistry([createGitTool()]);
    const runtime = createRuntime([], [], runFixtureGit);
    const scope = { source: 'command' as const, workspaceDir: repositoryDir };
    async function git(...argv: string[]) {
      const result = await registry.invoke('git', runtime, argv, scope);
      const output = result.output as { exitCode: number; stdout: string; stderr: string };
      assert.equal(output.exitCode, 0, output.stderr);
      return output.stdout.trim();
    }

    await git('init');
    await git('commit', '--allow-empty', '-m', 'seed');
    const start = await git('rev-parse', 'HEAD');
    await git('switch', '-c', 'example');
    assert.equal(await git('branch', '--show-current'), 'example');
    assert.equal(await git('rev-parse', 'refs/heads/example'), start);
  });

  it('should admit an explicit cwd inside the configured worktree root', async () => {
    const requests: AgentSystemCliRunRequest[] = [];
    const worktreePath = join(root, 'external-worktrees', 'task-1');
    await mkdir(worktreePath, { recursive: true });
    manifest.git = { worktrees: { root: join(root, 'external-worktrees') } };
    const registered = createGitTool();
    const runtime = createRuntime(requests);
    let factory: OpenClawPluginToolFactory | undefined;
    registered.registerTools(
      {
        registerTool(tool: unknown) {
          factory = tool as OpenClawPluginToolFactory;
        },
      } as never,
      runtime,
    );
    const produced = factory?.({
      agentId: 'data',
      workspaceDir,
    });
    const tool = Array.isArray(produced) ? produced[0] : produced;
    assert.ok(tool);

    const result = await tool.execute(
      'call-1',
      { argv: ['status', '--short'], cwd: worktreePath },
      new AbortController().signal,
      undefined,
    );

    assert.equal(requests[0]?.cwd, await realpath(worktreePath));
    assert.equal((result.details as { output: { exitCode: number } }).output.exitCode, 0);
  });

  it('should preserve declared local repositories for operator commands', async () => {
    const requests: AgentSystemCliRunRequest[] = [];
    const localRepository = join(root, 'sources', 'agent-system');
    const outside = join(root, 'outside');
    const worktreeRoot = join(root, 'external-worktrees');
    await Promise.all([
      mkdir(localRepository, { recursive: true }),
      mkdir(outside, { recursive: true }),
      mkdir(worktreeRoot, { recursive: true }),
    ]);
    await symlink(outside, join(localRepository, 'escape'));
    manifest.git = {
      worktrees: {
        repositories: { local: { 'agent-system': localRepository } },
        root: worktreeRoot,
      },
    };
    const registry = new AgentSystemToolRegistry([createGitTool()]);
    const runtime = createRuntime(requests);

    await registry.invoke('git', runtime, ['fetch', 'origin'], {
      agentId: 'data',
      source: 'command',
      workspaceDir: localRepository,
    });
    assert.equal(requests[0]?.cwd, await realpath(localRepository));

    for (const workspace of [outside, join(localRepository, 'escape')]) {
      await assert.rejects(
        registry.invoke('git', runtime, ['status', '--short'], {
          agentId: 'data',
          source: 'command',
          workspaceDir: workspace,
        }),
        (error: unknown) =>
          error instanceof AgentSystemToolError && error.code === 'invalid_arguments',
      );
    }
    assert.equal(requests.length, 1);
  });

  it('should allow native git writes in the declared checkout for the bound agent', async () => {
    const first = join(root, 'sources', 'first');
    const second = join(root, 'sources', 'second');
    const remote = join(root, 'remote.git');
    const nested = join(first, 'src');
    await Promise.all([
      mkdir(nested, { recursive: true }),
      mkdir(second, { recursive: true }),
      mkdir(remote),
    ]);
    const linkedRoot = join(root, 'linked-root');
    await symlink(second, linkedRoot);
    const internal = join(first, 'internal');
    const keyPath = join(root, 'signing-key');
    const generated = spawnSync(
      '/usr/bin/ssh-keygen',
      ['-q', '-t', 'ed25519', '-N', '', '-f', keyPath],
      { encoding: 'utf8' },
    );
    assert.equal(generated.status, 0, generated.stderr);
    const signingKey = await readFile(keyPath, 'utf8');
    const publicKey = await readFile(keyPath + '.pub', 'utf8');
    await writeFile(join(workspaceDir, 'allowed-signers'), 'data@example.com ' + publicKey);
    manifest.git = {
      signing: { key: 'GIT_SIGNING_KEY', allowedSignersFile: 'allowed-signers' },
      worktrees: { repositories: { local: { source: first, remote, linked: linkedRoot } } },
    };
    const otherWorkspace = join(root, 'other-workspace');
    await mkdir(otherWorkspace);
    const other = {
      ...loadedManifest(),
      scope: { agentId: 'other', workspaceDir: otherWorkspace },
      manifest: {
        schemaVersion: 1 as const,
        agent: { id: 'other', name: 'Other', email: 'other@example.com' },
        git: { worktrees: { repositories: { local: { source: second } } } },
      },
    };
    const requests: AgentSystemCliRunRequest[] = [];
    const environmentCalls: string[] = [];
    const runtime = createRuntime(requests, environmentCalls, runFixtureGit, { other, signingKey });
    const registered = createGitTool({
      sshResourceService: createGitSshResources(fileURLToPath(new URL('..', import.meta.url)), {
        baseEnvironment: { PATH: '/usr/bin:/bin' },
      }),
    });
    let factory: OpenClawPluginToolFactory | undefined;
    registered.registerTools(
      {
        registerTool(tool: unknown) {
          factory = tool as OpenClawPluginToolFactory;
        },
      } as never,
      runtime,
    );

    function nativeGit(agentId: string, agentWorkspace: string) {
      const produced = factory?.({ agentId, workspaceDir: agentWorkspace });
      const tool = Array.isArray(produced) ? produced[0] : produced;
      assert.ok(tool);
      return async (cwd: string, ...argv: string[]) => {
        const result = await tool.execute(
          'call-1',
          { argv, cwd },
          new AbortController().signal,
          undefined,
        );
        const output = (
          result.details as { output: { exitCode: number; stdout: string; stderr: string } }
        ).output;
        assert.equal(output.exitCode, 0, output.stderr);
        return output.stdout.trim();
      };
    }

    const git = nativeGit('data', workspaceDir);
    const otherGit = nativeGit('other', otherWorkspace);
    await git(first, 'init');
    await git(first, 'commit', '--allow-empty', '-m', 'seed');
    await git(remote, 'init', '--bare');
    await otherGit(second, 'init');
    await git(nested, 'switch', '-c', 'diagnostics');
    await writeFile(join(nested, 'change.txt'), 'diagnostic change\n');
    assert.equal(await git(first, 'status', '--short'), '?? src/');
    await git(nested, 'add', 'change.txt');
    await git(first, 'commit', '-m', 'record diagnostics');
    await git(first, 'verify-commit', 'HEAD');
    assert.equal(
      await git(first, 'log', '-1', '--format=%an <%ae> / %cn <%ce>'),
      'Data <data@example.com> / Data <data@example.com>',
    );
    const head = await git(first, 'rev-parse', 'HEAD');
    await git(first, 'push', remote, 'HEAD:refs/heads/diagnostics');
    assert.equal(await git(remote, 'rev-parse', 'refs/heads/diagnostics'), head);
    assert.equal(await otherGit(second, 'status', '--short'), '');
    await symlink(nested, internal);
    assert.equal(await git(internal, 'rev-parse', 'HEAD'), head);

    const outside = join(root, 'sources', 'first-unregistered');
    await mkdir(outside);
    await symlink(outside, join(first, 'escape'));
    const runCount = requests.length;
    for (const [run, path] of [
      [otherGit, first],
      [git, second],
      [git, linkedRoot],
      [git, outside],
      [git, join(first, 'escape')],
      [git, first + '/../first-unregistered'],
      [git, '../sources/first'],
    ] as const) {
      await assert.rejects(run(path, 'status', '--short'), { code: 'invalid_arguments' });
    }
    assert.equal(requests.length, runCount);

    const alias = join(root, 'alias');
    await symlink(first, alias);
    const environmentCount = environmentCalls.length;
    for (const [cwd, sessionAgent] of [
      [second, 'data'],
      [outside, 'data'],
      [alias, 'data'],
      [first, 'other'],
    ] as const) {
      await assert.rejects(
        runtime.executeCli(
          createGitToolDefinition(),
          { argv: ['status'] },
          {
            source: 'tool',
            toolContext: {
              agentId: 'data',
              sessionId: 'one',
              sessionKey: `agent:${sessionAgent}:dashboard:fixture`,
              workspaceDir: cwd,
            },
          },
        ),
        { code: 'agent_not_resolved' },
      );
    }
    assert.equal(environmentCalls.length, environmentCount);
    assert.equal(requests.length, runCount);
  });

  it('should reject escape options, raw worktrees, and protected pushes before loading environment', async () => {
    const environmentCalls: string[] = [];
    const registry = new AgentSystemToolRegistry([createGitTool()]);
    const runtime = createRuntime([], environmentCalls);

    await assert.rejects(
      registry.invoke('git', runtime, ['-C', '/tmp', 'status'], {
        source: 'command',
        workspaceDir: repositoryDir,
      }),
      (error: unknown) =>
        error instanceof AgentSystemToolError && error.code === 'invalid_arguments',
    );
    for (const argv of [
      ['worktree'],
      ['worktree', 'add', '../outside', 'main'],
      ['worktree', 'move', 'old', '../outside'],
      ['worktree', 'remove', 'old'],
      ['worktree', 'repair'],
      ['worktree', 'lock', 'old'],
      ['worktree', 'unlock', 'old'],
      ['worktree', 'prune', '--dry-run'],
      ['worktree', 'future-command'],
    ]) {
      await assert.rejects(
        registry.invoke('git', runtime, argv, {
          source: 'command',
          workspaceDir: repositoryDir,
        }),
        (error: unknown) =>
          error instanceof AgentSystemToolError && error.code === 'invalid_arguments',
        argv.join(' '),
      );
    }
    await assert.rejects(
      registry.invoke('git', runtime, ['push', '--force', 'origin', 'main'], {
        source: 'command',
        workspaceDir: repositoryDir,
      }),
      (error: unknown) =>
        error instanceof AgentSystemToolError &&
        error.code === 'approval_denied' &&
        error.message.includes('denied by git.policy.force-push') &&
        error.message.includes('operator must set git.policy.force-push to allow'),
    );
    assert.deepEqual(environmentCalls, []);
  });

  it('should allow read-only raw worktree listing', async () => {
    const requests: AgentSystemCliRunRequest[] = [];
    const registry = new AgentSystemToolRegistry([createGitTool()]);

    await registry.invoke('git', createRuntime(requests), ['worktree', 'list', '--porcelain'], {
      source: 'command',
      workspaceDir: repositoryDir,
    });

    assert.deepEqual(requests[0]?.argv, ['worktree', 'list', '--porcelain']);
  });

  it('should authorize only declared external extensions before loading environment', async () => {
    const environmentCalls: string[] = [];
    const requests: AgentSystemCliRunRequest[] = [];
    manifest.git = { extensions: { town: 'allow' } };
    const registry = new AgentSystemToolRegistry([
      createGitTool({ extensionAvailable: async (name) => name === 'town' }),
    ]);
    const runtime = createRuntime(requests, environmentCalls);

    await registry.invoke('git', runtime, ['town', 'status'], {
      source: 'command',
      workspaceDir: repositoryDir,
    });
    assert.deepEqual(environmentCalls, ['data']);
    assert.deepEqual(requests[0]?.argv, ['town', 'status']);
    assert.equal(requests[0]?.environment.GIT_CONFIG_KEY_5, 'alias.town');
    assert.equal(requests[0]?.environment.GIT_CONFIG_VALUE_5, '');

    environmentCalls.length = 0;
    manifest.git = { extensions: { missing: 'allow' } };
    await assert.rejects(
      registry.invoke('git', runtime, ['missing'], {
        source: 'command',
        workspaceDir: repositoryDir,
      }),
      (error: unknown) =>
        error instanceof AgentSystemToolError && error.code === 'operation_unclassified',
    );
    assert.deepEqual(environmentCalls, []);
  });

  it('should prepare managed ssh for every configured git invocation', async () => {
    const events: string[] = [];
    const requests: AgentSystemCliRunRequest[] = [];
    manifest.git = {
      ssh: { privateKeys: [{ fromEnvironment: 'GIT_SSH_PRIVATE_KEY' }] },
    };
    const registry = new AgentSystemToolRegistry([
      createGitTool({
        sshResourceService: {
          async acquire(configuration, scope) {
            events.push(`acquire:${configuration.authentication?.privateKeys.length ?? 0}`);
            assert.equal(scope.resolveEnvironment('AGENT_EMAIL'), 'data@example.com');
            return {
              async dispose() {
                events.push('dispose');
              },
              environment: { GIT_SSH: '/package/bin/agent-system-ssh' },
            };
          },
        },
      }),
    ]);
    const runtime = createRuntime(requests);

    await registry.invoke('git', runtime, ['status', '--short'], {
      source: 'command',
      workspaceDir: repositoryDir,
    });
    assert.deepEqual(events, ['acquire:1', 'dispose']);
    assert.equal(requests[0]?.environment.GIT_SSH, '/package/bin/agent-system-ssh');
    await registry.invoke(
      'git',
      runtime,
      ['ls-remote', 'git@github.com:tanaabased/openclaw-agent-system.git', 'HEAD'],
      { source: 'command', workspaceDir: repositoryDir },
    );

    assert.deepEqual(events, ['acquire:1', 'dispose', 'acquire:1', 'dispose']);
    assert.equal(requests[1]?.environment.GIT_SSH, '/package/bin/agent-system-ssh');
  });

  it('should prepare universal signing helpers without exposing a generic ssh socket', async () => {
    const events: string[] = [];
    const requests: AgentSystemCliRunRequest[] = [];
    const allowedSignersFile = join(workspaceDir, '.agent-system', 'allowed_signers');
    await mkdir(join(workspaceDir, '.agent-system'), { recursive: true });
    await writeFile(allowedSignersFile, 'data@example.com ssh-ed25519 AAAA\n');
    manifest.git = {
      signing: {
        allowedSignersFile: '.agent-system/allowed_signers',
        key: 'GIT_SIGNING_KEY',
      },
    };
    const registry = new AgentSystemToolRegistry([
      createGitTool({
        sshResourceService: {
          async acquire(configuration, scope) {
            assert.equal(configuration.authentication, undefined);
            assert.deepEqual(configuration.signing, {
              gitConfigurationOffset: 10,
              key: 'GIT_SIGNING_KEY',
            });
            assert.equal(scope.resolveEnvironment('GIT_SIGNING_KEY'), 'private-key-material');
            events.push('acquire');
            return {
              async dispose() {
                events.push('dispose');
              },
              environment: {
                AGENT_SYSTEM_SSH_SIGNING_SOCKET: '/tmp/signing-agent.sock',
                GIT_CONFIG_COUNT: '12',
                GIT_CONFIG_KEY_10: 'gpg.ssh.defaultKeyCommand',
                GIT_CONFIG_KEY_11: 'gpg.ssh.program',
                GIT_CONFIG_VALUE_10: "'/package/bin/agent-system-ssh-signing-key'",
                GIT_CONFIG_VALUE_11: '/package/bin/agent-system-ssh-keygen',
              },
              sensitiveValues: ['private-key-material'],
            };
          },
        },
      }),
    ]);
    const runtime = createRuntime(requests);

    await registry.invoke('git', runtime, ['verify-commit', 'HEAD'], {
      source: 'command',
      workspaceDir: repositoryDir,
    });
    assert.deepEqual(events, ['acquire', 'dispose']);
    assert.equal(requests[0]?.environment.GIT_CONFIG_COUNT, '12');
    assert.equal(requests[0]?.environment.GIT_CONFIG_KEY_5, 'gpg.format');
    assert.equal(requests[0]?.environment.GIT_CONFIG_KEY_6, 'commit.gpgSign');
    assert.equal(requests[0]?.environment.GIT_CONFIG_KEY_7, 'tag.gpgSign');
    assert.equal(requests[0]?.environment.GIT_CONFIG_KEY_8, 'gpg.ssh.allowedSignersFile');
    assert.equal(requests[0]?.environment.GIT_CONFIG_VALUE_8, await realpath(allowedSignersFile));
    assert.equal(requests[0]?.environment.GIT_CONFIG_KEY_9, 'gpg.minTrustLevel');
    assert.equal(requests[0]?.environment.GIT_CONFIG_VALUE_9, 'fully');
    assert.equal(requests[0]?.environment.GIT_CONFIG_KEY_10, 'gpg.ssh.defaultKeyCommand');
    assert.equal(requests[0]?.environment.GIT_CONFIG_KEY_11, 'gpg.ssh.program');
    assert.equal(requests[0]?.environment.SSH_AUTH_SOCK, undefined);

    await registry.invoke('git', runtime, ['commit', '--message', 'signed'], {
      source: 'command',
      workspaceDir: repositoryDir,
    });
    assert.deepEqual(events, ['acquire', 'dispose', 'acquire', 'dispose']);
    assert.equal(requests[1]?.environment.GIT_CONFIG_COUNT, '12');
    assert.equal(requests[1]?.environment.GIT_CONFIG_KEY_10, 'gpg.ssh.defaultKeyCommand');
    assert.equal(requests[1]?.environment.GIT_CONFIG_KEY_11, 'gpg.ssh.program');
    assert.equal(
      requests[1]?.environment.AGENT_SYSTEM_SSH_SIGNING_SOCKET,
      '/tmp/signing-agent.sock',
    );
    assert.equal(requests[1]?.environment.SSH_AUTH_SOCK, undefined);
    assert.equal(
      Object.values(requests[1]?.environment ?? {}).includes('private-key-material'),
      false,
    );
  });

  it('should reject signing controls before loading the completed environment', async () => {
    const environmentCalls: string[] = [];
    manifest.git = { signing: { key: 'GIT_SIGNING_KEY' } };
    const registry = new AgentSystemToolRegistry([createGitTool()]);
    const runtime = createRuntime([], environmentCalls);

    for (const argv of [
      ['commit', '--no-gpg-sign', '--message', 'unsigned'],
      ['tag', '--no-sign', 'v1.0.0'],
    ]) {
      await assert.rejects(
        registry.invoke('git', runtime, argv, {
          source: 'command',
          workspaceDir: repositoryDir,
        }),
        (error: unknown) =>
          error instanceof AgentSystemToolError && error.code === 'invalid_arguments',
      );
    }
    assert.deepEqual(environmentCalls, []);
  });
});
