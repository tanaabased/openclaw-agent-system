import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { buffer } from 'node:stream/consumers';

const [git, trackedFile, ...prefix] = process.argv.slice(2);
assert.ok(git && trackedFile, 'provide the installed git command and one tracked file');
const child = spawn(git, [...prefix, 'ls-files', '--cached', '-z'], {
  stdio: ['pipe', 'pipe', 'pipe'],
});
const closed = once(child, 'close');
const stdout = buffer(child.stdout);
const stderr = buffer(child.stderr);
const deadline = AbortSignal.timeout(30_000);
try {
  const [code, signal] = await once(child, 'exit', { signal: deadline });
  assert.equal(code, 0, (await stderr).toString());
  assert.equal(signal, null);
  assert.equal(child.stdin.writableEnded, false);
  assert.ok((await stdout).toString().split('\0').includes(trackedFile), 'expected tracked file');
} finally {
  child.stdin.destroy();
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  await Promise.allSettled([closed, stdout, stderr]);
}
