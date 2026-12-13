import assert from 'node:assert/strict';

import { cliDiagnosticContext } from '../core/cli-diagnostic-context.ts';
import { presentDoctor } from '../cli/lifecycle-output.ts';
import doctorAgentSystem from '../cli/doctor.ts';
import AgentDoctorService, { type AgentDoctorResult } from '../agent/lifecycle/doctor-service.ts';
import type { AgentManifestLoadResult } from '../manifest/service.ts';
import { createCliStyles } from '../cli/output.ts';
import { doctorFindings } from './lifecycle-presentation-fixtures.ts';

const manifest: AgentManifestLoadResult = {
  status: 'loaded',
  scope: { workspaceDir: '/workspace' },
  path: '/workspace/agent.yaml',
  digest: 'abc123',
  manifest: { schemaVersion: 1, agent: { id: 'data', name: 'Data' } },
  diagnostics: [],
  validationChecks: [],
};

describe('cli/doctor', () => {
  it('should report partial inspection without hiding local drift or blockers', async () => {
    for (const status of ['healthy', 'drift', 'blocked'] as const) {
      for (const json of [false, true]) {
        const output: string[] = [];
        const errors: string[] = [];
        const exits: number[] = [];
        await doctorAgentSystem({
          doctorService: new AgentDoctorService({
            lifecycleRegistry: {
              inspect: async () => [
                { component: 'agent', code: 'local', message: 'registration', status },
                {
                  component: 'automations',
                  code: 'automation-gateway-unavailable',
                  message: 'scheduler inspection',
                  status: 'unavailable',
                },
              ],
            },
          }),
          json,
          manifestService: {
            loadForAgentId: async () => manifest,
            loadForCommandDirectory: async () => manifest,
          },
          output: {
            writeStderr: (value) => errors.push(value),
            writeStdout: (value) => output.push(value),
          },
          setExitCode: (code) => exits.push(code),
          styles: createCliStyles({ NO_COLOR: '1' }),
          workspaceDir: '/workspace',
        });
        assert.deepEqual(exits, [status === 'healthy' ? 2 : 1]);
        if (json) {
          const result = JSON.parse(output.join(''));
          assert.equal(result.status, status === 'healthy' ? 'partial' : status);
          assert.equal(result.findings[1].status, 'unavailable');
          assert.equal(errors.join(''), '');
        } else {
          assert.match(output.join(''), /partial.*1 unavailable/u);
          assert.match(output.join(''), /automation\s+unavailable\s+scheduler inspection/u);
          assert.match(
            errors.join(''),
            /gateway unreachable.*rerun openclaw agent-system doctor/su,
          );
        }
      }
    }
  });

  it('should report required storage updates as blocked in terminal and json', async () => {
    const result: AgentDoctorResult = {
      agentId: 'data',
      workspaceDir: '/workspace',
      status: 'blocked',
      findings: [
        {
          component: 'agent-storage',
          code: 'agent-storage-migrations-pending',
          status: 'drift',
          message: 'Migration pending',
          storageMigration: { database: 'data.sqlite', pending: ['migration-id'] },
        },
      ],
    };
    for (const json of [false, true]) {
      const output: string[] = [];
      const exits: number[] = [];
      await doctorAgentSystem({
        doctorService: {
          inspect: async (_input, early) => {
            assert.equal(early, true);
            return result;
          },
        },
        json,
        manifestService: {
          loadForAgentId: async () => manifest,
          loadForCommandDirectory: async () => manifest,
        },
        output: { writeStderr() {}, writeStdout: (value) => output.push(value) },
        setExitCode: (code) => exits.push(code),
        styles: createCliStyles({ NO_COLOR: '1' }),
        workspaceDir: '/workspace',
      });
      assert.deepEqual(exits, [1]);
      const rendered = output.join('');
      if (json) assert.deepEqual(JSON.parse(rendered), result);
      else {
        assert.match(rendered, /update required/u);
        assert.match(rendered, /data\.sqlite/u);
        assert.match(rendered, /migration-id/u);
        assert.match(rendered, /remaining checks not run/u);
        assert.match(rendered, /openclaw agent-system install/u);
      }
    }
  });

  it('should retain independent codex checks alongside standalone migration guidance', () => {
    const stdout: string[] = [];
    presentDoctor(
      {
        output: { writeStdout: (value) => stdout.push(value), writeStderr() {} },
        styles: createCliStyles({ NO_COLOR: '1' }),
        terminalColumns: 160,
      },
      { workspaceDir: '/Workspace' },
      [
        {
          component: 'agent-storage',
          status: 'drift',
          code: 'agent-storage-migrations-pending',
          storageMigration: { database: 'Agent.db', pending: ['v1'] },
          message: '`Agent.db` has pending migrations',
          remediation: 'run Agent System install',
        },
        {
          component: 'setup',
          stepId: 'Build',
          status: 'healthy',
          code: 'setup-healthy',
          message: 'Setup step Build is healthy.',
        },
        {
          component: 'shell-launcher',
          status: 'healthy',
          code: 'launcher-ready',
          message: '/Work/Bin/agent-system',
        },
      ],
      'sample',
      'codex',
    );
    const text = stdout.join('');
    assert.match(text, /database: Agent\.db; pending: v1; run agent-system install/u);
    assert.match(text, /path: \/Work\/Bin\/agent-system/u);
    assert.match(text, /setup +healthy +id: Build\n/u);
    assert.doesNotMatch(text, /openclaw|remaining checks not run|\x60/u);
  });

  it('should show recovery alongside a pending database migration', () => {
    const output: string[] = [];
    presentDoctor(
      {
        output: { writeStdout: (value) => output.push(value), writeStderr() {} },
        styles: createCliStyles({ NO_COLOR: '1' }),
      },
      { workspaceDir: '/workspace' },
      [
        {
          component: 'agent-storage',
          status: 'drift',
          code: 'agent-storage-migrations-pending',
          message: 'data.sqlite has pending migration v1',
          storageMigration: { database: 'data.sqlite', pending: ['v1'] },
        },
        {
          component: 'agent-system-storage',
          status: 'blocked',
          code: 'agent-system-storage-unknown-migration',
          message: 'restore the shared database',
          remediation: 'see UPGRADING.md#sqlite-v1',
        },
      ],
      'data',
    );
    assert.match(output.join(''), /data\.sqlite/u);
    assert.match(output.join(''), /UPGRADING\.md#sqlite-v1/u);
  });

  it('should show retirement as neutral without changing json or command success', async () => {
    const result: AgentDoctorResult = {
      agentId: 'data',
      workspaceDir: '/workspace',
      status: 'healthy',
      findings: [
        {
          component: 'automations',
          stepId: 'backup',
          automationName: 'BACKUP',
          code: 'automation-retired',
          status: 'healthy',
          message: 'Automation backup: retired.',
        },
      ],
    };
    const original = structuredClone(result);
    for (const json of [false, true]) {
      const output: string[] = [];
      await doctorAgentSystem({
        doctorService: { inspect: async () => result },
        json,
        manifestService: {
          loadForAgentId: async () => manifest,
          loadForCommandDirectory: async () => manifest,
        },
        output: { writeStderr() {}, writeStdout: (text) => output.push(text) },
        setExitCode: () => assert.fail('retirement must not fail'),
        styles: createCliStyles({ NO_COLOR: '1' }),
        terminalColumns: 240,
        workspaceDir: '/workspace',
      });
      if (json) assert.deepEqual(JSON.parse(output.join('')), original);
      else {
        assert.match(output.join(''), /automation +neutral +name: BACKUP; condition: retired/u);
        assert.match(output.join(''), /24 hours after retirement; ownership history is retained/u);
      }
      assert.deepEqual(result, original);
    }
  });
  it('should show machine categories and masked thread details only in human output', async () => {
    const result: AgentDoctorResult = {
      agentId: 'data',
      workspaceDir: '/workspace',
      status: 'healthy',
      findings: [
        {
          component: 'automations',
          stepId: 'github-issue-assignment',
          automationName: 'AGENT SYSTEM: GITHUB-ISSUE-ASSIGNMENT',
          automationRouting: { mode: 'persistent', threadId: 'native-12345678', outcome: 'reused' },
          code: 'automation-healthy',
          status: 'healthy',
          message:
            'requested: selected / high; observed: selected / high; Automation github-issue-assignment: healthy (persistent, reused: native-12345678).',
          settings: {
            requested: { model: 'selected', effort: 'high' },
            observed: { model: 'selected', effort: 'high' },
          },
        },
      ],
    };
    for (const json of [false, true]) {
      const output: string[] = [];
      await doctorAgentSystem({
        doctorService: {
          async inspect() {
            return result;
          },
        },
        json,
        manifestService: {
          async loadForAgentId() {
            return manifest;
          },
          async loadForCommandDirectory() {
            return manifest;
          },
        },
        output: { writeStderr() {}, writeStdout: (value) => output.push(value) },
        setExitCode() {
          assert.fail('healthy fixture must not fail');
        },
        styles: createCliStyles({ NO_COLOR: '1' }),
        terminalColumns: 160,
        workspaceDir: '/workspace',
      });
      const text = output.join('');
      if (json) assert.deepEqual(JSON.parse(text), result);
      else {
        assert.match(text, /automation\s+healthy\s+name: AGENT SYSTEM: GITHUB-ISSUE-ASSIGNMENT/u);
        assert.ok(text.includes('thread: ***5678'));
        assert.equal(text.includes('native-12345678'), false);
        assert.equal(text.includes('requested:'), false);
        assert.equal(text.includes('selected'), false);
      }
    }
  });

  it('should group human findings without changing json, aggregate status, or diagnostics', async () => {
    const result: AgentDoctorResult = {
      agentId: 'data',
      findings: structuredClone(doctorFindings),
      status: 'blocked',
      workspaceDir: '/workspace',
    };
    const original = structuredClone(result);
    Object.freeze(result.findings);
    for (const json of [false, true]) {
      const output: string[] = [];
      const diagnostics: string[] = [];
      const events: string[] = [];
      const exitCodes: number[] = [];
      const calls: unknown[] = [];
      const warnedManifest: AgentManifestLoadResult = {
        ...manifest,
        diagnostics: [
          { code: 'manifest-warning', message: 'Manifest warning.', severity: 'warning' },
        ],
      };
      await doctorAgentSystem({
        doctorService: {
          async inspect(input) {
            calls.push(input);
            return result;
          },
        },
        json,
        manifestService: {
          async loadForAgentId() {
            return warnedManifest;
          },
          async loadForCommandDirectory() {
            return warnedManifest;
          },
        },
        output: {
          writeStderr: (value) => {
            diagnostics.push(value);
            events.push('diagnostics');
          },
          writeStdout: (value) => {
            output.push(value);
            events.push('result');
          },
        },
        setExitCode: (code) => exitCodes.push(code),
        styles: createCliStyles(json ? { FORCE_COLOR: '3' } : { NO_COLOR: '1', FORCE_COLOR: '3' }),
        terminalColumns: 60,
        workspaceDir: '/workspace',
      });
      assert.deepEqual(calls, [
        { manifest: manifest.manifest, workspaceDir: '/workspace', runtime: 'openclaw' },
      ]);
      assert.deepEqual(exitCodes, [1]);
      assert.equal(diagnostics.length, 1);
      assert.deepEqual(events, ['result', 'diagnostics']);
      assert.ok(diagnostics[0]!.includes('code=manifest-warning'));
      assert.equal(output.length, 1);
      const text = output.join('');
      assert.equal(text.includes('\u001b'), false);
      assert.equal(text.includes('manifest-warning'), false);
      if (json) {
        assert.equal(text, `${JSON.stringify(original, undefined, 2)}\n`);
      } else {
        const rows = text
          .split('\n')
          .map((row) => row.trim())
          .filter((row) => /^[a-z-]+\s+(blocked|warning|drift|manual|healthy)\s/.test(row));
        assert.deepEqual(
          rows.map((row) => row.split(/\s+/).slice(0, 2)),
          [
            ['agent', 'healthy'],
            ['security', 'warning'],
            ['path', 'drift'],
            ['git', 'blocked'],
            ['github', 'blocked'],
            ['tool-access', 'healthy'],
            ['github-notifications', 'manual'],
          ],
        );
        assert.match(
          text.replace(/\s+/gu, ' '),
          /2 blocked.*1 drift.*1 warning.*1 manual.*2 healthy/u,
        );
        assert.ok(
          text
            .replace(/\s+/gu, ' ')
            .includes('id: ' + result.agentId + '; registration and identity'),
        );
        for (const { message, remediation, code } of result.findings) {
          if (code === 'agent-ready') continue;
          const normalized = text.replace(/\s+/g, ' ');
          assert.ok(normalized.includes(message));
          if (remediation) assert.ok(normalized.includes(remediation));
        }
      }
      assert.deepEqual(result, original);
    }
  });

  it('should retain a primary finding while coalescing repeated manifest observations', async () => {
    const diagnostic = {
      [cliDiagnosticContext]: {
        condition: { key: 'review-capability', component: 'github-intake', fieldPath: '/review' },
        remediation: ['disable reviews'],
      },
      component: 'github-intake',
      code: 'github-notification-runtime-unsupported',
      fieldPath: '/review',
      message: 'Reviews unavailable.',
      severity: 'warning' as const,
    };
    const result: AgentDoctorResult = {
      agentId: 'data',
      workspaceDir: '/workspace',
      status: 'healthy',
      findings: [
        {
          component: diagnostic.component,
          code: diagnostic.code,
          message: diagnostic.message,
          remediation: 'disable reviews',
          status: 'warning',
        },
      ],
    };
    for (const json of [false, true]) {
      const events: { stream: string; text: string }[] = [];
      let calls = 0;
      const loaded = { ...manifest, diagnostics: [diagnostic, diagnostic] };
      await doctorAgentSystem({
        json,
        workspaceDir: '/workspace',
        terminalColumns: 240,
        styles: createCliStyles({ NO_COLOR: '1' }),
        manifestService: {
          loadForAgentId: async () => loaded,
          loadForCommandDirectory: async () => loaded,
        },
        doctorService: {
          inspect: async () => {
            calls++;
            return result;
          },
        },
        output: {
          writeStdout: (text) => events.push({ stream: 'stdout', text }),
          writeStderr: (text) => events.push({ stream: 'stderr', text }),
        },
        setExitCode: () => assert.fail('non-blocking warning'),
      });
      assert.equal(calls, 1);
      assert.deepEqual(
        events.map(({ stream }) => stream),
        ['stdout', 'stderr'],
      );
      assert.equal(
        events[1]!.text.match(/code=github-notification-runtime-unsupported/gu)?.length,
        1,
      );
      assert.equal(events[1]!.text.match(/disable reviews/gu)?.length, 1);
      if (json) assert.equal(events[0]!.text, `${JSON.stringify(result, undefined, 2)}\n`);
      else assert.match(events[0]!.text, /Reviews unavailable[\s\S]*disable reviews/u);
    }
  });
  it('should report path drift and set a failing exit code', async () => {
    const output: string[] = [];
    const exitCodes: number[] = [];
    const commandDirectories: string[] = [];

    await doctorAgentSystem({
      doctorService: {
        async inspect() {
          return {
            agentId: 'data',
            findings: [
              {
                code: 'openclaw-exec-path-drift',
                component: 'path',
                message: 'OpenClaw exec path drifted.',
                remediation: 'Run openclaw agent-system install from this workspace.',
                status: 'drift',
              },
            ],
            status: 'drift',
            workspaceDir: '/workspace',
          };
        },
      },
      json: false,
      manifestService: {
        async loadForAgentId() {
          return manifest;
        },
        async loadForCommandDirectory(commandDirectory) {
          commandDirectories.push(commandDirectory);
          return manifest;
        },
      },
      output: { writeStderr() {}, writeStdout: (message) => output.push(message) },
      setExitCode: (code) => exitCodes.push(code),
      styles: createCliStyles({ NO_COLOR: '1' }),
      workspaceDir: '/workspace/project',
    });

    assert.deepEqual(commandDirectories, ['/workspace/project']);
    assert.deepEqual(exitCodes, [1]);
    assert.equal(output.join('').includes('Run openclaw agent-system install'), true);
  });

  it('should keep json output structured for a healthy manual config', async () => {
    const output: string[] = [];
    const exitCodes: number[] = [];

    await doctorAgentSystem({
      doctorService: {
        async inspect() {
          return {
            agentId: 'data',
            findings: [
              {
                code: 'codex-config-manual',
                component: 'path',
                message: 'Codex workspace configuration is user-managed.',
                status: 'manual',
              },
            ],
            status: 'healthy',
            workspaceDir: '/workspace',
          };
        },
      },
      json: true,
      manifestService: {
        async loadForAgentId() {
          return manifest;
        },
        async loadForCommandDirectory() {
          return manifest;
        },
      },
      output: { writeStderr() {}, writeStdout: (message) => output.push(message) },
      setExitCode: (code) => exitCodes.push(code),
      styles: createCliStyles({ NO_COLOR: '1' }),
      workspaceDir: '/workspace',
    });

    assert.equal(JSON.parse(output.join('')).status, 'healthy');
    assert.deepEqual(exitCodes, []);
  });
});
