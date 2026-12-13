import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

describe('checkout worker crash', () => {
  it('should not treat a dead runner as proof its writer stopped', async () => {
    const root = await mkdtemp(join(tmpdir(), 'checkout-crash-'));
    const child = `
      const fs = require('node:fs');
      fs.writeFileSync('ready', '1');
      const deadline = Date.now()+4000;
      const timer = setInterval(() => {
        if (fs.existsSync('release')) { fs.writeFileSync('written','after exit'); clearInterval(timer); }
        else if (Date.now()>deadline) clearInterval(timer);
      }, 10);
    `;
    const worker = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `
      import run from './agent/codex-process-runner.ts';
      await run([process.execPath,'-e',${JSON.stringify(child)}], {
        cwd:${JSON.stringify(root)}, env:{},baseEnv:{},input:'',timeoutMs:5000,
        killProcessTree:true,maxOutputBytes:1024,maxCombinedOutputBytes:1024
      });
    `,
      ],
      { stdio: 'ignore' },
    );
    const exited = once(worker, 'exit');
    const wait = async (name: string) => {
      for (let n = 0; n < 200; n++) {
        const value = await readFile(join(root, name), 'utf8').catch(() => undefined);
        if (value) return value;
        await delay(10);
      }
      throw new Error('missing fixture milestone: ' + name);
    };
    try {
      await wait('ready');
      worker.kill('SIGKILL');
      await exited;
      await writeFile(join(root, 'release'), '1');
      assert.equal(await wait('written'), 'after exit');
    } finally {
      if (worker.exitCode === null && worker.signalCode === null) worker.kill('SIGKILL');
      await exited;
      await rm(root, { recursive: true, force: true });
    }
  });
});
