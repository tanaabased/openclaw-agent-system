import { spawn } from 'bun';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const launcher = process.argv.slice(2);
assert.ok(launcher.length, 'provide the installed declared-tool launcher');

const childSource = String.raw`
  const assert = require('node:assert/strict');
  const mixed = process.argv[1] === 'answer';
  assert.equal(process.stdin.isTTY, true);
  assert.equal(Boolean(process.stdout.isTTY), !mixed);
  assert.equal(process.stderr.isTTY, true);
  assert.equal(process.stderr.columns, 91);
  process.stderr.write('\x1b[36mfixture ready\x1b[0m\n');
  if (mixed) {
    process.stdin.once('data', (chunk) => {
      process.stdout.write(JSON.stringify(chunk.toString().trim()) + '\n');
      process.stdin.pause();
      process.exitCode = 23;
    });
  } else {
    process.on('SIGINT', () => {
      process.stderr.write('fixture interrupted\n');
      process.stdin.pause();
      process.exitCode = 130;
    });
    process.stderr.on('resize', () => {
      if (process.stderr.columns === 103) process.stderr.write('fixture resized\n');
    });
    process.stdin.resume();
  }
`;
const directory = await mkdtemp(join(tmpdir(), 'managed-stdio-'));
try {
  for (const mode of ['answer', 'signal']) {
    const command = [...launcher, '-e', childSource, mode];
    const file = join(directory, 'stdout');
    const mixed = mode === 'answer';
    let transcript = '';
    let ready = false;
    let interrupted = false;
    const child = spawn(
      mixed ? ['sh', '-c', 'out=$1; shift; exec "$@" > "$out"', 'sh', file, ...command] : command,
      {
        terminal: {
          cols: 91,
          rows: 30,
          data(terminal, bytes) {
            transcript += Buffer.from(bytes).toString();
            if (!ready && transcript.includes('\x1b[36mfixture ready\x1b[0m')) {
              ready = true;
              if (mixed) terminal.write('Y\r');
              else terminal.resize(103, 30);
            }
            if (!mixed && !interrupted && transcript.includes('fixture resized')) {
              interrupted = true;
              terminal.write('\x03');
            }
          },
        },
      },
    );
    const deadline = setTimeout(() => child.kill('SIGKILL'), 90_000);
    try {
      assert.equal(await child.exited, mixed ? 23 : 130, transcript);
      assert.ok(ready, transcript);
      if (mixed) assert.equal(await readFile(file, 'utf8'), '"Y"\n');
      else assert.ok(interrupted && transcript.includes('fixture interrupted'), transcript);
    } finally {
      clearTimeout(deadline);
      child.terminal?.close();
    }
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
