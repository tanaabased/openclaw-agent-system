import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';

import AgentCommandAuthority, {
  agentCommandAuthorityEnvironmentName,
  agentCommandCapabilityEnvironmentName,
  deniedAgentCommandEnvironment,
} from '../agent/command-authority.ts';
import type { AgentManifestLoadResult } from '../manifest/service.ts';
import AgentSystemToolError from '../api/error.ts';
import { operatorCommandResolver, registerOperatorCommand } from '../core/operator-command.ts';
import runAgentSystemTool from '../cli/tool.ts';

function contextFailure(reason: string, privateValues: string[] = []) {
  return (error: unknown) => {
    assert.ok(error instanceof AgentSystemToolError);
    assert.equal(error.code, 'agent_not_resolved');
    assert.equal(error.failureDiagnostic?.reasonCode, `command-context-${reason}`);
    assert.match(error.message, new RegExp(`reason=command-context-${reason}`));
    for (const value of privateValues) {
      assert.ok(!error.message.includes(value));
      assert.ok(!JSON.stringify(error.failureDiagnostic).includes(value));
    }
    return true;
  };
}

describe('agent/command-authority', () => {
  let root: string;
  let workspaceDir: string;
  let localRepository: string;
  let worktreeRoot: string;
  let otherAgentWorkspace: string;
  let codexHome: string;
  let openClawStateDir: string;
  let authority: AgentCommandAuthority;
  let now: number;
  let loaded: Extract<AgentManifestLoadResult, { status: 'loaded' }>;

  beforeEach(async () => {
    root = await realpath(await mkdtemp('/tmp/agent-system-command-authority-'));
    workspaceDir = join(root, 'workspace-data');
    localRepository = join(root, 'canon');
    worktreeRoot = join(workspaceDir, '.agent-system', 'worktrees');
    otherAgentWorkspace = join(root, 'workspace-emori');
    codexHome = join(root, 'agents', 'data', 'agent', 'codex-home');
    openClawStateDir = join(root, 'openclaw-state');
    await Promise.all(
      [
        workspaceDir,
        localRepository,
        worktreeRoot,
        otherAgentWorkspace,
        codexHome,
        openClawStateDir,
      ].map((path) => mkdir(path, { recursive: true })),
    );
    now = 10_000;
    loaded = {
      status: 'loaded',
      scope: { agentId: 'data', workspaceDir },
      path: join(workspaceDir, '.agent-system', 'agent.yaml'),
      digest: 'manifest-digest',
      manifest: {
        schemaVersion: 1,
        agent: { id: 'data' },
        git: {
          worktrees: {
            repositories: { local: { canon: localRepository } },
            root: worktreeRoot,
          },
        },
      },
      diagnostics: [],
      validationChecks: [],
    };
    authority = new AgentCommandAuthority({
      currentUid: process.getuid?.(),
      leaseLifetimeMs: 1_000,
      manifestService: {
        async loadForCommandDirectory(cwd) {
          return cwd === otherAgentWorkspace
            ? { ...loaded, manifest: { ...loaded.manifest, agent: { id: 'emori' } } }
            : { status: 'unmanaged', scope: { workspaceDir: cwd }, diagnostics: [] };
        },
        async loadForAgentId(agentId) {
          return agentId === 'data' ? loaded : { status: 'unresolved', diagnostics: [] };
        },
      },
      now: () => now,
      async resolveCodexAgentId(context) {
        return context.codexHome === codexHome &&
          (context.openClawStateDir === undefined || context.openClawStateDir === openClawStateDir)
          ? 'data'
          : undefined;
      },
      rootDir: join(root, 'authority'),
    });
    await authority.start();
  });

  afterEach(async () => {
    await authority.stop();
    await rm(root, { force: true, recursive: true });
  });

  it('should retain setup mode in trusted leases rather than descendant environment values', async () => {
    const check = authority.issue('data', 'check');
    const apply = authority.issue('data', 'apply');
    assert.equal(
      (await authority.resolve({ ...check, AGENT_SYSTEM_SETUP_MODE: 'apply' }, workspaceDir))
        ?.setupMode,
      'check',
    );
    assert.equal((await authority.resolve(apply, workspaceDir))?.setupMode, 'apply');
    assert.equal(
      (await authority.resolve(authority.issue('data'), workspaceDir))?.setupMode,
      undefined,
    );
  });

  it('should bind an issued capability to the active agent and admitted repository', async () => {
    const repositoryDirectory = join(localRepository, 'packages', 'task-author');
    await mkdir(repositoryDirectory, { recursive: true });
    const environment = authority.issue('data');
    assert.ok(environment?.[agentCommandAuthorityEnvironmentName]);
    assert.ok(environment?.[agentCommandCapabilityEnvironmentName]);

    const binding = await authority.resolve(environment, repositoryDirectory);

    assert.equal(binding?.agentId, 'data');
    assert.equal(binding?.workingDirectory, repositoryDirectory);
    assert.deepEqual(
      [...(binding?.admittedWorkingDirectories ?? [])].sort(),
      [workspaceDir, worktreeRoot, localRepository].sort(),
    );
  });

  it('should bind OpenClaw Codex exec descendants through the harness home', async () => {
    const binding = await authority.resolve(
      {
        CODEX_HOME: codexHome,
        CODEX_THREAD_ID: 'codex-thread-one',
        OPENCLAW_STATE_DIR: openClawStateDir,
      },
      localRepository,
    );

    assert.equal(binding?.agentId, 'data');
    assert.equal(binding?.workingDirectory, localRepository);
  });

  it('should deny an OpenClaw Codex descendant after it changes into another agent workspace', async () => {
    await assert.rejects(
      authority.resolve(
        {
          CODEX_HOME: codexHome,
          CODEX_THREAD_ID: 'codex-thread-one',
        },
        otherAgentWorkspace,
      ),
      (error: unknown) =>
        error instanceof AgentSystemToolError && error.code === 'agent_not_resolved',
    );
  });

  it('should bind an OpenClaw Codex descendant under the default state profile', async () => {
    const binding = await authority.resolve(
      { CODEX_HOME: codexHome, CODEX_THREAD_ID: 'codex-thread-one' },
      workspaceDir,
    );

    assert.equal(binding?.agentId, 'data');
    assert.equal(binding?.workingDirectory, workspaceDir);
  });

  it('should leave standalone Codex descendants unbound', async () => {
    assert.equal(
      await authority.resolve(
        { CODEX_HOME: '/user/codex-home', CODEX_THREAD_ID: 'standalone-thread' },
        workspaceDir,
      ),
      undefined,
    );
  });

  it('should fail closed for an unrecognized OpenClaw Codex home', async () => {
    await assert.rejects(
      authority.resolve(
        {
          CODEX_HOME: join(root, 'agents', 'other', 'agent', 'codex-home'),
          CODEX_THREAD_ID: 'codex-thread-one',
          OPENCLAW_STATE_DIR: openClawStateDir,
        },
        workspaceDir,
      ),
      contextFailure('codex-binding-unavailable', [root, 'codex-thread-one']),
    );
  });

  it('should deny cwd changes into another agent workspace', async () => {
    const environment = authority.issue('data');
    assert.ok(environment);

    await assert.rejects(
      authority.resolve(environment, otherAgentWorkspace),
      contextFailure('scope-rejected', [otherAgentWorkspace, ...Object.values(environment)]),
    );
  });

  it('should reject forged and expired capabilities without falling back to cwd discovery', async () => {
    const environment = authority.issue('data');
    assert.ok(environment);
    const forged = {
      ...environment,
      [agentCommandCapabilityEnvironmentName]: 'x'.repeat(43),
    };

    await assert.rejects(
      authority.resolve(forged, workspaceDir),
      contextFailure('authority-rejected', Object.values(forged)),
    );
    now += 1_001;
    await assert.rejects(
      authority.resolve(environment, workspaceDir),
      contextFailure('authority-rejected', Object.values(environment)),
    );
  });

  it('should fail closed when gateway authority is unavailable', async () => {
    await authority.stop();
    const environment = authority.issue('data');

    assert.deepEqual(environment, deniedAgentCommandEnvironment('issuer-inactive'));
    await assert.rejects(
      authority.resolve(environment, workspaceDir),
      contextFailure('issuer-inactive'),
    );
  });

  it('should report startup failure without exposing paths and recover after a successful start', async () => {
    await authority.stop();
    await chmod(join(root, 'authority'), 0o755);
    await assert.rejects(authority.start());
    assert.equal(authority.unavailableReason, 'issuer-directory-unsafe');
    await assert.rejects(
      authority.resolve(authority.issue('data'), workspaceDir),
      contextFailure('issuer-directory-unsafe', [root]),
    );
    await chmod(join(root, 'authority'), 0o700);
    await authority.start();
    assert.equal((await authority.resolve(authority.issue('data'), workspaceDir))?.agentId, 'data');
  });

  it('should decode only known denial reasons without granting authority or exposing input', async () => {
    await assert.rejects(
      authority.resolve(deniedAgentCommandEnvironment('context-unresolved'), workspaceDir),
      contextFailure('context-unresolved'),
    );
    await assert.rejects(
      authority.resolve(deniedAgentCommandEnvironment(), workspaceDir),
      contextFailure('issuer-unavailable'),
    );
    const privateValue = 'private-untrusted-detail';
    await assert.rejects(
      authority.resolve(
        {
          [agentCommandAuthorityEnvironmentName]: 'denied',
          [agentCommandCapabilityEnvironmentName]: `denied:${privateValue}`,
        },
        workspaceDir,
      ),
      contextFailure('invalid', [privateValue]),
    );
  });

  it('should classify valid outside contexts without making strict resolution permissive', async () => {
    const outside = join(root, 'host');
    await mkdir(outside);
    for (const environment of [
      authority.issue('data'),
      { CODEX_HOME: codexHome, CODEX_THREAD_ID: 'thread' },
    ]) {
      const context = await authority.classify(environment, outside);
      assert.equal(context.status, 'outside-agent-scope');
      await assert.rejects(
        authority.resolve(environment, outside),
        contextFailure('scope-rejected'),
      );
      await assert.rejects(authority.classify(environment, otherAgentWorkspace));
    }
    assert.deepEqual(await authority.classify({}, outside), { status: 'unbound' });
  });

  it('should never classify invalid authority as host context', async () => {
    const outside = join(root, 'host');
    await mkdir(outside);
    const valid = authority.issue('data');
    for (const environment of [
      { AGENT_SYSTEM_EXEC_AUTHORITY: '' },
      { ...valid, AGENT_SYSTEM_EXEC_CAPABILITY: 'x'.repeat(43) },
      { AGENT_SYSTEM_EXEC_CAPABILITY: valid.AGENT_SYSTEM_EXEC_CAPABILITY },
      deniedAgentCommandEnvironment(),
      { CODEX_THREAD_ID: '' },
      { CODEX_HOME: codexHome, CODEX_THREAD_ID: 'thread', OPENCLAW_STATE_DIR: '/wrong' },
    ])
      await assert.rejects(authority.classify(environment, outside));
    now += 2_000;
    await assert.rejects(authority.classify(valid, outside));
  });

  it('should leave ordinary operator commands unbound', async () => {
    assert.equal(await authority.resolve({}, workspaceDir), undefined);
  });

  it('should distinguish malformed context from an unreachable authority without exposing inputs', async () => {
    const privateValue = 'private-capability-value';
    await assert.rejects(
      authority.resolve({ AGENT_SYSTEM_EXEC_CAPABILITY: privateValue }, workspaceDir),
      contextFailure('invalid', [privateValue, workspaceDir]),
    );
    const environment = authority.issue('data');
    await authority.stop();
    await assert.rejects(
      authority.resolve(environment, workspaceDir),
      contextFailure('connection-failed', [root, ...Object.values(environment)]),
    );
  });

  it('should distinguish manifest rejection after a capability was issued', async () => {
    const environment = authority.issue('missing-agent');
    await assert.rejects(
      authority.resolve(environment, workspaceDir),
      contextFailure('manifest-unavailable', Object.values(environment)),
    );
  });

  it('should expose only recognized response reasons and distinguish a socket timeout', async () => {
    const authorityId = 'a'.repeat(16);
    const environment = {
      AGENT_SYSTEM_EXEC_AUTHORITY: authorityId,
      AGENT_SYSTEM_EXEC_CAPABILITY: 'b'.repeat(43),
    };
    let response: string | undefined;
    const server = createServer((socket) => {
      socket.on('error', () => socket.destroy());
      socket.once('data', () => {
        if (response !== undefined) socket.end(`${response}\n`);
      });
    });
    const socketRoot = join(root, 'authority');
    server.listen(join(socketRoot, `${authorityId}.sock`));
    await once(server, 'listening');
    const client = new AgentCommandAuthority({
      manifestService: {
        async loadForAgentId() {
          assert.fail('must not fall back');
        },
      },
      rootDir: socketRoot,
      socketTimeoutMs: 50,
    });
    try {
      for (const [wireResponse, reason] of [
        ['not-json private-value', 'response-invalid'],
        [JSON.stringify({ status: 'denied', reason: 'private-value' }), 'authority-rejected'],
        [JSON.stringify({ status: 'denied' }), 'authority-rejected'],
        [JSON.stringify({ status: 'unexpected', reason: 'scope-rejected' }), 'response-invalid'],
        [undefined, 'connection-timeout'],
      ] as const) {
        response = wireResponse;
        await assert.rejects(
          client.resolve(environment, workspaceDir),
          contextFailure(reason, ['private-value', root, ...Object.values(environment)]),
        );
      }
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });

  it('should retain the binding reason in normal cli failure output without invoking a tool', async () => {
    const stderr: string[] = [];
    let exitCode: number | undefined;
    await runAgentSystemTool({
      invocationMode: 'contextual',
      command: 'gh',
      argv: ['api', 'user', '--jq', '.login'],
      workspaceDir,
      resolveCommandContext: () =>
        authority.classify(deniedAgentCommandEnvironment(), workspaceDir),
      manifestService: {
        async loadForCommandDirectory() {
          assert.fail('must not fall back');
        },
      },
      toolRegistry: {
        invoke() {
          assert.fail('must not execute');
        },
        hostFallback() {
          assert.fail('must not fall back');
        },
      },
      toolRuntime: {} as never,
      output: {
        writeStdout() {
          assert.fail('must not write stdout');
        },
        writeStderr: (value) => stderr.push(value),
      },
      setExitCode: (value) => {
        exitCode = value;
      },
    });
    assert.equal(exitCode, 1);
    assert.match(stderr.join(''), /agent_not_resolved/u);
    assert.match(stderr.join(''), /command-context-issuer-unavailable/u);
  });

  it('should run locally only before dispatch and never replay a lost warm result', async () => {
    const calls: string[] = [];
    const execute = async (online: boolean) => {
      let code = 0;
      await runAgentSystemTool({
        invocationMode: 'contextual',
        workspaceDir,
        command: 'gh',
        argv: ['--version'],
        resolveCommandContext: async () => ({ status: 'unbound' }),
        manifestService: {
          async loadForCommandDirectory() {
            return loaded;
          },
        },
        resolveOperatorCommand: async () =>
          online
            ? {
                agentId: 'data',
                workingDirectory: workspaceDir,
                admittedWorkingDirectories: [workspaceDir],
                async executeCommand() {
                  calls.push('remote');
                  throw new Error('lost result');
                },
              }
            : undefined,
        toolRuntime: {} as never,
        toolRegistry: {
          hostFallback() {
            calls.push('host');
            return undefined;
          },
          async invoke(_name, _runtime, _args, scope) {
            calls.push(scope.source);
            return {
              kind: 'semantic',
              output: 'ok',
              auditId: 'test',
              operation: { action: 'inspect', summary: 'test', risk: 'read' },
            };
          },
        },
        output: { writeStdout() {}, writeStderr() {} },
        setExitCode(value) {
          code = value;
        },
      });
      return code;
    };
    assert.equal(await execute(false), 0);
    assert.equal(await execute(true), 1);
    assert.deepEqual(calls, ['command', 'remote']);
  });

  it('should negotiate one local operator invocation without changing descendant authority', async () => {
    await authority.stop();
    const manifestService = {
      async loadForAgentId() {
        return loaded;
      },
      async loadForCommandDirectory() {
        return loaded;
      },
    };
    let count = 0;
    authority = new AgentCommandAuthority({
      rootDir: join(root, 'authority'),
      manifestService,
      async executeCommand(command, binding) {
        assert.equal(binding.operator, true);
        count++;
        return { exitCode: 7, stdout: command.argv.join(' '), stderr: '' };
      },
    });
    await authority.start();
    const installation = { state: root, packageDir: root };
    let handler!: Parameters<
      Parameters<typeof registerOperatorCommand>[0]['registerGatewayMethod']
    >[1];
    registerOperatorCommand(
      {
        registerGatewayMethod(_name, callback) {
          handler = callback;
        },
      },
      authority,
      installation,
    );
    let admin = false;
    const resolve = operatorCommandResolver(
      authority,
      manifestService,
      installation,
      async (params) => {
        let result: Record<string, string> | undefined;
        await handler({
          client: {
            connect: { role: 'operator', scopes: [admin ? 'operator.admin' : 'operator.read'] },
          },
          params,
          respond(ok: boolean, payload?: { binding: Record<string, string> }) {
            if (!ok) throw new Error('rejected');
            result = payload?.binding;
          },
        } as never);
        return result;
      },
    );
    await assert.rejects(resolve(workspaceDir), /rejected/);
    admin = true;
    const binding = await resolve(workspaceDir);
    assert.ok(binding?.executeCommand);
    const command = { command: 'probe', argv: ['hello'] };
    const attempts = await Promise.allSettled([
      binding.executeCommand(command),
      binding.executeCommand(command),
    ]);
    assert.equal(attempts.filter((attempt) => attempt.status === 'rejected').length, 1);
    assert.equal(count, 1);
    const token = authority.issueOperator('data', workspaceDir, workspaceDir);
    await assert.rejects(authority.resolve(token, localRepository));
    const offline = operatorCommandResolver(
      authority,
      manifestService,
      installation,
      async () => undefined,
    );
    assert.equal(await offline(workspaceDir), undefined);
  });

  it('should revalidate setup execution capabilities and reject oversized requests before dispatch', async () => {
    await authority.stop();
    let calls = 0;
    authority = new AgentCommandAuthority({
      manifestService: {
        async loadForAgentId() {
          return loaded;
        },
      },
      rootDir: join(root, 'authority'),
      now: () => now,
      leaseLifetimeMs: 1_000,
      async executeCommand(command, binding) {
        calls++;
        assert.equal(binding.agentId, 'data');
        assert.equal(command.command, 'gh');
        return { exitCode: 0, stdout: 'data', stderr: '' };
      },
    });
    await authority.start();
    const environment = authority.issue('data');
    const binding = await authority.resolve(environment, workspaceDir);
    assert.ok(binding?.executeCommand);
    assert.deepEqual(await binding.executeCommand({ command: 'gh', argv: ['api', 'user'] }), {
      exitCode: 0,
      stdout: 'data',
      stderr: '',
    });
    await assert.rejects(binding.executeCommand({ command: 'gh', argv: ['x'.repeat(1_048_576)] }));
    await assert.rejects(
      binding.executeCommand({ command: 'gh', argv: [], stdin: 'x'.repeat(65_537) }),
    );
    await assert.rejects(
      authority.resolve(
        { ...environment, [agentCommandCapabilityEnvironmentName]: 'x'.repeat(43) },
        workspaceDir,
      ),
    );
    now += 1_001;
    await assert.rejects(binding.executeCommand({ command: 'gh', argv: [] }));
    assert.equal(calls, 1);
  });

  it('should abort and settle in-flight tool execution before authority disposal completes', async () => {
    await authority.stop();
    const started = Promise.withResolvers<void>();
    let disposed = false;
    authority = new AgentCommandAuthority({
      manifestService: {
        async loadForAgentId() {
          return loaded;
        },
      },
      rootDir: join(root, 'authority'),
      async executeCommand(_command, _binding, signal) {
        started.resolve();
        await new Promise<void>((resolveAbort) =>
          signal.addEventListener('abort', () => resolveAbort(), { once: true }),
        );
        disposed = true;
        return { exitCode: null, stdout: '', stderr: '' };
      },
    });
    await authority.start();
    const binding = await authority.resolve(authority.issue('data'), workspaceDir);
    assert.ok(binding?.executeCommand);
    const execution = assert.rejects(binding.executeCommand({ command: 'gh', argv: [] }));
    await started.promise;
    await authority.stop();
    await execution;
    assert.equal(disposed, true);
  });

  it('should stream stdout and stderr while input stays open and forward eof independently', async () => {
    await authority.stop();
    authority = new AgentCommandAuthority({
      manifestService: {
        async loadForAgentId() {
          return loaded;
        },
      },
      rootDir: join(root, 'authority'),
      async executeCommand(command, binding, _signal, streams) {
        assert.equal(command.command, 'git');
        assert.equal(binding.agentId, 'data');
        assert.ok(streams?.input);
        for await (const chunk of streams.input) {
          await streams.output('stdout', chunk);
          await streams.output('stderr', Buffer.from('diagnostic'));
        }
        return { exitCode: 23, stdout: '', stderr: '' };
      },
    });
    await authority.start();
    const binding = await authority.resolve(authority.issue('data'), workspaceDir);
    assert.ok(binding?.executeCommand);
    const input = new PassThrough();
    const diagnostic = Promise.withResolvers<void>();
    const bytes = Buffer.from([97, 0, 255]);
    const execution = binding.executeCommand(
      { command: 'git', argv: [] },
      {
        input,
        async output(stream, chunk) {
          if (stream === 'stdout') assert.deepEqual(chunk, bytes);
          else {
            assert.deepEqual(chunk, Buffer.from('diagnostic'));
            assert.equal(input.writableEnded, false);
            diagnostic.resolve();
          }
        },
      },
    );
    try {
      input.write(bytes);
      await Promise.race([
        diagnostic.promise,
        execution.then(() => assert.fail('exited before eof')),
      ]);
      input.end();
      assert.equal((await execution).exitCode, 23);
    } finally {
      input.destroy();
    }
  });

  it('should cancel a streamed command when the caller disconnects', async () => {
    await authority.stop();
    const started = Promise.withResolvers<void>();
    const cancelled = Promise.withResolvers<void>();
    authority = new AgentCommandAuthority({
      manifestService: {
        async loadForAgentId() {
          return loaded;
        },
      },
      rootDir: join(root, 'authority'),
      async executeCommand(_command, _binding, signal, streams) {
        assert.ok(streams?.input);
        signal.addEventListener('abort', () => cancelled.resolve(), { once: true });
        started.resolve();
        // Consume at the broker just as the process runner does.
        streams.input.on('error', () => undefined);
        streams.input.resume();
        await cancelled.promise;
        return { exitCode: null, stdout: '', stderr: '' };
      },
    });
    await authority.start();
    const binding = await authority.resolve(authority.issue('data'), workspaceDir);
    assert.ok(binding?.executeCommand);
    const controller = new AbortController();
    const input = new PassThrough();
    try {
      const execution = assert.rejects(
        binding.executeCommand(
          { command: 'git', argv: [] },
          {
            input,
            signal: controller.signal,
            async output() {},
          },
        ),
      );
      await started.promise;
      controller.abort();
      await execution;
      await cancelled.promise;
    } finally {
      controller.abort();
      input.destroy();
    }
  });

  it('should not expose tool execution on gateway binding-only authorities', async () => {
    const binding = await authority.resolve(authority.issue('data'), workspaceDir);
    assert.ok(binding);
    assert.equal(binding.executeCommand, undefined);
  });
});
