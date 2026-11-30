import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import {
  codexLauncherBanner,
  codexLauncherLookup,
  inspectCodexLauncher,
} from '../agent/identity/codex-shell-launcher.ts';
import { doctorStatus } from '../core/lifecycle-presentation.ts';

describe('codex shell launcher inspection', () => {
  let home: string;
  let otherBin: string;
  let launcher: string;
  let saved: { path: string; sha256: string };

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'agent-system-launcher-'));
    otherBin = join(home, 'other-bin');
    launcher = join(home, 'custom bin', 'agent-system');
    await mkdir(otherBin);
    await mkdir(dirname(launcher));
    const script =
      codexLauncherBanner + '\nprocess.exit(process.argv[2] === "--version" ? 0 : 9);\n';
    await writeFile(launcher, script, { mode: 0o755 });
    saved = { path: launcher, sha256: createHash('sha256').update(script).digest('hex') };
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  function inspect() {
    return inspectCodexLauncher({
      saved,
      home,
      environment: { PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter) },
    });
  }

  it('runs the saved launcher off the codex path without inferring terminal lookup', async () => {
    const finding = await inspect();
    const lookup = await codexLauncherLookup(finding, otherBin, false);
    assert.equal(finding.code, 'launcher-ready');
    assert.equal(finding.path, launcher);
    assert.deepEqual(
      lookup.map(({ code }) => code),
      ['launcher-off-path', 'terminal-launcher-not-checked'],
    );
    assert.equal(doctorStatus([finding, ...lookup]), 'healthy');
  });

  it('distinguishes terminal resolution to the managed launcher, a different executable or nothing', async () => {
    const finding = await inspect();
    const shadow = join(otherBin, 'agent-system');
    assert.equal(
      (await codexLauncherLookup(finding, dirname(launcher), true))[0]?.code,
      'terminal-launcher-ready',
    );
    const missing = await codexLauncherLookup(finding, otherBin, true);
    assert.equal(missing[0]?.code, 'terminal-launcher-missing');
    assert.equal(doctorStatus([finding, ...missing]), 'healthy');

    await writeFile(shadow, '#!/bin/sh\nexit 9\n', { mode: 0o755 });
    const shadowed = await codexLauncherLookup(
      finding,
      [otherBin, dirname(launcher)].join(delimiter),
      true,
    );
    assert.equal(shadowed[0]?.code, 'launcher-shadowed');
    assert.ok(shadowed[0]?.message.includes(shadow));
    assert.equal(doctorStatus([finding, ...shadowed]), 'healthy');
  });

  it('reports execution failure even when the recorded launcher bytes match', async () => {
    await chmod(launcher, 0o600);
    const finding = await inspect();
    assert.equal(finding.code, 'launcher-unusable');
    assert.match(finding.remediation ?? '', /Codex Binding/);
    assert.equal(doctorStatus([finding]), 'drift');
  });

  it('rejects a replacement even when it retains the launcher banner', async () => {
    await writeFile(launcher, codexLauncherBanner + '\nprocess.exit(0);\n');
    assert.equal((await inspect()).code, 'launcher-unverified');
    await rm(launcher);
    assert.equal((await inspect()).code, 'launcher-unverified');
  });
});
