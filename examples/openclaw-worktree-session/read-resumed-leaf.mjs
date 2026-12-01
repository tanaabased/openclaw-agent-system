import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { setTimeout } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

export async function readResumedLeaf(sessionId, read, pause = () => setTimeout(1000)) {
  for (let attempt = 1; ; attempt++) {
    const { status, stdout } = read();
    let history;
    try {
      history = JSON.parse(stdout);
    } catch {
      throw new Error(`chat.history returned unreadable JSON (exit ${status})`);
    }
    if (status === 0 && history.ok !== false) {
      assert.equal(history.sessionId, sessionId, 'chat.history returned a different session');
      assert.equal(history.sessionInfo?.hasActiveRun, false, 'resumed session must be idle');
      const leaf = history.sessionInfo.activeLeafEntryId;
      assert.ok(typeof leaf === 'string' && leaf.length > 0, 'resumed session has no leaf');
      return leaf;
    }
    const error = history.ok === false && history.error;
    if (
      error?.type !== 'gateway_request_error' ||
      error.code !== 'UNAVAILABLE' ||
      !error.message?.includes(
        'Session access facts are unavailable; retry after session storage is ready.',
      )
    ) {
      const code = /^[A-Z_]{1,64}$/.test(error?.code) ? error.code : 'unknown';
      throw new Error(`chat.history failed (exit ${status}, code ${code})`);
    }
    if (attempt === 4)
      throw new Error('chat.history: session storage still unavailable after 4 reads');
    await pause();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const params = JSON.stringify({
    sessionKey: 'agent:worktree-tanaabot:dashboard:worktree-leia',
    limit: 1,
  });
  const leaf = await readResumedLeaf(process.argv[2], () =>
    spawnSync('openclaw-fixture-gateway', ['chat.history', '--params', params, '--json'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
    }),
  );
  console.log(leaf);
}
