import assert from 'node:assert/strict';
import { readResumedLeaf } from '../examples/openclaw-worktree-session/read-resumed-leaf.mjs';

describe('worktree session history after restart', () => {
  const busy = {
    status: 1,
    stdout: JSON.stringify({
      ok: false,
      error: {
        type: 'gateway_request_error',
        code: 'UNAVAILABLE',
        message: 'Session access facts are unavailable; retry after session storage is ready.',
      },
    }),
  };
  const ready = {
    sessionId: 'original',
    sessionInfo: { hasActiveRun: false, activeLeafEntryId: 'tip' },
  };

  it('should obtain the original session leaf after storage becomes readable', async () => {
    const responses = [busy, { status: 0, stdout: JSON.stringify(ready) }];
    assert.equal(
      await readResumedLeaf(
        'original',
        () => responses.shift(),
        async () => {},
      ),
      'tip',
    );
    assert.equal(responses.length, 0);
  });

  it('should stop when storage stays unavailable', async () => {
    let reads = 0;
    await assert.rejects(
      readResumedLeaf(
        'original',
        () => {
          reads++;
          return busy;
        },
        async () => {},
      ),
      /storage still unavailable/,
    );
    assert.equal(reads, 4);
  });

  it('should reject a denied read, a changed session, an active run or a missing leaf immediately', async () => {
    for (const response of [
      { ok: false, error: { type: 'gateway_request_error', code: 'FORBIDDEN' } },
      { ...ready, sessionId: 'other' },
      { ...ready, sessionInfo: { ...ready.sessionInfo, hasActiveRun: true } },
      { ...ready, sessionInfo: { hasActiveRun: false } },
    ]) {
      let retried = false;
      await assert.rejects(
        readResumedLeaf(
          'original',
          () => ({ status: 'error' in response ? 1 : 0, stdout: JSON.stringify(response) }),
          async () => {
            retried = true;
            throw new Error('unexpected retry');
          },
        ),
      );
      assert.equal(retried, false);
    }
  });
});
