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
const chunks = [];
child.stdout.on('data', (chunk) => chunks.push(chunk));
const hasTrackedFile = () => Buffer.concat(chunks).toString().split('\0').includes(trackedFile);
const started = performance.now();
const stderr = buffer(child.stderr);
const deadline = AbortSignal.timeout(30_000);
try {
  const [code, signal] = await once(child, 'exit', { signal: deadline });
  assert.equal(code, 0, (await stderr).toString());
  assert.equal(signal, null);
  assert.equal(child.stdin.writableEnded, false);
  await closed;
  assert.ok(hasTrackedFile(), 'expected tracked file');
} catch (error) {
  if (!deadline.aborted) throw error;
  const elapsedMs = Math.round(performance.now() - started);
  const hadTrackedFile = hasTrackedFile();
  const exitAfterEof = once(child, 'exit', { signal: AbortSignal.timeout(2000) });
  child.stdin.end();
  const exitedAfterEof = await exitAfterEof.then(
    () => true,
    () => false,
  );
  throw new Error(
    `open stdin deadline: elapsedMs=${elapsedMs} trackedFileBeforeEof=${hadTrackedFile} exitedAfterEof=${exitedAfterEof}`,
    { cause: error },
  );
} finally {
  child.stdin.destroy();
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  await Promise.allSettled([closed, stderr]);
}
