import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { dirname, join } from 'node:path';
import { once } from 'node:events';

const [workspace, tree, host] = process.argv.slice(2);
const binding = JSON.parse(
  execFileSync('agent-system', ['binding', 'inspect', '--json'], { encoding: 'utf8' }),
);
const shims = join(dirname(binding.path), 'declared-bin');
const server = spawn('codex', ['--no-daemon', 'app-server', '--stdio'], {
  stdio: ['pipe', 'pipe', 'inherit'],
  signal: AbortSignal.timeout(120_000),
});
const closed = once(server, 'close');
const lines = createInterface({ input: server.stdout })[Symbol.asyncIterator]();
let id = 0;
async function request(method, params) {
  server.stdin.write(JSON.stringify({ id: ++id, method, params }) + '\n');
  for (;;) {
    const line = await lines.next();
    assert.ok(!line.done, 'Codex closed before replying');
    const response = JSON.parse(line.value);
    if (response.id === id) {
      assert.ok(!response.error, response.error?.message);
      return response.result;
    }
  }
}
try {
  await request('initialize', { clientInfo: { name: 'contextual-commands', version: '1' } });
  server.stdin.write('{"method":"initialized"}\n');
  for (const cwd of [workspace, tree, host]) {
    const expected =
      cwd === host
        ? ['fixture-host', 'fixture-host', 'fixture-host']
        : ['fixture-managed', 'fixture-managed', 'fixture@example.test'];
    const script = 'set -e\ngit config user.name\ngh api user | jq -er .login\ngog drive ls';
    const terminal = execFileSync('/bin/sh', ['-c', script], {
      cwd,
      env: { ...process.env, PATH: shims + ':' + process.env.PATH },
      encoding: 'utf8',
    });
    assert.deepEqual(terminal.trim().split('\n'), expected);
    const native = await request('command/exec', {
      cwd,
      command: ['/bin/sh', '-c', script],
      env: { TMPDIR: dirname(workspace) },
      sandboxPolicy: {
        type: 'workspaceWrite',
        writableRoots: [dirname(workspace), dirname(binding.path)],
        networkAccess: false,
        excludeTmpdirEnvVar: false,
        excludeSlashTmp: false,
      },
    });
    assert.equal(native.exitCode, 0, native.stderr);
    assert.deepEqual(native.stdout.trim().split('\n'), expected);
  }
} finally {
  server.stdin.end();
  server.kill();
  await closed;
}
