import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import preserveHostedGitPrecedence from '../core/openclaw-hosted-git.ts';

describe('openclaw hosted git startup compatibility', () => {
  it('should leave sandbox input readable while host path lookup selects managed git', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hosted-git-'));
    try {
      const gatewayDir = join(root, 'tmp', 'agent-git');
      const gatewayGit = join(gatewayDir, 'git');
      const managedGit = join(root, 'managed', 'git');
      const wrapper = '#!/bin/sh\ngit=/usr/bin/git\nexec "$git" "$@"\n';
      await mkdir(gatewayDir, { recursive: true });
      await mkdir(dirname(managedGit));
      await writeFile(gatewayGit, wrapper);
      await chmod(gatewayGit, 0o751);
      await writeFile(managedGit, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

      const resolveGit = () =>
        execFileSync('/bin/sh', ['-c', 'command -v git'], {
          encoding: 'utf8',
          env: { PATH: [gatewayDir, dirname(managedGit)].join(':') },
        }).trim();

      assert.equal(resolveGit(), gatewayGit);
      await preserveHostedGitPrecedence('2026.11.13', () => root);
      assert.equal(resolveGit(), gatewayGit);

      for (const version of ['2026.11.12', '2026.12.8', '2026.12.9', '2026.12.10']) {
        await chmod(gatewayGit, 0o751);
        await preserveHostedGitPrecedence(version, () => root);
        assert.equal(resolveGit(), managedGit);
        assert.equal(await readFile(gatewayGit, 'utf8'), wrapper);
        assert.equal((await stat(gatewayGit)).mode & 0o777, 0o640);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
