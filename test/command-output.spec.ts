import assert from 'node:assert/strict';

import { redactCommandOutput } from '../api/command-output.ts';

describe('api/command-output', () => {
  it('redacts credentials across chunks without changing other bytes or mixing streams', async () => {
    const chunks = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
    const output = redactCommandOutput(
      async (stream, bytes) => {
        chunks[stream].push(bytes);
      },
      ['credential', 'another-secret'],
    );
    await output.write('stdout', Buffer.concat([Buffer.from([255, 0]), Buffer.from('cred')]));
    assert.deepEqual(Buffer.concat(chunks.stdout), Buffer.from([255, 0]));
    await output.write('stderr', Buffer.from('other another-'));
    await output.write('stdout', Buffer.from('ential suffix cr'));
    await output.write('stderr', Buffer.from('secret!'));
    assert.equal(Buffer.concat(chunks.stderr).toString(), 'other [REDACTED]!');
    await output.flush();
    assert.deepEqual(
      Buffer.concat(chunks.stdout),
      Buffer.concat([Buffer.from([255, 0]), Buffer.from('[REDACTED] suffix cr')]),
    );
  });
});
