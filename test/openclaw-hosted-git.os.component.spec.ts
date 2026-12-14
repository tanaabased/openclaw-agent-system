import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, link, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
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
      await preserveHostedGitPrecedence(() => root);
      assert.equal(resolveGit(), managedGit);
      assert.equal(await readFile(gatewayGit, 'utf8'), wrapper);
      assert.equal((await stat(gatewayGit)).mode & 0o777, 0o640);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('should leave unrelated executables and hard links untouched', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hosted-git-'));
    try {
      const path = join(root, 'tmp', 'agent-git', 'git');
      await preserveHostedGitPrecedence(() => root);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, '#!/bin/sh\nexit 0\n');
      await chmod(path, 0o755);
      await preserveHostedGitPrecedence(() => root);
      assert.equal((await stat(path)).mode & 0o777, 0o755);

      await writeFile(path, '#!/bin/sh\ngit=/usr/bin/git\n');
      await link(path, join(root, 'other'));
      await preserveHostedGitPrecedence(() => root);
      assert.equal((await stat(path)).mode & 0o777, 0o755);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
