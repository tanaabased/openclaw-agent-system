import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';

const [runtime, pluginData] = process.argv.slice(2);
const signal = AbortSignal.timeout(60_000);
const child = spawn(
  process.execPath,
  [runtime, 'setup', 'connect-op', '--plugin-data', pluginData],
  {
    signal,
    stdio: ['ignore', 'pipe', 'inherit'],
  },
);
const exited = once(child, 'close');
const output = createInterface({ input: child.stdout });
const lines = output[Symbol.asyncIterator]();

try {
  const waiting = JSON.parse((await lines.next()).value);
  assert.equal(waiting.status, 'awaiting-browser');
  const url = new URL(waiting.url);
  assert.ok(url.protocol === 'http:' && url.hostname === '127.0.0.1');

  async function submit(html, action) {
    const revision = /name="revision" value="(\d+)"/u.exec(html)?.[1];
    assert.ok(revision);
    const response = await fetch(url, {
      method: 'POST',
      headers: { origin: url.origin },
      body: new URLSearchParams({ revision, action }),
      signal,
    });
    assert.equal(response.status, 200);
    return response.text();
  }

  const initial = await fetch(url, { signal });
  assert.equal(initial.status, 200);
  const cancelled = await submit(await initial.text(), 'cancel');
  assert.ok(cancelled.includes('Enter token again'));
  const entry = await submit(cancelled, 'retry');
  assert.ok(entry.includes('type="password"'));
  const connected = await submit(entry, 'import');
  assert.ok(connected.includes('1Password connected'));
  const result = JSON.parse((await lines.next()).value);
  assert.equal(result.code, 'codex-op-binding-ready');
  assert.equal((await exited)[0], 0);
} finally {
  output.close();
  if (child.exitCode === null && child.signalCode === null) child.kill();
}
