import assert from 'node:assert/strict';
import {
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
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import GoogleClient from '../tools/google/client.ts';
import GoogleStore from '../tools/google/store.ts';
import { fakeGoogle, googleConfiguration, googleValues, material } from './google-test-fixture.ts';
import sqliteAgentFixture, { seedPilotJournal } from './sqlite-agent-fixture.ts';
import type { AgentSystemCliRunRequest } from '../api/types.ts';

describe('google store', () => {
  let root = '';
  let workspace = '';
  let database: Awaited<ReturnType<typeof sqliteAgentFixture>>['installation'];
  let failWrite = false;
  async function receipts() {
    return {
      read: database.read.bind(database),
      write: async (changes: Parameters<typeof database.write>[0]) => {
        if (failWrite) throw new Error('receipt commit failed');
        await database.write(changes);
      },
    };
  }
  async function activation(home: string) {
    const { googleActivations } = await database.read({
      googleActivations: { home: await realpath(home) },
    });
    return googleActivations[0]!.value;
  }
  function store(
    root: string,
    requests: AgentSystemCliRunRequest[] = [],
    options: Parameters<typeof fakeGoogle>[1] = {},
  ) {
    return new GoogleStore(
      root,
      new GoogleClient(fakeGoogle(requests, options), {
        PATH: '/usr/bin',
        GOG_ACCESS_TOKEN: 'host-token',
        GOG_HOME: '/host',
        GOOGLE_APPLICATION_CREDENTIALS: '/host/adc',
      }),
      receipts,
    );
  }
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'google-store-'));
    workspace = join(root, 'workspace');
    await mkdir(workspace);
    ({ installation: database } = await sqliteAgentFixture(join(root, 'storage'), 'one'));
    failWrite = false;
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });
  it('should reconcile unchanged credentials without reimporting and isolate child mutations', async () => {
    const requests: AgentSystemCliRunRequest[] = [];
    const owned = store(root, requests);
    assert.equal(
      await owned.reconcile('one', googleConfiguration.account, material(), workspace),
      'created',
    );
    const directory = owned.location('one');
    const receipt = await activation(directory);
    await assert.rejects(readFile(join(directory, 'current.json')), { code: 'ENOENT' });
    requests.length = 0;
    assert.equal(
      await owned.reconcile('one', googleConfiguration.account, material(), workspace),
      'unchanged',
    );
    assert.ok(
      !requests.some(
        (request) => request.argv.includes('import') || request.argv.includes('credentials'),
      ),
    );
    const lease = await owned.acquire('one', googleConfiguration.account, material());
    const home = lease.environment.HOME!;
    await writeFile(join(lease.environment.GOG_CONFIG_DIR!, 'config.json'), 'mutated');
    await lease.dispose();
    await assert.rejects(readFile(join(home, 'config', 'config.json')));
    assert.equal(await owned.inspect('one', googleConfiguration.account, material()), 'ready');
    assert.deepEqual(await activation(directory), receipt);
    for (const request of requests) {
      assert.equal(request.environment.GOG_ACCESS_TOKEN, undefined);
      assert.equal(request.environment.GOOGLE_APPLICATION_CREDENTIALS, undefined);
      assert.equal(request.environment.GOG_KEYRING_BACKEND, 'file');
      assert.ok(!request.argv.join(' ').includes('refresh-secret'));
    }
  });
  it('should keep two agent accounts and keyrings separate and reconcile password changes', async () => {
    const owned = store(root);
    const two = { ...googleConfiguration, account: 'two@example.com' };
    const twoMaterial = material(two, {
      ...googleValues,
      TOKEN: JSON.stringify({ email: two.account, refresh_token: 'two-refresh' }),
      PASSWORD: 'two-password',
    });
    await owned.reconcile('one', googleConfiguration.account, material(), workspace);
    await owned.reconcile('two', two.account, twoMaterial, workspace);
    const first = await owned.acquire('one', googleConfiguration.account, material());
    const second = await owned.acquire('two', two.account, twoMaterial);
    try {
      assert.notEqual(first.environment.GOG_DATA_DIR, second.environment.GOG_DATA_DIR);
      assert.equal(first.environment.GOG_KEYRING_PASSWORD, 'keyring-secret');
      assert.equal(second.environment.GOG_KEYRING_PASSWORD, 'two-password');
    } finally {
      await first.dispose();
      await second.dispose();
    }
    const changed = material(googleConfiguration, { ...googleValues, PASSWORD: 'new-password' });
    assert.equal(
      await owned.reconcile('one', googleConfiguration.account, changed, workspace),
      'updated',
    );
    assert.equal(await owned.inspect('one', googleConfiguration.account, material()), 'drift');
  });
  it('should preserve the active generation after identity or import failure and reject unsafe state', async () => {
    const owned = store(root);
    await owned.reconcile('one', googleConfiguration.account, material(), workspace);
    const directory = owned.location('one');
    const before = await activation(directory);
    const changed = material(googleConfiguration, { ...googleValues, PASSWORD: 'new-password' });
    await assert.rejects(
      store(root, [], { account: 'other@example.com' }).reconcile(
        'one',
        googleConfiguration.account,
        changed,
        workspace,
      ),
      { code: 'tool_identity_mismatch' },
    );
    assert.deepEqual(await activation(directory), before);
    const generation = before.generation;
    await symlink(
      '/etc/passwd',
      join(root, 'one', 'tools', 'gog', generation, 'data', 'unexpected'),
    );
    await assert.rejects(owned.acquire('one', googleConfiguration.account, material()));
    assert.deepEqual(await readdir(directory), [generation]);
  });
  it('should honor a declared home and host precedence while refusing cross-agent reuse', async () => {
    const owned = store(root);
    const home = join(root, 'declared-home');
    await owned.reconcile('one', googleConfiguration.account, material(), workspace, [], home);
    assert.equal((await activation(home)).agentId, 'one');
    await assert.rejects(readFile(join(home, 'current.json')), { code: 'ENOENT' });
    const lease = await owned.acquire(
      'one',
      googleConfiguration.account,
      material(),
      workspace,
      [],
      undefined,
      home,
    );
    try {
      assert.equal(lease.environment.GOG_HOME, lease.environment.HOME);
    } finally {
      await lease.dispose();
    }
    await assert.rejects(
      owned.reconcile('two', googleConfiguration.account, material(), workspace, [], home),
      { code: 'tool_identity_mismatch' },
    );
    const hostHome = join(root, 'host-home');
    const host = new GoogleStore(
      undefined,
      new GoogleClient(fakeGoogle(), { PATH: '/usr/bin' }),
      receipts,
      undefined,
      hostHome,
    );
    await host.reconcile('one', googleConfiguration.account, material(), workspace, [], home);
    assert.equal(
      await host.inspect('one', googleConfiguration.account, material(), 'relative-ignored'),
      'ready',
    );
    assert.notEqual((await activation(home)).generation, (await activation(hostHome)).generation);
    await assert.rejects(
      owned.reconcile('one', googleConfiguration.account, material(), workspace, [], 'relative'),
      { code: 'configuration_unavailable' },
    );
    await assert.rejects(
      owned.reconcile(
        'one',
        googleConfiguration.account,
        material(),
        workspace,
        [],
        join(workspace, 'private'),
      ),
      { code: 'configuration_unavailable' },
    );
    await assert.rejects(
      owned.reconcile('one', googleConfiguration.account, material(), workspace, [], '/'),
      { code: 'configuration_unavailable' },
    );
  });
  it('should reject a home hidden inside a workspace through a symlink', async () => {
    const alias = join(root, 'workspace-alias');
    await symlink(workspace, alias);
    await assert.rejects(
      store(root).reconcile(
        'one',
        googleConfiguration.account,
        material(),
        workspace,
        [],
        join(alias, 'gog'),
      ),
      { code: 'configuration_unavailable' },
    );
  });
  it('should serialize installation and leave the winning credentials usable', async () => {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const resume = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runner = fakeGoogle();
    let first = true;
    const owned = new GoogleStore(
      root,
      new GoogleClient(
        async (request) => {
          if (first) {
            first = false;
            enter();
            await resume;
          }
          return runner(request);
        },
        { PATH: '/usr/bin' },
      ),
      receipts,
    );
    const installing = owned.reconcile('one', googleConfiguration.account, material(), workspace);
    await entered;
    try {
      await assert.rejects(
        owned.reconcile('one', googleConfiguration.account, material(), workspace),
        /installation is busy/u,
      );
    } finally {
      release();
    }
    assert.equal(await installing, 'created');
    assert.equal(await owned.inspect('one', googleConfiguration.account, material()), 'ready');
    assert.equal(
      await owned.reconcile('one', googleConfiguration.account, material(), workspace),
      'unchanged',
    );
  });
  it('should retry legacy receipt import without replacing working OAuth state', async () => {
    const requests: AgentSystemCliRunRequest[] = [];
    const owned = store(root, requests);
    const home = join(root, 'legacy-home');
    const install = () =>
      owned.reconcile('one', googleConfiguration.account, material(), workspace, [], home);
    await install();
    const receipt = await activation(home);
    const generation = join(home, receipt.generation, 'data');
    const authorization = await readFile(join(generation, 'keyring', 'authorization'));
    const credentials = await readFile(join(generation, 'credentials.json'));
    const legacyPath = join(home, 'current.json');
    await writeFile(legacyPath, JSON.stringify(receipt), { mode: 0o600 });
    await database.write([
      { table: 'googleActivations', action: 'remove', key: { home: await realpath(home) } },
    ]);
    requests.length = 0;

    failWrite = true;
    await assert.rejects(install(), /receipt commit failed/u);
    assert.deepEqual(JSON.parse(await readFile(legacyPath, 'utf8')), receipt);
    assert.deepEqual(await database.read({ googleActivations: {} }), { googleActivations: [] });
    failWrite = false;
    await assert.rejects(
      owned.reconcile('two', googleConfiguration.account, material(), workspace, [], home),
      { code: 'tool_identity_mismatch' },
    );
    assert.equal(await install(), 'unchanged');
    {
      using db = new DatabaseSync(join(root, 'storage', 'instance', 'agent-system.sqlite'));
      seedPilotJournal(db, 'installation');
    }
    assert.equal((await database.install()).status, 'updated');
    assert.equal(await install(), 'unchanged');
    assert.deepEqual(await activation(home), receipt);
    assert.deepEqual(await readdir(home), [receipt.generation]);
    assert.deepEqual(await readFile(join(generation, 'keyring', 'authorization')), authorization);
    assert.deepEqual(await readFile(join(generation, 'credentials.json')), credentials);
    assert.equal(
      await owned.inspect('one', googleConfiguration.account, material(), home),
      'ready',
    );
    assert.ok(!requests.some((request) => request.argv.includes('auth')));
  });
  it('should accept reviewed versions and subsequent stable minor and patch releases', async () => {
    for (const version of [
      'v0.42.0',
      'v0.43.0 (test)',
      'gog v0.43.1',
      'gogcli 0.44.0',
      'v0.100.0+build.1',
    ])
      await new GoogleClient(fakeGoogle([], { version }), {}).checkVersion(
        {},
        workspace,
        googleConfiguration.account,
      );
  });
  it('should reject older, prerelease, major and unrecognized versions', async () => {
    for (const version of ['v0.41.99', 'v0.43.0-dev', 'v0.44.0-rc.1', 'v1.0.0', 'unknown'])
      await assert.rejects(
        new GoogleClient(fakeGoogle([], { version }), {}).checkVersion(
          {},
          workspace,
          googleConfiguration.account,
        ),
        { code: 'tool_unavailable' },
      );
  });
  it('should distinguish revoked authorization and refuse an unsupported executable version', async () => {
    await assert.rejects(
      store(root, [], { exitCode: 4 }).reconcile(
        'one',
        googleConfiguration.account,
        material(),
        workspace,
      ),
      { credentialRejected: true },
    );
    await assert.rejects(
      store(root, [], { version: 'v1.0.0' }).reconcile(
        'one',
        googleConfiguration.account,
        material(),
        workspace,
      ),
      { code: 'tool_unavailable' },
    );
    assert.equal(
      await store(root).inspect('one', googleConfiguration.account, material()),
      'missing',
    );
  });
});
