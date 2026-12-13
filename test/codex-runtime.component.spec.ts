import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { runInNewContext } from 'node:vm';

import codexDispatchHandoff from '../agent/tasks/dispatch/codex-dispatch-handoff.ts';
import installAgentSystem from '../cli/install.ts';
import { createCliStyles } from '../cli/output.ts';
import SetupLifecycleService from '../agent/lifecycle/setup-lifecycle.ts';
import {
  bindCodexWorkspace,
  readBoundCodexWorkspace,
} from '../agent/identity/codex-workspace-binding.ts';

describe('agent/codex-runtime', () => {
  for (const [source, entry] of [
    ['.', 'dist/codex/codex-runtime.js'],
    ['dist', 'codex/codex-runtime.js'],
  ] as const) {
    it(`resolves the session runtime and both sqlite schemas after cache sync from ${source}`, async () => {
      const root = await realpath(await mkdtemp(join(tmpdir(), 'codex-cache-')));
      const plugin = join(root, 'plugin');
      const data = join(root, 'data');
      const env = { HOME: root, CODEX_HOME: root, PATH: process.env.PATH };
      try {
        execFileSync(
          resolve('node_modules/.bin/codex-tools'),
          [
            'cache',
            'sync',
            '--repo-root',
            source,
            '--cache-path',
            plugin,
            '--missing-target',
            'create',
          ],
          { env },
        );
        await writeFile(join(root, 'agent.yaml'), 'schema-version: 1\nagent: {id: fixture}\n');
        await bindCodexWorkspace(data, root);
        const runtime = join(plugin, entry);
        const run = (args: string[], input = {}) =>
          JSON.parse(
            execFileSync(process.execPath, [runtime, ...args], {
              cwd: root,
              env: { ...env, PLUGIN_ROOT: plugin, PLUGIN_DATA: data },
              encoding: 'utf8',
              input: JSON.stringify(input),
            }),
          );
        run(['setup', 'install', '--plugin-data', data]);
        const { findings } = run(['setup', 'inspect', '--plugin-data', data]);
        for (const code of ['agent-storage-ready', 'agent-system-storage-ready']) {
          assert.equal(
            findings.find((row: { code: string }) => row.code === code)?.status,
            'healthy',
          );
        }
        const session = run(['session-start'], {
          hook_event_name: 'SessionStart',
          source: 'startup',
        });
        assert.ok(session.hookSpecificOutput.additionalContext.includes(JSON.stringify(runtime)));
        const permission = run(['permission-request'], {
          hook_event_name: 'PermissionRequest',
          tool_name: 'Bash',
          tool_input: {
            command: `"${process.execPath}" "${runtime}" setup inspect --plugin-data "${data}"`,
          },
        });
        assert.equal(permission.hookSpecificOutput?.decision.behavior, 'allow');
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }

  it('shows runnable standalone commands and binding status without corrupting colored help', async () => {
    const root = await mkdtemp(join(tmpdir(), 'codex-help-'));
    const data = join(root, 'plugin-data');
    const runtime = resolve('dist/codex/codex-runtime.js');
    const run = (args: string[], color = false) =>
      spawnSync(process.execPath, [runtime, 'operator', '--plugin-data', data, ...args], {
        encoding: 'utf8',
        env: {
          HOME: root,
          CODEX_HOME: root,
          PATH: process.env.PATH,
          OP_SERVICE_ACCOUNT_TOKEN: 'fixture-token-not-for-display',
          ...(color ? { FORCE_COLOR: '3' } : { NO_COLOR: '1' }),
        },
      });
    const help = (args: string[], color = false) => {
      const result = run(args, color);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, '');
      return result.stdout;
    };
    try {
      const plain = help(['--help']);
      assert.equal(help([]), plain);
      assert.equal(help(['-h']), plain);
      assert.equal(stripVTControlCharacters(plain), plain);
      const colored = help(['--help'], true);
      assert.notEqual(colored, plain);
      assert.equal(stripVTControlCharacters(colored), plain);
      assert.match(plain, /^usage: \[AGENT_SYSTEM_DEBUG=1\] agent-system \[command\] \[options\]/);
      for (const name of [
        'RUNNER_DEBUG',
        'CI',
        'NONINTERACTIVE',
        'OP_SERVICE_ACCOUNT_TOKEN',
        'NO_COLOR',
        'FORCE_COLOR',
      ]) {
        assert.ok(plain.includes(name), name);
      }
      assert.doesNotMatch(plain, /CODEX_HOME|fixture-token-not-for-display/);
      assert.match(plain, /binding:\n {2}unbound/);
      assert.notEqual(run(['help']).status, 0);

      for (const [args, flag] of [
        [['binding', 'bind'], '--workspace'],
        [['credentials', 'set', 'op'], '--from-env'],
        [['status'], '--debug'],
        [['install'], '--non-interactive'],
        [['tool'], '<id> [-- <args...>]'],
      ] as const) {
        const flags = [...args, '--help'];
        const leaf = help(flags);
        assert.ok(leaf.includes(flag), leaf);
        assert.doesNotMatch(leaf, /doctor\|status|binding:\n|CODEX_HOME/);
        assert.equal(stripVTControlCharacters(help(flags, true)), leaf);
      }

      const workspace = join(root, 'workspace');
      await mkdir(workspace);
      await writeFile(
        join(workspace, 'agent.yaml'),
        'schema-version: 1\nagent: {id: standalone}\n',
      );
      await bindCodexWorkspace(data, workspace);
      assert.ok(
        help(['--help']).includes(`agent: standalone\n  workspace: ${await realpath(workspace)}`),
      );

      await writeFile(join(data, 'workspace-binding.json'), '{');
      assert.match(help(['--help']), /binding:\n {2}unreadable/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('applies public setup selections and preserves confirmed binding and credential inputs', async () => {
    const root = await mkdtemp(join(tmpdir(), 'codex-operator-'));
    const data = join(root, 'data');
    const workspace = join(root, 'workspace');
    const runtime = resolve('dist/codex/codex-runtime.js');
    const run = (...args: string[]) => operator(...args, '--json');
    const operator = (...args: string[]) =>
      spawnSync(process.execPath, [runtime, 'operator', '--plugin-data', data, ...args], {
        cwd: root,
        encoding: 'utf8',
        input: '',
        env: { HOME: root, CODEX_HOME: root, PATH: root + ':' + process.env.PATH },
      });
    try {
      await mkdir(workspace);
      await writeFile(
        join(workspace, 'agent.yaml'),
        [
          'schema-version: 1',
          'agent: {id: standalone}',
          'setup-host: {check: test -f host, apply: touch host}',
          'setup-agent: {check: test -f agent, apply: touch agent}',
        ].join('\n'),
      );
      assert.notEqual(run('binding', 'bind', '--workspace', workspace).status, 0);
      assert.equal(JSON.parse(run('binding', 'inspect').stdout).status, 'unbound');
      const bound = run('binding', 'bind', '--workspace', workspace, '--confirm');
      assert.equal(bound.status, 0, bound.stderr);
      const installed = run('install', '--non-interactive', '--skip-setup-host');
      assert.equal(installed.status, 0, installed.stderr);
      assert.ok(
        JSON.parse(installed.stdout).warnings.some(
          (warning: { code: string }) => warning.code === 'setup-host-skipped',
        ),
      );
      await access(join(workspace, 'agent'));
      await assert.rejects(access(join(workspace, 'host')), { code: 'ENOENT' });
      const doctor = run('doctor', '--debug');
      assert.equal(doctor.status, 1);
      assert.equal(JSON.parse(doctor.stdout).status, 'drift');
      assert.match(doctor.stderr, /agent-system:cli/);
      const human = operator('doctor');
      assert.equal(human.status, 1, human.stderr);
      assert.match(human.stdout, /environment[\s\S]*setup\s+drift[\s\S]*storage[\s\S]*database: /u);
      assert.doesNotMatch(human.stdout, /\x60[^\n]*\.sqlite\x60/u);
      const repeated = operator('install', '--non-interactive', '--skip-setup-host');
      assert.equal(repeated.status, 0, repeated.stderr);
      assert.match(repeated.stdout, /\d+ unchanged[\s\S]*storage[\s\S]*database: /u);
      assert.notEqual(run('credentials', 'set', 'op', '--stdin', '--from-env').status, 0);
      const credentials = run('credentials', 'set', 'op', '--from-env', 'CI_OP_TOKEN');
      assert.equal(credentials.status, 0, credentials.stderr);
      assert.equal(JSON.parse(credentials.stdout).code, 'codex-op-not-declared');
      assert.notEqual(run('setup', 'inspect').status, 0);
      assert.notEqual(
        run('binding', 'unbind', '--confirm', '--plugin-data', join(root, 'other')).status,
        0,
      );
      assert.equal(JSON.parse(run('binding', 'inspect').stdout).status, 'bound');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('reports the same completed step, failure and recovery through both operator commands', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'operator-parity-'));
    const data = join(workspace, 'plugin-data');
    try {
      await writeFile(
        join(workspace, 'agent.yaml'),
        [
          'schema-version: 1',
          'agent: {id: example}',
          'setup-agent:',
          '  steps:',
          '    - {id: first, apply: "true"}',
          '    - {id: second, apply: "false"}',
          '    - {id: last, apply: "true"}',
        ].join('\n'),
      );
      await bindCodexWorkspace(data, workspace);
      const { loaded } = await readBoundCodexWorkspace(data);
      const lifecycle = new SetupLifecycleService({
        run: async (command) => ({
          exitCode: command.kind === 'shell' && command.script === 'false' ? 1 : 0,
          timedOut: false,
          truncated: false,
        }),
      });
      for (const { json, color } of [
        { json: false, color: { NO_COLOR: '1' } },
        { json: false, color: { FORCE_COLOR: '3' } },
        { json: true, color: { FORCE_COLOR: '3' } },
      ]) {
        const codex = spawnSync(
          process.execPath,
          [
            resolve('dist/codex/codex-runtime.js'),
            'operator',
            '--plugin-data',
            data,
            'install',
            '--yes',
            ...(json ? ['--json'] : []),
          ],
          {
            encoding: 'utf8',
            env: { HOME: workspace, CODEX_HOME: workspace, PATH: process.env.PATH, ...color },
          },
        );
        let stdout = '',
          stderr = '',
          exit = 0;
        await installAgentSystem({
          workspaceDir: workspace,
          json,
          styles: createCliStyles(color),
          yes: true,
          manifestService: { loadForCommandDirectory: async () => loaded },
          installService: {
            install: async (input) => ({
              ...(await lifecycle.reconcile(input)),
              agentId: input.manifest.agent.id,
              workspaceDir: input.workspaceDir,
            }),
          },
          output: {
            writeStdout: (value) => {
              stdout += value;
            },
            writeStderr: (value) => {
              stderr += value;
            },
          },
          setExitCode: (value) => {
            exit = value;
          },
        });
        assert.equal(exit, 1);
        assert.equal(codex.status, exit, codex.stderr);
        for (const diagnostics of [stderr, codex.stderr]) assert.match(diagnostics, /setup\/last/u);
        if (json) {
          const hosted = JSON.parse(stdout);
          const standalone = JSON.parse(codex.stdout);
          const { outcomes, unattempted, ...common } = standalone;
          assert.deepEqual(
            outcomes.slice(0, 2).map((row: { component: string }) => row.component),
            ['agent-storage', 'agent-system-storage'],
          );
          assert.deepEqual(unattempted, [...hosted.unattempted, { component: 'lifecycle' }]);
          assert.deepEqual(outcomes.slice(2), hosted.outcomes);
          for (const key of Object.keys(common))
            if (key in hosted) assert.deepEqual(common[key], hosted[key], key);
          assert.equal(hosted.blocked.stepId, 'second');
          assert.equal(hosted.unattempted[0].stepId, 'last');
        } else {
          for (const report of [stdout, codex.stdout]) assert.match(report, /id: first/u);
          assert.match(codex.stdout, /agent-system-storage/u);
        }
      }
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it('uses bound storage and preserves shared identity and cleanup settings when another agent installs', async () => {
    const root = await mkdtemp(join(tmpdir(), 'codex-backend-'));
    try {
      const workspace = join(root, 'workspace');
      const pluginData = join(root, 'data');
      const config = join(root, 'openclaw.json');
      const saved = join(pluginData, 'instance', 'config.json');
      await mkdir(workspace);
      await writeFile(join(workspace, 'agent.yaml'), 'schema-version: 1\nagent: {id: emori}\n');
      await bindCodexWorkspace(pluginData, workspace);
      const run = (args: string[], input = {}) =>
        spawnSync(
          process.execPath,
          ['dist/codex/codex-runtime.js', ...args, '--plugin-data', pluginData],
          {
            encoding: 'utf8',
            input: JSON.stringify(input),
            env: { ...process.env, OPENCLAW_CONFIG_PATH: config, CODEX_HOME: root },
          },
        );
      await writeFile(
        config,
        '{"plugins":{"entries":{"agent-system":{"config":{"storage":{"backend":"file"}}}}}}',
      );
      await mkdir(dirname(saved), { recursive: true, mode: 0o700 });
      await writeFile(join(dirname(saved), 'storage.json'), '{"backend":"file"}', { mode: 0o600 });
      const before = run(['setup', 'inspect']);
      assert.equal(before.status, 0, before.stderr);
      await assert.rejects(access(saved), { code: 'ENOENT' });
      const installed = run(['setup', 'install']);
      assert.equal(installed.status, 0, installed.stderr);
      await assert.rejects(access(saved), { code: 'ENOENT' });
      const renamed = run(['instance', 'rename'], { name: 'pilot' });
      assert.equal(renamed.status, 0, renamed.stderr);
      const operatorSettings = '{"storage":{"backend":"sqlite"},"cleanup":{"graceMinutes":17}}\n';
      await writeFile(saved, operatorSettings, { mode: 0o600 });
      const second = join(root, 'second');
      await mkdir(second);
      await writeFile(
        join(second, 'agent.yaml'),
        'schema-version: 1\nagent: {id: smutlord}\nstorage: {backend: {type: sqlite}}\n',
      );
      await bindCodexWorkspace(pluginData, second);
      const repeated = run(['setup', 'install']);
      assert.equal(repeated.status, 0, repeated.stderr);
      assert.equal(await readFile(saved, 'utf8'), operatorSettings);
      const current = run(['instance', 'inspect']);
      assert.equal(current.status, 0, current.stderr);
      assert.equal(JSON.parse(current.stdout).displayName, 'pilot');

      await writeFile(saved, '{"storage":{"backend":"file"}}');
      const file = run(['setup', 'install']);
      assert.equal(file.status, 1);
      assert.match(file.stderr, /file workflow storage has been retired/i);
      await writeFile(saved, '{"storage":{"backend":"sqltie"}}');
      const invalid = run(['setup', 'install']);
      assert.equal(invalid.status, 1);
      assert.match(invalid.stderr, /storage.backend/u);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects copied native inventories and effect receipts before reading state or performing effects', () => {
    const cases = [
      {
        args: ['automations', 'prepare'],
        input: { digest: 'a'.repeat(64) },
        code: 'automation-model-request-invalid',
      },
      {
        args: ['automations', 'plan'],
        input: { projects: {} },
        code: 'native-inventory-binding-override',
      },
      {
        args: ['instance', 'rotate'],
        input: { expectedInstanceId: 'owned-id' },
        code: 'instance-model-request-invalid',
      },
      {
        args: ['notifications', 'reset'],
        input: { yes: true, confirmation: 'receipt' },
        code: 'notification-reset-model-request-invalid',
      },
      {
        args: ['dispatch', 'next'],
        input: { projects: [], threads: {} },
        code: 'native-inventory-binding-override',
      },
      {
        args: ['dispatch', 'review', 'next'],
        input: { projects: [], threads: {} },
        code: 'native-inventory-binding-override',
      },
    ];
    for (const test of cases) {
      const result = spawnSync(
        process.execPath,
        ['dist/codex/codex-runtime.js', ...test.args, '--plugin-data', '/unused'],
        {
          input: JSON.stringify(test.input),
          env: { ...process.env, CODEX_THREAD_ID: 'native-caller' },
          encoding: 'utf8',
          timeout: 10000,
        },
      );
      assert.ifError(result.error);
      assert.equal(result.status, 1);
      assert.equal(JSON.parse(result.stderr).code, test.code);
    }
  });

  it('should accept empty lookup input while retaining native caller binding', () => {
    for (const input of ['', ' \n', '{}', '{"threadId":"foreign"}']) {
      const env = { ...process.env };
      delete env.CODEX_THREAD_ID;
      const result = spawnSync(
        process.execPath,
        ['dist/codex/codex-runtime.js', 'turn-context', '--plugin-data', '/unused'],
        { input, env, encoding: 'utf8', timeout: 10000 },
      );
      assert.ifError(result.error);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      assert.equal(
        JSON.parse(result.stderr).code,
        input.includes('threadId')
          ? 'turn-context-request-invalid'
          : 'turn-context-native-caller-required',
      );
    }
  });
  it('should deliver a private per-prompt probe without receipts or plugin state changes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'codex-turn-probe-'));
    const workspace = join(root, 'workspace');
    const pluginData = join(root, 'data');
    try {
      await mkdir(workspace);
      await writeFile(join(workspace, 'agent.yaml'), 'schema-version: 1\nagent:\n  id: probe\n');
      await bindCodexWorkspace(pluginData, workspace);
      const files = await readdir(pluginData);
      const before = await Promise.all(
        files.map((file) => readFile(join(pluginData, file), 'utf8')),
      );
      for (const turn of ['initial-assignment', 'later-feedback']) {
        const result = spawnSync(
          process.execPath,
          ['dist/codex/codex-runtime.js', 'user-prompt-submit'],
          {
            input: JSON.stringify({
              hook_event_name: 'UserPromptSubmit',
              session_id: 'native-thread',
              turn_id: turn,
              prompt: 'PRIVATE-PROVIDER-TEXT',
            }),
            env: { ...process.env, PLUGIN_DATA: pluginData },
            encoding: 'utf8',
            timeout: 10000,
          },
        );
        assert.ifError(result.error);
        assert.equal(result.status, 0);
        assert.equal(result.stderr, '');
        const output = JSON.parse(result.stdout).hookSpecificOutput;
        assert.equal(output.hookEventName, 'UserPromptSubmit');
        const facts = JSON.parse(output.additionalContext.split('\n')[1]);
        assert.equal(facts.contextProbe.runtime, 'codex');
        assert.deepEqual(facts.currentTurn, { threadId: 'native-thread', turnId: turn });
        assert.doesNotMatch(result.stdout, /PRIVATE-PROVIDER-TEXT/);
      }
      assert.deepEqual(await readdir(pluginData), files);
      assert.deepEqual(
        await Promise.all(files.map((file) => readFile(join(pluginData, file), 'utf8'))),
        before,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it('should keep probe failures silent and non-blocking', async () => {
    const root = await mkdtemp(join(tmpdir(), 'codex-turn-probe-unbound-'));
    try {
      for (const input of [
        '',
        'not-json',
        JSON.stringify({
          hook_event_name: 'UserPromptSubmit',
          session_id: 'chat',
          turn_id: 'turn',
        }),
      ]) {
        const result = spawnSync(
          process.execPath,
          ['dist/codex/codex-runtime.js', 'user-prompt-submit'],
          {
            input,
            env: { ...process.env, PLUGIN_DATA: root },
            encoding: 'utf8',
            timeout: 10000,
          },
        );
        assert.ifError(result.error);
        assert.equal(result.status, 0);
        assert.equal(result.stderr, '');
        assert.deepEqual(JSON.parse(result.stdout), {});
      }
      assert.deepEqual(await readdir(root), []);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it('should report an early pickup failure in its native envelope while exiting unsuccessfully', async () => {
    const root = await mkdtemp(join(tmpdir(), 'codex-pickup-failure-'));
    try {
      const result = spawnSync(
        process.execPath,
        ['dist/codex/codex-runtime.js', 'intake', 'pickup', '--plugin-data', root],
        { input: '{}', encoding: 'utf8', timeout: 10000 },
      );
      assert.ifError(result.error);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      const failure = JSON.parse(result.stderr);
      assert.equal(failure.status, 'error');
      assert.match(failure.response, /<decision>NOTIFY<\/decision>/);
      assert.match(failure.response, /❌ SCAN BLOCKED/);
      assert.match(failure.response, /Issue pickup/);
      assert.ok(failure.response.includes(failure.code));
      assert.match(failure.response, /Next/);
      assert.equal(failure.notice, undefined);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it('should run the built failure formatter through the saved path launcher', async () => {
    const root = await mkdtemp(join(tmpdir(), 'codex-failure-formatter-'));
    try {
      const saved = codexDispatchHandoff({
        entrypoint: resolve('dist/codex/codex-runtime.js'),
        pluginData: root,
      });
      const output: { exit_code: number; output: string }[] = [];
      await runInNewContext('(async () => {' + saved + '})()', {
        runtimeRoute: 'intake',
        runtimeInput: {
          action: 'failure-response',
          automationId: 'disposable',
          code: 'codex-runtime-failed',
        },
        text: (value: { exit_code: number; output: string }) => output.push(value),
        tools: {
          exec_command: async ({ cmd }: { cmd: string }) => {
            const result = spawnSync('/bin/sh', ['-c', cmd], {
              env: { ...process.env, PATH: dirname(process.execPath) },
              encoding: 'utf8',
              timeout: 10000,
            });
            assert.ifError(result.error);
            return { exit_code: result.status, output: result.stdout + result.stderr };
          },
        },
      });
      assert.equal(output.at(-1)!.exit_code, 0);
      assert.equal(JSON.parse(output.at(-1)!.output).status, 'failure');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('should reject unsupported node before accessing workflow state', async () => {
    const root = await mkdtemp(join(tmpdir(), 'codex-node-version-'));
    try {
      const result = spawnSync(
        process.execPath,
        [
          '--import',
          'data:text/javascript,Object.defineProperty(process.versions,"node",{value:"1.0.0"})',
          'dist/codex/codex-runtime.js',
          'intake',
          'scan',
          '--plugin-data',
          join(root, 'uncreated'),
        ],
        { input: '{}', encoding: 'utf8', timeout: 10000 },
      );
      assert.ifError(result.error);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      const failure = JSON.parse(result.stderr);
      assert.equal(failure.code, 'codex-node-version-unsupported');
      assert.match(failure.message, /1\.0\.0.*PATH/u);
      assert.deepEqual(await readdir(root), []);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it('should explain unsupported input flags before reading workflow stdin', () => {
    for (const route of ['dispatch', 'continuation', 'delivery', 'feedback']) {
      const result = spawnSync(
        process.execPath,
        ['dist/codex/codex-runtime.js', route, '--plugin-data', '/unused', '--input', '-'],
        { input: '', encoding: 'utf8', timeout: 10000 },
      );
      assert.ifError(result.error);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      const failure = JSON.parse(result.stderr);
      assert.equal(failure.status, 'error');
      assert.match(failure.message, /--plugin-data.*stdin.*--input/);
    }
  });
  it('should unwrap prepared publication input only under the visible publish command', () => {
    const input = JSON.stringify({
      status: 'prepared',
      publishRequest: { action: 'publish', id: 'invalid' },
    });
    for (const [action, code] of [
      ['publish', 'native-context-binding-override'],
      ['prepare', 'workflow-prepared-publication-invalid'],
    ]) {
      const result = spawnSync(
        process.execPath,
        ['dist/codex/codex-runtime.js', 'delivery', action!, '--plugin-data', '/unused'],
        { input, encoding: 'utf8', timeout: 10000 },
      );
      assert.ifError(result.error);
      assert.equal(result.status, 1);
      const failure = JSON.parse(result.stderr);
      assert.equal(failure.code, code);
    }
  });

  it('should diagnose missing or malformed workflow stdin before accessing state without echoing input', () => {
    for (const input of ['', '{"private-value":']) {
      const result = spawnSync(
        process.execPath,
        ['dist/codex/codex-runtime.js', 'dispatch', 'context', '--plugin-data', '/unused'],
        { input, encoding: 'utf8', timeout: 10000 },
      );
      assert.ifError(result.error);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      const failure = JSON.parse(result.stderr);
      assert.equal(failure.code, 'workflow-request-invalid');
      assert.equal(failure.notice.severity, 'error');
      assert.match(failure.notice.message, /^> ## ❌/);
      assert.ok(failure.notice.message.includes('`workflow-request-invalid`'));
      assert.equal(typeof failure.presentationInstructions, 'string');
      assert.match(failure.message, /JSON on stdin/);
      assert.match(failure.message, /no workflow operation was attempted/);
      assert.doesNotMatch(result.stderr, /private-value/);
    }
  });

  it('should reject a hidden publish request passed to the preparation command', async () => {
    const result = spawnSync(
      process.execPath,
      ['dist/codex/codex-runtime.js', 'delivery', 'prepare', '--plugin-data', '/unused'],
      {
        input: JSON.stringify({ action: 'publish', id: 'a'.repeat(64) }),
        encoding: 'utf8',
        timeout: 10000,
      },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.equal(JSON.parse(result.stderr).message, 'workflow-command-action-mismatch');
  });

  it('should route manual launch through the built command to the binding guard', async () => {
    const root = await mkdtemp(join(tmpdir(), 'codex-launch-route-'));
    try {
      const result = spawnSync(
        process.execPath,
        ['dist/codex/codex-runtime.js', 'dispatch', 'launch', 'context', '--plugin-data', root],
        {
          input: JSON.stringify({
            action: 'launch',
            operation: 'context',
            target: 'tanaabased/big-test-bucket#1',
          }),
          encoding: 'utf8',
          timeout: 10000,
        },
      );
      assert.ifError(result.error);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      assert.equal(JSON.parse(result.stderr).code, 'intake-binding-unavailable');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
