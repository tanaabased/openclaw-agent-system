import assert from 'node:assert/strict';
import { stat } from 'node:fs/promises';
import { dirname } from 'node:path';

import AgentSystemToolError from '../api/error.ts';
import GitSshResourceService from '../tools/git/ssh-resource-service.ts';
import type { CredentialCommandOptions } from '../credentials/run-command.ts';

const privateKey =
  '-----BEGIN OPENSSH PRIVATE KEY-----\nprivate\n-----END OPENSSH PRIVATE KEY-----';
const secondPrivateKey =
  '-----BEGIN OPENSSH PRIVATE KEY-----\nsecond-private\n-----END OPENSSH PRIVATE KEY-----';
const publicKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest agent-system';
const secondPublicKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAISecond agent-system';
const helperPaths = {
  authenticationLauncherPath: '/package/bin/agent-system-ssh',
  signingKeyLauncherPath: '/package/bin/agent-system-ssh-signing-key',
  signingProgramPath: '/package/bin/agent-system-ssh-keygen',
};

describe('tools/git/ssh-resource-service', () => {
  it('should use a private short socket directory when native exec supplies a long tmpdir', async function () {
    if (process.platform === 'win32') this.skip();
    const previous = process.env.TMPDIR;
    const longRoot = `/tmp/${'nested-worktree/'.repeat(9)}.openclaw/tmp`;
    let socketPath: string | undefined;
    let mode: number | undefined;
    const service = new GitSshResourceService({
      ...helperPaths,
      baseEnvironment: { TMPDIR: longRoot },
      resolveExecutable: async (name) => `/system/bin/${name}`,
      loadPrivateKeys: async () => [privateKey],
      startAgent: async (options) => {
        socketPath = options.socketPath;
        mode = (await stat(dirname(options.socketPath))).mode & 0o777;
        throw new Error('stop before loading keys');
      },
    });

    try {
      process.env.TMPDIR = longRoot;
      await assert.rejects(
        service.acquire(
          { authentication: { privateKeys: [{ fromEnvironment: 'GIT_SSH_PRIVATE_KEY' }] } },
          { resolveEnvironment: () => undefined, workspaceDir: '/workspace' },
        ),
        { code: 'credential_unavailable' },
      );
      assert.ok(socketPath);
      assert.ok(Buffer.byteLength(socketPath) <= 103);
      assert.equal(mode, 0o700);
      await assert.rejects(stat(dirname(socketPath)), { code: 'ENOENT' });
    } finally {
      if (previous === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previous;
    }
  });

  it('should load every private key without exposing private material to git', async () => {
    const events: string[] = [];
    const commands: CredentialCommandOptions[] = [];
    const writes = new Map<string, string>();
    const service = new GitSshResourceService({
      ...helperPaths,
      baseEnvironment: { HOME: '/home/data', PATH: '/system/bin', SHOULD_NOT_INHERIT: 'private' },
      createTemporaryDirectory: async () => {
        events.push('create');
        return '/tmp/as-ssh-test';
      },
      loadPrivateKeys: async (_sources, context) => {
        assert.equal(context.resolveEnvironment('GIT_SSH_PRIVATE_KEY'), privateKey);
        assert.equal(context.resolveEnvironment('OP_SSH_PRIVATE_KEY'), secondPrivateKey);
        return [privateKey, secondPrivateKey];
      },
      removeTemporaryDirectory: async (path) => {
        events.push(`remove:${path}`);
      },
      resolveExecutable: async (name) => `/system/bin/${name}`,
      async runCommand(options) {
        commands.push(options);
        return options.args[0] === '-L'
          ? {
              exitCode: 0,
              status: 'completed',
              stderr: Buffer.alloc(0),
              stdout: Buffer.from(`${publicKey}\n${secondPublicKey}\n`),
            }
          : {
              exitCode: 0,
              status: 'completed',
              stderr: Buffer.alloc(0),
              stdout: Buffer.alloc(0),
            };
      },
      secureTemporaryDirectory: async (path) => {
        events.push(`secure:${path}`);
      },
      startAgent: async (options) => {
        events.push(`start:${options.executable}:${options.socketPath}`);
        assert.equal(options.environment.SHOULD_NOT_INHERIT, undefined);
        return {
          dispose: async () => {
            events.push('stop');
          },
          socketPath: options.socketPath,
        };
      },
      writePrivateFile: async (path, contents) => {
        writes.set(path, contents);
      },
    });

    const lease = await service.acquire(
      {
        authentication: {
          privateKeys: [
            { fromEnvironment: 'GIT_SSH_PRIVATE_KEY' },
            { fromEnvironment: 'OP_SSH_PRIVATE_KEY' },
          ],
        },
      },
      {
        resolveEnvironment: (name) =>
          name === 'GIT_SSH_PRIVATE_KEY'
            ? privateKey
            : name === 'OP_SSH_PRIVATE_KEY'
              ? secondPrivateKey
              : undefined,
        workspaceDir: '/workspace',
      },
    );

    assert.deepEqual(lease.environment, {
      AGENT_SYSTEM_SSH_CONFIG: '/tmp/as-ssh-test/c',
      AGENT_SYSTEM_SSH_EXECUTABLE: '/system/bin/ssh',
      GIT_SSH: '/package/bin/agent-system-ssh',
      GIT_SSH_VARIANT: 'ssh',
      SSH_ASKPASS_REQUIRE: 'never',
    });
    assert.deepEqual(lease.sensitiveValues, [privateKey, secondPrivateKey]);
    assert.deepEqual(
      commands.map(({ args, command }) => ({ args, command })),
      [
        { args: ['-'], command: '/system/bin/ssh-add' },
        { args: ['-'], command: '/system/bin/ssh-add' },
        { args: ['-L'], command: '/system/bin/ssh-add' },
      ],
    );
    assert.equal(commands[0]?.input, `${privateKey}\n`);
    assert.equal(commands[1]?.input, `${secondPrivateKey}\n`);
    assert.equal(commands[0]?.environment?.SSH_AUTH_SOCK, '/tmp/as-ssh-test/a');
    assert.equal(commands[0]?.environment?.SHOULD_NOT_INHERIT, undefined);
    assert.equal(writes.get('/tmp/as-ssh-test/k0.pub'), `${publicKey}\n`);
    assert.equal(writes.get('/tmp/as-ssh-test/k1.pub'), `${secondPublicKey}\n`);
    const sshConfig = writes.get('/tmp/as-ssh-test/c') ?? '';
    assert.match(sshConfig, /IdentitiesOnly yes/u);
    assert.match(sshConfig, /IdentityAgent "\/tmp\/as-ssh-test\/a"/u);
    assert.match(sshConfig, /IdentityFile "\/tmp\/as-ssh-test\/k0\.pub"/u);
    assert.match(sshConfig, /IdentityFile "\/tmp\/as-ssh-test\/k1\.pub"/u);
    assert.equal(
      [...writes.values()].some(
        (value) => value.includes(privateKey) || value.includes(secondPrivateKey),
      ),
      false,
    );

    await lease.dispose();
    assert.deepEqual(events.slice(-2), ['stop', 'remove:/tmp/as-ssh-test']);
  });

  it('should clean partial resources and return a stable error for locked keys', async () => {
    const events: string[] = [];
    const service = new GitSshResourceService({
      ...helperPaths,
      baseEnvironment: { PATH: '/system/bin' },
      createTemporaryDirectory: async () => '/tmp/as-ssh-test',
      loadPrivateKeys: async () => [privateKey],
      removeTemporaryDirectory: async () => {
        events.push('remove');
      },
      resolveExecutable: async (name) => `/system/bin/${name}`,
      runCommand: async () => ({
        exitCode: 1,
        status: 'completed',
        stderr: Buffer.from('Enter passphrase for private key'),
        stdout: Buffer.alloc(0),
      }),
      secureTemporaryDirectory: async () => undefined,
      startAgent: async (options) => ({
        dispose: async () => {
          events.push('stop');
        },
        socketPath: options.socketPath,
      }),
      writePrivateFile: async () => undefined,
    });

    await assert.rejects(
      service.acquire(
        {
          authentication: {
            privateKeys: [{ fromEnvironment: 'GIT_SSH_PRIVATE_KEY' }],
          },
        },
        { resolveEnvironment: () => privateKey, workspaceDir: '/workspace' },
      ),
      (error: unknown) =>
        error instanceof AgentSystemToolError && error.code === 'credential_unavailable',
    );
    assert.deepEqual(events, ['stop', 'remove']);
  });

  it('should project one environment-bound signing key without ssh authentication', async () => {
    const commands: CredentialCommandOptions[] = [];
    const executables: string[] = [];
    const service = new GitSshResourceService({
      ...helperPaths,
      baseEnvironment: { PATH: '/system/bin' },
      createTemporaryDirectory: async () => '/tmp/as-signing-test',
      loadPrivateKeys: async (sources) => {
        assert.deepEqual(sources, [{ fromEnvironment: 'GIT_SIGNING_KEY' }]);
        return [privateKey];
      },
      removeTemporaryDirectory: async () => undefined,
      resolveExecutable: async (name) => {
        executables.push(name);
        return `/system/bin/${name}`;
      },
      async runCommand(options) {
        commands.push(options);
        return options.args[0] === '-L'
          ? {
              exitCode: 0,
              status: 'completed',
              stderr: Buffer.alloc(0),
              stdout: Buffer.from(`${publicKey}\n`),
            }
          : {
              exitCode: 0,
              status: 'completed',
              stderr: Buffer.alloc(0),
              stdout: Buffer.alloc(0),
            };
      },
      secureTemporaryDirectory: async () => undefined,
      startAgent: async (options) => ({
        dispose: async () => undefined,
        socketPath: options.socketPath,
      }),
      writePrivateFile: async () => undefined,
    });

    const lease = await service.acquire(
      { signing: { gitConfigurationOffset: 8, key: 'GIT_SIGNING_KEY' } },
      { resolveEnvironment: () => privateKey, workspaceDir: '/workspace' },
    );

    assert.deepEqual(executables, ['ssh-agent', 'ssh-add', 'ssh-keygen']);
    assert.equal(lease.environment?.GIT_SSH, undefined);
    assert.deepEqual(lease.environment, {
      AGENT_SYSTEM_SSH_ADD_EXECUTABLE: '/system/bin/ssh-add',
      AGENT_SYSTEM_SSH_KEYGEN_EXECUTABLE: '/system/bin/ssh-keygen',
      AGENT_SYSTEM_SSH_SIGNING_SOCKET: '/tmp/as-signing-test/s',
      GIT_CONFIG_COUNT: '10',
      GIT_CONFIG_KEY_8: 'gpg.ssh.defaultKeyCommand',
      GIT_CONFIG_KEY_9: 'gpg.ssh.program',
      GIT_CONFIG_VALUE_8: "'/package/bin/agent-system-ssh-signing-key'",
      GIT_CONFIG_VALUE_9: '/package/bin/agent-system-ssh-keygen',
      SSH_ASKPASS_REQUIRE: 'never',
    });
    assert.equal(commands[0]?.input, `${privateKey}\n`);
    assert.deepEqual(lease.sensitiveValues, [privateKey]);
    await lease.dispose();
  });

  it('should keep a distinct signing key out of remote authentication selectors', async () => {
    const writes = new Map<string, string>();
    const sockets: string[] = [];
    const service = new GitSshResourceService({
      ...helperPaths,
      baseEnvironment: { PATH: '/system/bin' },
      createTemporaryDirectory: async () => '/tmp/as-combined-test',
      loadPrivateKeys: async (sources) =>
        sources[0] && 'fromEnvironment' in sources[0] && sources[0].fromEnvironment === 'AUTH_KEY'
          ? [privateKey]
          : [secondPrivateKey],
      removeTemporaryDirectory: async () => undefined,
      resolveExecutable: async (name) => `/system/bin/${name}`,
      async runCommand(options) {
        return options.args[0] === '-L'
          ? {
              exitCode: 0,
              status: 'completed',
              stderr: Buffer.alloc(0),
              stdout: Buffer.from(
                `${options.environment?.SSH_AUTH_SOCK?.endsWith('/s') ? secondPublicKey : publicKey}\n`,
              ),
            }
          : {
              exitCode: 0,
              status: 'completed',
              stderr: Buffer.alloc(0),
              stdout: Buffer.alloc(0),
            };
      },
      secureTemporaryDirectory: async () => undefined,
      startAgent: async (options) => {
        sockets.push(options.socketPath);
        return { dispose: async () => undefined, socketPath: options.socketPath };
      },
      writePrivateFile: async (path, contents) => {
        writes.set(path, contents);
      },
    });

    const lease = await service.acquire(
      {
        authentication: { privateKeys: [{ fromEnvironment: 'AUTH_KEY' }] },
        signing: { gitConfigurationOffset: 8, key: 'SIGNING_KEY' },
      },
      { resolveEnvironment: () => privateKey, workspaceDir: '/workspace' },
    );

    assert.deepEqual(sockets, ['/tmp/as-combined-test/a', '/tmp/as-combined-test/s']);
    assert.equal(writes.get('/tmp/as-combined-test/k0.pub'), `${publicKey}\n`);
    assert.equal(
      [...writes]
        .filter(([path]) => path.endsWith('.pub'))
        .some(([, value]) => value.includes(secondPublicKey)),
      false,
    );
    assert.match(writes.get('/tmp/as-combined-test/c') ?? '', /IdentityFile/u);
    assert.equal(lease.environment?.GIT_SSH, '/package/bin/agent-system-ssh');
    assert.equal(lease.environment?.GIT_CONFIG_KEY_8, 'gpg.ssh.defaultKeyCommand');
    assert.equal(lease.environment?.AGENT_SYSTEM_SSH_SIGNING_SOCKET, '/tmp/as-combined-test/s');
    assert.equal(lease.environment?.SSH_AUTH_SOCK, undefined);
    await lease.dispose();
  });
});
