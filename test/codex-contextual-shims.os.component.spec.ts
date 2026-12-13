import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { buffer } from 'node:stream/consumers';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { stringify } from 'yaml';

import { bindCodexWorkspace } from '../agent/identity/codex-workspace-binding.ts';
import { installCodexSetup } from '../agent/lifecycle/codex-setup.ts';
import declaredShims from '../paths/declared-shims.ts';
import { selectCodexTaskContext } from '../agent/tasks/context/codex-task-context.ts';
import { googleValues } from './google-test-fixture.ts';

describe('standalone contextual commands', () => {
  let root: string,
    workspace: string,
    host: string,
    profile: string,
    data: string,
    bin: string,
    shims: string;
  let env: NodeJS.ProcessEnv;
  const commands = ['git', 'gh', 'gog'];
  const runtime = resolve('dist/codex/codex-runtime.js');
  const run = (cwd: string, command: string, args: string[], input = '') =>
    spawnSync(command, args, { cwd, env, encoding: 'utf8', input, timeout: 10000 });
  function ok(cwd: string, command: string, args: string[]) {
    const result = run(cwd, command, args);
    assert.equal(result.status, 0, result.stderr || String(result.error));
    return result.stdout.trim();
  }
  async function script(name: string, body: string) {
    await writeFile(join(bin, name), '#!/bin/sh\nset -eu\n' + body + '\n', { mode: 0o700 });
  }
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'contextual-')));
    workspace = join(root, 'workspace');
    host = join(root, 'host');
    bin = join(root, 'bin');
    profile = join(root, 'profile');
    data = join(profile, 'plugins', 'data', 'agent-system-fixture');
    shims = join(data, 'declared-bin');
    await Promise.all(
      [workspace, host, bin, data].map((p) => mkdir(p, { recursive: true, mode: 0o700 })),
    );
    env = {
      HOME: host,
      CODEX_HOME: profile,
      PATH: [shims, bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
    };
    await writeFile(join(host, '.gitconfig'), '[user]\n name = Host\n email = host@example.test\n');
    const identityFixture = join(root, 'github-identity.mjs');
    await writeFile(
      identityFixture,
      `
      import assert from 'node:assert/strict';
      globalThis.fetch = async (url, init) => {
        assert.equal(url, 'https://api.github.com/user');
        assert.equal(new Headers(init.headers).get('authorization'), 'Bearer fixture-token');
        return Response.json({ login: 'manager', node_id: 'M' });
      };
    `,
    );
    await script(
      'agent-system',
      'exec "' +
        process.execPath +
        '" --import "' +
        identityFixture +
        '" "' +
        runtime +
        '" operator --plugin-data "' +
        data +
        '" "$@"',
    );
    await script(
      'gh',
      `if [ -z "\${GH_TOKEN:-}" ]; then echo host >> "${host}/calls"; echo '{"login":"host","node_id":"H"}'; exit; fi
test "$GH_TOKEN" = fixture-token
test -f "$GH_CONFIG_DIR/config.yml"
case "$1 $2" in
'api user') echo '{"login":"manager","node_id":"M"}';;
'repo view') git -c fixture.lookup=native config fixture.lookup; printf '%s\\n' "$3"; cat; echo diagnostic >&2; exit 17;;
esac`,
    );
    await script(
      'gog',
      `if [ -z "\${GOG_DATA_DIR:-}" ]; then echo host >> "${host}/calls"; echo host; exit; fi
umask 077
case " $* " in
*' --version '*) echo v0.43.0;;
*' credentials '*) mkdir "$GOG_DATA_DIR/keyring"; cat > "$GOG_DATA_DIR/credentials.json";;
*' import '*) cat > "$GOG_DATA_DIR/keyring/token";;
*' oauth2.userinfo.get '*) if test -f "${host}/mismatch"; then echo '{"email":"wrong@example.test","verified_email":true}'; exit; fi; grep -q refresh-secret "$GOG_DATA_DIR/keyring/token"; echo '{"email":"one@example.com","verified_email":true}';;
*' drive ls '*) if test -f "${host}/mismatch"; then echo unexpected >> "${host}/calls"; fi; echo one@example.com;;
esac`,
    );
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });
  async function configure(
    git: Record<string, unknown> = {},
    extraValues: Record<string, string> = {},
  ) {
    await writeFile(
      join(workspace, 'agent.yaml'),
      stringify({
        'schema-version': 1,
        agent: { id: 'fixture', name: 'Managed', email: 'one@example.com' },
        environment: { set: { ...googleValues, AUTH: 'fixture-token', ...extraValues } },
        git: { worktrees: { root: 'trees' }, ...git },
        github: { username: 'manager', token: 'AUTH', policy: { releases: 'deny' } },
        google: {
          'oauth-client': 'CLIENT',
          'oauth-token': 'TOKEN',
          'keyring-password': 'PASSWORD',
        },
      }),
    );
    assert.equal((await bindCodexWorkspace(data, workspace)).status, 'bound');
    await installCodexSetup(data, undefined, { codexHome: profile, baseEnvironment: env });
    await declaredShims(shims, join(bin, 'agent-system'), commands, true, profile, commands);
  }
  async function configuredRepositories() {
    ok(workspace, 'git', ['init', '-q']);
    ok(workspace, 'git', ['commit', '--allow-empty', '-qm', 'fixture']);
    const tree = join(workspace, 'trees', 'repo', 'feature');
    ok(workspace, 'git', ['worktree', 'add', '--detach', tree]);
    await configure();
    ok(host, 'git', ['init', '-q']);
    await writeFile(
      join(host, 'agent.yaml'),
      'schema-version: 1\nagent: { id: other, name: Other }\n',
    );
    return tree;
  }
  it('uses the bound accounts in the workspace, linked checkout and another agent repository', async () => {
    const tree = await configuredRepositories();
    for (const cwd of [workspace, tree, host]) {
      assert.equal(ok(cwd, 'git', ['config', 'user.name']), 'Managed');
      assert.equal(JSON.parse(ok(cwd, 'gh', ['api', 'user'])).login, 'manager');
      assert.equal(ok(cwd, 'gog', ['drive', 'ls']), 'one@example.com');
    }
  });
  it('preserves nested command arguments and rejects account and policy overrides', async () => {
    const tree = await configuredRepositories();
    // A real gh may share its bin directory with an alias into a different profile.
    const other = join(root, 'other/plugins/data/agent-system-other/declared-bin');
    await mkdir(other, { recursive: true });
    await writeFile(join(other, 'git'), '#!/bin/sh\nexit 91\n', { mode: 0o700 });
    await symlink(join(other, 'git'), join(bin, 'git'));
    const nested = run(tree, 'gh', ['repo', 'view', 'two words; literal'], 'input\n');
    assert.equal(nested.status, 17, nested.stderr);
    assert.equal(nested.stdout, 'native\ntwo words; literal\ninput\n');
    assert.equal(nested.stderr, 'diagnostic\n');
    await rm(join(bin, 'git'));
    assert.equal(
      JSON.parse(ok(host, 'agent-system', ['tool', 'gh', '--', 'api', 'user'])).login,
      'manager',
    );
    for (const [cmd, ...args] of [
      ['gh', 'release', 'create', 'v1'],
      ['gog', '--account=other', 'drive', 'ls'],
      ['git', 'commit', '--author=Other <other@test>'],
      ['gog', 'drive', 'download', 'id', '--out', join(host, 'file')],
    ]) {
      assert.notEqual(run(tree, cmd!, args).status, 0);
    }
    assert.notEqual(run(host, 'gog', ['drive', 'upload', 'agent.yaml']).status, 0);
    await writeFile(join(host, 'mismatch'), 'yes');
    assert.notEqual(run(tree, 'gog', ['drive', 'ls']).status, 0);
    assert.notEqual(run(host, 'gh', ['release', 'create', 'v1']).status, 0);
    await assert.rejects(readFile(join(host, 'calls')), { code: 'ENOENT' });
  });
  it('resolves leading git -C directories with the bound identity in the target repository', async () => {
    ok(host, 'git', ['init', '-q']);
    ok(host, 'git', ['remote', 'add', 'origin', 'https://example.test/mercury.git']);
    ok(workspace, 'git', ['init', '-q']);
    await writeFile(join(host, 'tracked file'), 'fixture');
    ok(host, 'git', ['add', 'tracked file']);
    await configure();
    const name = ['config', 'user.name'];
    assert.equal(ok(host, 'git', ['-C', workspace, ...name]), 'Managed');
    assert.equal(ok(workspace, 'git', ['-C', '..', '-C', 'host', '-C', '', ...name]), 'Managed');
    for (const args of [
      ['config', '--get', 'remote.origin.url'],
      ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    ]) {
      assert.equal(ok(workspace, 'git', ['-C', host, ...args]), ok(host, 'git', args));
    }
    assert.notEqual(
      run(host, 'git', ['-C', workspace, '-c', 'user.name=Other', ...name]).status,
      0,
    );
    assert.notEqual(run(workspace, 'git', ['-C']).status, 0);
    assert.notEqual(run(workspace, 'git', ['-C', 'missing', '-C', host, ...name]).status, 0);
    assert.equal(
      ok(workspace, 'agent-system', ['tool', 'git', '--', '-C', host, ...name]),
      'Managed',
    );
  });
  it('lists tracked files while caller stdin is still open', async () => {
    ok(workspace, 'git', ['init', '-q']);
    await writeFile(join(workspace, 'tracked file'), 'fixture');
    ok(workspace, 'git', ['add', 'tracked file']);
    await configure();

    const args = ['ls-files', '--cached', '-z'];
    assert.equal(ok(workspace, 'git', args), 'tracked file\0');

    const child = spawn('git', args, {
      cwd: workspace,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const closed = once(child, 'close');
    const output = buffer(child.stdout);
    const errors = buffer(child.stderr);
    const deadline = AbortSignal.timeout(3000);
    try {
      const [status, signal] = await once(child, 'exit', { signal: deadline }).catch((error) => {
        if (!deadline.aborted) throw error;
        assert.fail('managed git did not exit while its stdin pipe stayed open');
      });
      assert.equal(status, 0, String(await errors));
      assert.equal(signal, null);
      assert.deepEqual(await output, Buffer.from('tracked file\0'));
    } finally {
      child.stdin.destroy();
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await Promise.allSettled([closed, output, errors]);
    }
  });
  it('admits local google files only in a verified worktree or the bound workspace', async () => {
    const checkout = join(root, 'native-worktree');
    ok(workspace, 'git', ['init', '-q']);
    ok(workspace, 'git', ['commit', '--allow-empty', '-qm', 'fixture']);
    ok(workspace, 'git', ['worktree', 'add', '--detach', checkout]);
    const foreign = join(root, 'foreign-worktree');
    ok(workspace, 'git', ['worktree', 'add', '--detach', foreign]);
    const nested = join(foreign, 'nested');
    ok(foreign, 'git', ['init', '-q', nested]);
    const revision = ok(workspace, 'git', ['rev-parse', 'HEAD']);
    await configure();
    const { journal, digest } = await selectCodexTaskContext(
      data,
      { codexHome: profile },
      { resolvePolicy: false, inspectionOnly: true },
    );
    await journal.exclusive(async (state, save) => {
      state.records.push({
        id: 'b'.repeat(64),
        intakeId: 'b'.repeat(64),
        issueKey: 'a'.repeat(64),
        createdAt: 1,
        manifestDigest: digest,
        sourceThreadId: 'fixture',
        threadId: 'child',
        worktree: checkout,
        project: {
          id: 'project',
          path: workspace,
          commonDir: join(workspace, '.git'),
          ref: 'HEAD',
          commit: revision,
        },
      });
      await save();
    });
    const upload = ['drive', 'upload', 'sample.txt'];
    await writeFile(join(checkout, 'sample.txt'), 'fixture');
    await writeFile(join(nested, 'sample.txt'), 'fixture');
    assert.notEqual(run(checkout, 'gog', upload).status, 0);
    await journal.exclusive(async (state, save) => {
      Object.assign(state.records[0]!, { dispatchedAt: 2, effective: { status: 'verified' } });
      await save();
    });
    ok(checkout, 'gog', upload);
    await rm(join(checkout, '.git'));
    assert.notEqual(run(checkout, 'gog', upload).status, 0);
    // A repository nested in an unowned linked checkout still has uncertain scope.
    assert.notEqual(run(nested, 'gog', upload).status, 0);
    await assert.rejects(readFile(join(host, 'calls')), { code: 'ENOENT' });
  });
  it('signs with the manifest key and supplies the configured ssh authentication identity', async () => {
    const key = join(host, 'fixture-key');
    ok(host, 'ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
    const pub = (await readFile(key + '.pub', 'utf8')).trim();
    ok(workspace, 'git', ['init', '-q']);
    await writeFile(join(workspace, 'signers'), 'one@example.com ' + pub + '\n');
    await configure(
      {
        signing: { key: 'SIGN', 'allowed-signers-file': 'signers' },
        ssh: { 'private-keys': { path: key } },
      },
      { SIGN: await readFile(key, 'utf8') },
    );
    ok(workspace, 'git', ['commit', '--allow-empty', '-m', 'signed fixture']);
    assert.equal(
      ok(workspace, 'git', ['log', '-1', '--format=%an <%ae> %cn <%ce> %G? %GF']),
      'Managed <one@example.com> Managed <one@example.com> G ' +
        ok(host, 'ssh-keygen', ['-lf', key + '.pub']).split(' ')[1],
    );
    assert.notEqual(
      run(workspace, 'git', ['commit', '--no-gpg-sign', '--allow-empty', '-m', 'rejected']).status,
      0,
    );
    // Observe the key available to the SSH transport without contacting a server.
    await script(
      'ssh',
      `socket=$(awk '/IdentityAgent/{gsub(/"/,"",$2);print $2}' "$AGENT_SYSTEM_SSH_CONFIG")\nSSH_AUTH_SOCK="$socket" ssh-add -L > "${host}/transport-key"\nexit 1`,
    );
    assert.notEqual(run(workspace, 'git', ['ls-remote', 'ssh://fixture.invalid/repo']).status, 0);
    assert.equal(
      (await readFile(join(host, 'transport-key'), 'utf8')).trim().split(' ').slice(0, 2).join(' '),
      pub.split(' ').slice(0, 2).join(' '),
    );
  });
});
