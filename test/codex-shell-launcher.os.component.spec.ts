import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import {
  codexLauncherBanner,
  inspectCodexLauncher,
} from '../agent/identity/codex-shell-launcher.ts';
import { codexShimFinding } from '../paths/codex-declared-shims.ts';
import {
  bindCodexWorkspace,
  readBoundCodexWorkspace,
} from '../agent/identity/codex-workspace-binding.ts';

describe('Codex shell launcher inspection', () => {
  let home: string;
  let emptyBin: string;
  let installedBin: string;
  let launcher: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'agent-system-launcher-'));
    emptyBin = join(home, 'other-bin');
    installedBin = join(home, '.local', 'bin');
    launcher = join(installedBin, 'agent-system');
    await mkdir(emptyBin);
    await mkdir(installedBin, { recursive: true });
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it('reports a valid launcher on PATH as healthy', async () => {
    await writeFile(launcher, codexLauncherBanner + '\n', { mode: 0o755 });
    const finding = await inspectCodexLauncher({ path: installedBin, home });
    assert.equal(finding.status, 'healthy');
    assert.equal(finding.message, launcher);
  });

  it('reports the installed launcher and fixes the calling process PATH instead of rebinding', async () => {
    await writeFile(launcher, codexLauncherBanner + '\n', { mode: 0o755 });
    const finding = await inspectCodexLauncher({ path: emptyBin, home });
    assert.equal(finding.status, 'drift');
    assert.equal(finding.code, 'launcher-off-path');
    assert.ok(finding.message.includes(launcher));
    assert.ok(finding.remediation?.includes(installedBin));
    assert.match(finding.remediation ?? '', /PATH.*starts Codex.*restart/);
    assert.doesNotMatch(finding.remediation ?? '', /Binding/);
    const data = join(home, 'plugin-data');
    await writeFile(
      join(home, 'agent.yaml'),
      'schema-version: 1\nagent: {id: test}\ntools: {probe: {executable: /bin/pwd, environment: []}}\n',
    );
    await bindCodexWorkspace(data, home);
    const { loaded } = await readBoundCodexWorkspace(data);
    assert.deepEqual(await codexShimFinding(data, loaded.manifest, finding), []);
  });

  it('retains Binding guidance when no launcher is installed', async () => {
    const finding = await inspectCodexLauncher({ path: emptyBin, home });
    assert.equal(finding.code, 'launcher-missing');
    assert.match(finding.remediation ?? '', /Codex Binding/);
  });

  it('does not mistake an unrelated executable outside PATH for an installed launcher', async () => {
    await writeFile(launcher, '#!/bin/sh\n', { mode: 0o755 });
    const finding = await inspectCodexLauncher({ path: emptyBin, home });
    assert.equal(finding.code, 'launcher-missing');
  });

  it('preserves the shadowing diagnostic when PATH selects another executable', async () => {
    const shadow = join(emptyBin, 'agent-system');
    await writeFile(launcher, codexLauncherBanner + '\n', { mode: 0o755 });
    await writeFile(shadow, '#!/bin/sh\n', { mode: 0o755 });
    const finding = await inspectCodexLauncher({
      path: [emptyBin, installedBin].join(delimiter),
      home,
    });
    assert.equal(finding.code, 'launcher-shadowed');
    assert.ok(finding.message.includes(shadow));
  });
});
