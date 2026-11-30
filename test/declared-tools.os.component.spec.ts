import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

import {
  bindCodexWorkspace,
  unbindCodexWorkspace,
} from '../agent/identity/codex-workspace-binding.ts';
import { codexOpCredential } from '../credentials/codex-op.ts';
import { opFixture } from './codex-op-process-fixture.ts';
import runCodexDeclaredTool from '../tools/declared/codex.ts';
import runDeclaredTool from '../tools/declared/run.ts';

describe('declared tool execution', () => {
  it('separates standalone operator options from literal child flags and preserves exit status', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'declared-argv-'));
    const data = join(workspace, 'plugin-data');
    const run = (options: string[]) =>
      spawnSync(
        process.execPath,
        [
          '--import',
          'tsx',
          resolve('agent/codex-runtime.ts'),
          'operator',
          '--plugin-data',
          data,
          'tool',
          ...options,
          'probe',
          '--',
          '--help',
          '--json',
          '--debug',
          'two words',
        ],
        {
          encoding: 'utf8',
          input: '',
          env: { HOME: workspace, CODEX_HOME: workspace, PATH: '/usr/bin:/bin' },
        },
      );
    try {
      await writeFile(
        join(workspace, 'agent.yaml'),
        [
          'schema-version: 1',
          'agent: {id: test}',
          'tools: {probe: {executable: ./probe, environment: []}}',
        ].join('\n'),
      );
      await writeFile(
        join(workspace, 'probe'),
        '#!/bin/sh\nprintf "%s\\n" "$@"\nprintf detail >&2\nexit 17\n',
        { mode: 0o700 },
      );
      await bindCodexWorkspace(data, workspace);
      const plain = run([]);
      assert.equal(plain.status, 17, plain.stderr);
      assert.equal(plain.stdout, '--help\n--json\n--debug\ntwo words\n');
      assert.equal(plain.stderr, 'detail');
      const json = run(['--json']);
      assert.equal(json.status, 17, json.stderr);
      assert.equal(json.stderr, '');
      const result = JSON.parse(json.stdout);
      assert.equal(result.stdout, plain.stdout);
      assert.equal(result.stderr, plain.stderr);
      assert.equal(result.exitCode, plain.status);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it('rejects stale declarations, denied calls and missing targets before credential resolution', async () => {
    let lookups = 0;
    let launches = 0;
    const binding = {
      workspace: tmpdir(),
      cwd: tmpdir(),
      hostPath: '/bin',
      hostExclusions: [],
      shimDirectories: [],
      baseline: {},
      declarations: { site: { executable: process.execPath, environment: ['VALUE'] } },
      async authorize() {},
      async resolveValues() {
        lookups++;
        return {};
      },
      async run() {
        launches++;
        throw new Error('unexpected launch');
      },
    };
    const input = { id: 'site', argv: [] };
    await assert.rejects(runDeclaredTool(input, { ...binding, declarations: {} }), {
      code: 'tool_unavailable',
    });
    await assert.rejects(
      runDeclaredTool(input, {
        ...binding,
        authorize: async () => {
          throw new Error('denied');
        },
      }),
      /denied/,
    );
    await assert.rejects(
      runDeclaredTool(input, {
        ...binding,
        declarations: { site: { executable: 'missing-test-cli', environment: ['VALUE'] } },
      }),
      { code: 'tool_unavailable' },
    );
    assert.equal(lookups, 0);
    await assert.rejects(runDeclaredTool(input, binding), { code: 'credential_unavailable' });
    assert.equal(lookups, 1);
    assert.equal(launches, 0);
  });

  it('delivers only the selected binding value from a bulk environment and rejects stale declarations', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'codex-declared-'));
    const data = join(workspace, 'plugin-data');
    const manifest = join(workspace, 'agent.yaml');
    const declaration = [
      'schema-version: 1',
      'agent: {id: test}',
      'environment: {op: shared-id}',
      'tools: tools.yaml',
    ].join('\n');
    const tools = join(workspace, 'tools.yaml');
    try {
      await writeFile(manifest, declaration);
      await writeFile(tools, 'probe: {executable: ./probe, environment: [DB_PASSWORD]}');
      await writeFile(
        join(workspace, 'probe'),
        [
          '#!/bin/sh',
          'test "$DB_PASSWORD" = fixture-shared-value && test -z "$OTHER_VALUE$OP_SERVICE_ACCOUNT_TOKEN" || exit 9',
          'printf "%s" "$1"',
        ].join('\n'),
        { mode: 0o700 },
      );
      await bindCodexWorkspace(data, workspace);
      const op = opFixture(new Map());
      const client = op.createClient!;
      op.createClient = async (...args) => ({
        ...(await client(...args)),
        async getVariables() {
          return {
            variables: [
              { name: 'DB_PASSWORD', masked: true, value: 'fixture-shared-value' },
              { name: 'OTHER_VALUE', masked: true, value: 'unselected' },
            ],
          };
        },
      });
      const input = { id: 'probe', argv: ['--literal with spaces'] };
      const invoke = () =>
        runCodexDeclaredTool(data, input, undefined, {
          op,
          baseEnvironment: { PATH: '/bin', OP_SERVICE_ACCOUNT_TOKEN: 'unused' },
        });
      await assert.rejects(invoke(), { code: 'credential_unavailable' });
      assert.equal((await (await codexOpCredential(data, op))!.enroll()).status, 'healthy');
      const result = await invoke();
      assert.equal(result.exitCode, 0);
      assert.equal(result.stdout, input.argv[0]);
      await writeFile(tools, '{}');
      await assert.rejects(invoke(), { code: 'tool_unavailable' });
      await unbindCodexWorkspace(data);
      await assert.rejects(invoke(), { code: 'codex-workspace-unbound' });
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it('preserves arguments, scopes selected values to the child and accepts target edits', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'declared-tool-'));
    try {
      const script = join(workspace, 'command');
      const write = (version: string) =>
        writeFile(
          script,
          '#!/bin/sh\n[ "$SELECTED_TEST_VALUE" = fixture ] && [ -z "${UNRELATED_TEST_VALUE+x}" ] || exit 1\nprintf "%s:%s" ' +
            version +
            ' "$1"\n',
          { mode: 0o700 },
        );
      const invoke = () =>
        runDeclaredTool(
          { id: 'site', argv: ['a b; $HOME'] },
          {
            workspace,
            cwd: workspace,
            hostPath: '/bin',
            hostExclusions: [],
            shimDirectories: [],
            baseline: {},
            declarations: {
              site: { executable: './command', environment: ['SELECTED_TEST_VALUE'] },
            },
            async authorize() {},
            async resolveValues(names) {
              assert.deepEqual(names, ['SELECTED_TEST_VALUE']);
              return { SELECTED_TEST_VALUE: 'fixture', UNRELATED_TEST_VALUE: 'unrelated' };
            },
            async run(request) {
              const { stdout, stderr } = await promisify(execFile)(
                request.executable,
                request.argv,
                { cwd: request.cwd, env: request.environment },
              );
              return { stdout, stderr, exitCode: 0, timedOut: false, truncated: false };
            },
          },
        );
      const original = process.env.SELECTED_TEST_VALUE;
      await write('before');
      assert.equal((await invoke()).stdout, 'before:a b; $HOME');
      await write('after');
      assert.equal((await invoke()).stdout, 'after:a b; $HOME');
      assert.equal(process.env.SELECTED_TEST_VALUE, original);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });
});
