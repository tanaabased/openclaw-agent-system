import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { realpath } from 'node:fs/promises';
import { join, delimiter } from 'node:path';
import { createInterface } from 'node:readline';

const [directory, ...projects] = process.argv.slice(2);

// command/exec exercises the native Codex shell environment without a model turn.
// Configure the user's PATH once, and separately check the absolute fallback under an override.
for (const includeDirectory of [true, false]) {
  const path = [includeDirectory ? directory : '', process.env.PATH]
    .filter(Boolean)
    .join(delimiter);
  const server = spawn(
    'codex',
    [
      '--no-daemon',
      '-c',
      'shell_environment_policy.set.PATH=' + JSON.stringify(path),
      'app-server',
      '--stdio',
    ],
    {
      stdio: ['pipe', 'pipe', 'inherit'],
      signal: AbortSignal.timeout(60_000),
    },
  );
  const closed = once(server, 'close');
  const lines = createInterface({ input: server.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function request(method, params) {
    id++;
    server.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    for (;;) {
      const line = await lines.next();
      assert.ok(!line.done, 'Codex closed before replying');
      const reply = JSON.parse(line.value);
      if (reply.id !== id) continue;
      assert.ok(!reply.error, reply.error?.message);
      return reply.result;
    }
  }
  try {
    await request('initialize', { clientInfo: { name: 'declared-shell-fixture', version: '1' } });
    server.stdin.write('{"method":"initialized"}\n');
    for (const cwd of projects) {
      for (const command of includeDirectory
        ? ['probe-cwd', join(directory, 'probe-cwd')]
        : [join(directory, 'probe-cwd')]) {
        const result = await request('command/exec', {
          cwd,
          command: ['/bin/sh', '-c', 'exec "$1"', 'sh', command],
        });
        assert.equal(result.exitCode, 0, result.stderr);
        assert.equal(result.stdout.trim(), await realpath(cwd));
      }
      if (!includeDirectory) {
        const lookup = await request('command/exec', {
          cwd,
          command: ['/bin/sh', '-c', 'command -v probe-cwd'],
        });
        assert.notEqual(lookup.exitCode, 0, 'user PATH override was ignored');
      }
    }
  } finally {
    server.stdin.end();
    server.kill();
    await closed;
  }
}
