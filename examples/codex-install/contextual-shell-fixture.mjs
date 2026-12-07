import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { dirname, join } from 'node:path';
import { once } from 'node:events';

const [workspace, tree, host] = process.argv.slice(2);
const nodeOptions = [
  process.env.NODE_OPTIONS,
  `--import=${new URL('./contextual-github-identity.mjs', import.meta.url).href}`,
]
  .filter(Boolean)
  .join(' ');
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
    // Keep each provider's exit status and prove that both shells entered the installed shims.
    const script = [
      'set -e',
      'for id in git gh gog; do command -v "$id"; done',
      'git config user.name',
      'git -C "$1" config user.name',
      'gh api user',
      'gog drive ls',
    ].join('\n');
    function check(stdout, shell) {
      const lines = stdout.trim().split('\n');
      const context = `${shell} in ${cwd}`;
      assert.deepEqual(
        lines.splice(0, 3),
        ['git', 'gh', 'gog'].map((id) => join(shims, id)),
        context,
      );
      assert.equal(lines.length, 4, context);
      assert.deepEqual(
        [lines[0], lines[1], JSON.parse(lines[2]).login, lines[3]],
        ['fixture-managed', 'fixture-managed', 'fixture-managed', 'fixture@example.test'],
        context,
      );
    }
    const terminal = execFileSync(
      '/bin/sh',
      ['-c', script, 'sh', cwd === host ? workspace : host],
      {
        cwd,
        env: { ...process.env, NODE_OPTIONS: nodeOptions, PATH: shims + ':' + process.env.PATH },
        encoding: 'utf8',
      },
    );
    check(terminal, 'terminal');
    const native = await request('command/exec', {
      cwd,
      command: ['/bin/sh', '-c', script, 'sh', cwd === host ? workspace : host],
      env: { TMPDIR: dirname(workspace), NODE_OPTIONS: nodeOptions },
      sandboxPolicy: {
        type: 'workspaceWrite',
        writableRoots: [dirname(workspace), dirname(binding.path)],
        networkAccess: false,
        excludeTmpdirEnvVar: false,
        excludeSlashTmp: false,
      },
    });
    assert.equal(native.exitCode, 0, `Codex shell in ${cwd}\n${native.stdout}\n${native.stderr}`);
    check(native.stdout, 'Codex shell');
  }
} finally {
  server.stdin.end();
  server.kill();
  await closed;
}
