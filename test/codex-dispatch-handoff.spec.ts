import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';

import codexDispatchHandoff, {
  codexNativeHandoff,
} from '../agent/tasks/dispatch/codex-dispatch-handoff.ts';

const runtime = {
  nodeExecutable: '/node',
  entrypoint: "/plugin's runtime.js",
  pluginData: '/private/data',
};
const request = {
  prompt: 'Keep every clause.\n`$quoted` "text"',
  title: '#42: POEM',
  model: 'model',
  thinking: 'medium',
  target: { type: 'project', projectId: 'project', environment: { type: 'worktree' } },
};
const target = 'https://github.com/owner/repo/issues/42';
const prepared = {
  status: 'prepared',
  id: 'receipt',
  request,
  nativeHandoff: codexNativeHandoff('create_thread', request),
};
const routing = { status: 'routing-required', id: 'record-id', digest: 'different-digest' };
const success = (value: unknown) => ({ exit_code: 0, output: JSON.stringify(value) });
const access = { exit_code: 1, output: '{"code":"codex-host-access-required"}' };
const busy = { exit_code: 0, output: '{"status":"busy"}' };
const lockBusy = { exit_code: 1, output: '{"code":"private-state-file-lock-busy"}' };

function fixture(results: (Record<string, unknown> | Error)[], failCreation = false) {
  const commands: Record<string, unknown>[] = [];
  const polls: Record<string, unknown>[] = [];
  const creations: unknown[] = [];
  const output: unknown[] = [];
  const context = {
    runtimeRoute: 'dispatch',
    runtimeInput: {} as Record<string, unknown>,
    tools: {
      exec_command: async (input: Record<string, unknown>) => {
        commands.push(input);
        assert.ok(results.length);
        const result = results.shift();
        if (result instanceof Error) throw result;
        return result;
      },
      write_stdin: async (input: Record<string, unknown>) => {
        polls.push(input);
        assert.ok(results.length);
        return results.shift();
      },
      mcp__codex_app__create_thread: async (input: unknown) => {
        creations.push(input);
        if (failCreation) throw new Error('native rejection');
        return { threadId: 'child' };
      },
      mcp__codex_app__set_thread_archived: async (input: unknown) => {
        creations.push(input);
        if (failCreation) throw new Error('native rejection');
        return {};
      },
      mcp__codex_app__send_message_to_thread: async (input: unknown) => {
        creations.push(input);
        if (failCreation) throw new Error('native rejection');
        return {};
      },
    },
    text: (value: unknown) => output.push(value),
    setTimeout: (callback: () => void) => callback(),
  };
  const execute = (input: Record<string, unknown> = { action: 'next' }, route = 'dispatch') => {
    context.runtimeRoute = route;
    context.runtimeInput = input;
    return runInNewContext('(async () => {' + codexDispatchHandoff(runtime) + '})()', context);
  };
  const send = (handoff = prepared.nativeHandoff) =>
    runInNewContext('(async () => {' + handoff + '})()', {
      tools: context.tools,
      text: context.text,
    });
  return { execute, send, commands, polls, creations, output };
}

describe('agent/codex-dispatch-handoff', () => {
  it('should run scan and required observations with one fixed runtime identity', async () => {
    const test = fixture([
      success({ status: 'ready', changed: false }),
      success({ status: 'ready' }),
      success({ status: 'idle' }),
    ]);
    await test.execute({ action: 'scan' }, 'intake');
    assert.equal(test.commands.length, 3);
    assert.ok(
      test.commands.every(({ cmd }) => String(cmd).includes("'--plugin-data' '/private/data'")),
    );
    assert.ok(
      test.commands.every(({ cmd }) => String(cmd).startsWith("'node' '/plugin'\\''s runtime.js'")),
    );
    assert.deepEqual(
      test.commands.map(({ cmd }) => JSON.parse(String(cmd).split('\n')[1]!)),
      [{}, { action: 'observe-denials' }, { action: 'next' }],
    );
    assert.equal(test.commands[2]!.sandbox_permissions, 'require_escalated');
    assert.match(String(test.commands[2]!.cmd), /'continuation' 'next'/);
    assert.equal(test.creations.length, 0);
  });

  it('should stop the fixed preflight at unresolved scans or denial observations', async () => {
    for (const status of ['blocked', 'disabled']) {
      const test = fixture([success({ status })]);
      await test.execute({ action: 'scan' }, 'intake');
      assert.equal(test.commands.length, 1);
    }
    const held = fixture([success({ status: 'ready' }), success({ status: 'blocked' })]);
    await held.execute({ action: 'scan' }, 'intake');
    assert.equal(held.commands.length, 2);
    assert.equal(held.creations.length, 0);
    const denied = fixture([success({ status: 'ready' }), new Error('native rejection')]);
    await assert.rejects(denied.execute({ action: 'scan' }, 'intake'), /native rejection/);
    assert.equal(denied.commands.length, 2);
    assert.equal(denied.creations.length, 0);
  });

  it('should forward the parsed issue, pr and review feedback once through the native send', async () => {
    for (const item of [
      'issues/42#issuecomment-1',
      'pull/42#issuecomment-1',
      'pull/42#discussion_r1',
      'pull/42#pullrequestreview-17',
    ]) {
      for (const fail of [false, true]) {
        const feedback = {
          status: 'feedback-prepared',
          id: 'issue-owner',
          eventId: 'comment-event',
          source: 'https://github.com/org/repo/' + item,
          request: {
            threadId: 'existing-issue-chat',
            prompt:
              `> @pirog plan only; do not push.\n[Comment ↗](https://github.com/org/repo/${item})` +
              '\n```diff\n+  const quoted = "`$literal`";\n }\n```',
          },
        };
        const test = fixture([success(feedback), success({ status: 'delivered' })], fail);
        const next = test.execute(
          { action: 'next' },
          item.startsWith('issues') ? 'dispatch' : 'feedback',
        );
        if (fail) await assert.rejects(next, /native rejection/);
        else await next;
        assert.deepEqual(JSON.parse(JSON.stringify(test.output[0])), {
          status: 'feedback-send-attempt',
          source: feedback.source,
        });
        assert.deepEqual(JSON.parse(JSON.stringify(test.creations)), [feedback.request]);
        await test.execute(
          { action: 'reconcile', source: `https://github.com/org/repo/${item}` },
          'feedback',
        );
        const input = JSON.parse(String(test.commands.at(-1)!.cmd).split('\n')[1]!);
        assert.deepEqual(input, {
          action: 'reconcile',
          source: `https://github.com/org/repo/${item}`,
        });
        assert.equal(test.commands.length, 2);
        assert.equal(test.creations.length, 1);
      }
    }
  });

  it('should preserve separate assignment and comment requests across interleaved preparation', async () => {
    const assignment = codexNativeHandoff('create_thread', request);
    const first = { threadId: 'first-owner', prompt: 'first source\n`quoted` $literal' };
    const second = { threadId: 'second-owner', prompt: 'second source' };
    const handoffs = [first, second].map((input) =>
      codexNativeHandoff('send_message_to_thread', input),
    );
    const test = fixture([]);
    await test.send(handoffs[1]!);
    await test.send(assignment);
    await test.send(handoffs[0]!);
    assert.deepEqual(JSON.parse(JSON.stringify(test.creations)), [second, request, first]);
    assert.equal(test.commands.length, 0);
  });

  it('should expose a returned native refusal without retrying or substituting another transport', async () => {
    const refusal = { isError: true, content: [{ type: 'text', text: 'native approval denied' }] };
    const output: unknown[] = [];
    let calls = 0;
    await runInNewContext('(async () => {' + prepared.nativeHandoff + '})()', {
      text: (value: unknown) => output.push(value),
      tools: {
        mcp__codex_app__create_thread: async (input: unknown) => {
          calls++;
          assert.deepEqual(JSON.parse(JSON.stringify(input)), request);
          return refusal;
        },
      },
    });
    assert.equal(calls, 1);
    assert.deepEqual(output, [refusal]);
  });

  it('should explain missing node in supported host shell diagnostics without retrying', async () => {
    for (const output of [
      '/bin/sh: node: not found',
      'bash: node: command not found',
      'zsh:1: command not found: node',
    ]) {
      const test = fixture([{ exit_code: 127, output }]);
      await assert.rejects(
        test.execute({ action: 'failure-response' }, 'intake'),
        /codex-node-unavailable:.*PATH/u,
      );
      assert.equal(test.commands.length, 1);
    }
  });
  it('should stop on unsupported node without retrying effects or the failure formatter', async () => {
    const test = fixture([
      {
        exit_code: 1,
        output: JSON.stringify({
          code: 'codex-node-version-unsupported',
          message: 'Select compatible Node on PATH.',
        }),
      },
    ]);
    await assert.rejects(test.execute({ action: 'scan' }, 'intake'), /compatible Node on PATH/u);
    assert.equal(test.commands.length, 1);
    assert.equal(test.creations.length, 0);
  });
  it('should pass authored preparation and the semantic target without copying bindings', async () => {
    const test = fixture([success(routing), success(prepared)]);
    await test.execute();
    await test.execute({
      action: 'prepare',
      target,
      title: 'poem',
      assessment: { complexity: 'low' },
    });
    const input = JSON.parse(String(test.commands[1]!.cmd).split('\n')[1]!);
    assert.equal(input.target, target);
    assert.equal('id' in input, false);
    assert.equal('digest' in input, false);
    assert.equal(input.title, 'poem');
    assert.equal(test.creations.length, 0);
    await test.send();
    assert.deepEqual(JSON.parse(JSON.stringify(test.creations)), [request]);
  });

  it('should archive the exact prepared thread without retrying a failed native call', async () => {
    const archive = {
      status: 'retirement-prepared',
      id: 'retirement',
      request: {
        threadId: '01a161b4-d350-70a0-89a6-52d293cf0d11',
        archived: true,
        hostId: 'local',
      },
    };
    for (const fail of [false, true]) {
      const test = fixture([success(archive)], fail);
      await test.execute();
      if (fail)
        await assert.rejects(
          test.send(codexNativeHandoff('set_thread_archived', archive.request)),
          /native rejection/,
        );
      else await test.send(codexNativeHandoff('set_thread_archived', archive.request));
      assert.deepEqual(JSON.parse(JSON.stringify(test.creations)), [archive.request]);
      assert.equal(test.commands.length, 1);
    }
  });

  it('should leave coordinator ownership resolution to the runtime after compaction', async () => {
    const test = fixture([success(prepared)]);
    await test.execute({
      action: 'prepare',
      target,
      title: 'poem',
      assessment: { complexity: 'low' },
    });
    const input = JSON.parse(String(test.commands[0]!.cmd).split('\n')[1]!);
    assert.equal(input.target, target);
    assert.equal('id' in input, false);
    assert.equal('digest' in input, false);
    assert.equal(test.creations.length, 0);
  });

  it('should preserve host access and the exact request across both forms of busy result', async () => {
    for (const [route, input] of [
      ['intake', { action: 'scan' }],
      ['dispatch', { action: 'next', projects: [], threads: {} }],
      ['dispatch', { action: 'reconcile', target }],
      ['dispatch', { action: 'report' }],
      ['continuation', { action: 'next' }],
      [
        'feedback',
        { action: 'reconcile', source: 'https://github.com/org/repo/issues/42#issuecomment-1' },
      ],
    ] as const) {
      const test = fixture([lockBusy, busy, success({ status: 'idle' })]);
      await test.execute(input, route);
      assert.equal(test.commands.length, 3);
      assert.equal(new Set(test.commands.map((command) => command.cmd)).size, 1);
      assert.equal(test.commands[0]!.sandbox_permissions, 'require_escalated');
      assert.ok(
        test.commands
          .slice(1)
          .every((command) => command.sandbox_permissions === 'require_escalated'),
      );
      assert.equal(test.creations.length, 0);
    }
  });

  it('should retry preparation without losing retained routing evidence', async () => {
    const test = fixture([success(routing), lockBusy, success(prepared)]);
    await test.execute();
    await test.execute({ action: 'prepare', title: 'poem', assessment: {} });
    assert.equal(new Set(test.commands.slice(1).map((command) => command.cmd)).size, 1);
    await test.send();
    assert.equal(test.creations.length, 1);
  });

  it('should await complete output and never combine preparation with a native handoff', async () => {
    const json = JSON.stringify(prepared);
    const test = fixture([
      { session_id: 42, output: json.slice(0, 40) },
      { session_id: 42, output: json.slice(40, 80) },
      { exit_code: 0, output: json.slice(80) },
    ]);
    await test.execute({ action: 'prepare', target, title: 'poem', assessment: {} });
    assert.deepEqual(
      test.polls.map((poll) => poll.session_id),
      [42, 42],
    );
    assert.equal(test.commands.length, 1);
    assert.match(String(test.commands[0]!.cmd), /'\/plugin'\\''s runtime\.js'/u);
    assert.equal(test.creations.length, 0);
    assert.equal(test.output.length, 1);
    assert.deepEqual(JSON.parse((test.output[0] as { output: string }).output), prepared);
    await test.send();
    assert.deepEqual(JSON.parse(JSON.stringify(test.creations)), [request]);
  });

  it('should expose runtime failures and stop immediately on native rejection', async () => {
    for (const result of [
      { exit_code: 1, output: 'native approval denied' },
      { exit_code: 0, output: 'truncated json' },
      { exit_code: 1, output: JSON.stringify(prepared) },
      new Error('native rejection'),
    ]) {
      const test = fixture([success(prepared), result]);
      await test.execute();
      await assert.rejects(test.execute());
      assert.equal(test.commands.length, 2);
      assert.equal(test.creations.length, 0);
    }
    const test = fixture([new Error('native rejection'), success(prepared)]);
    await assert.rejects(test.execute(), /native rejection/);
    assert.equal(test.commands.length, 1);
  });

  it('should reconcile the selected issue after a refused preparation without repeating it', async () => {
    const test = fixture([
      success(routing),
      new Error('native rejection'),
      success({ status: 'blocked', nextAction: 'next' }),
    ]);
    await test.execute();
    await assert.rejects(
      test.execute({ action: 'prepare', title: 'poem', assessment: {} }),
      /native rejection/,
    );
    await test.execute({ action: 'reconcile', target });
    const input = JSON.parse(String(test.commands.at(-1)!.cmd).split('\n')[1]!);
    assert.deepEqual(input, { action: 'reconcile', target });
    assert.equal(test.commands.length, 3);
    assert.equal(test.creations.length, 0);
  });

  it('should reconcile a refused creation without sending again', async () => {
    const test = fixture(
      [success(prepared), success({ status: 'blocked', nextAction: 'next' })],
      true,
    );
    await test.execute();
    await assert.rejects(test.send(), /native rejection/);
    await test.execute({ action: 'reconcile', target });
    const input = JSON.parse(String(test.commands.at(-1)!.cmd).split('\n')[1]!);
    assert.deepEqual(input, { action: 'reconcile', target });
    assert.equal(test.creations.length, 1);
  });

  it('should bound busy and access retries without executing a native effect', async () => {
    for (const results of [[busy, lockBusy, busy, lockBusy], [access]]) {
      const test = fixture(results.slice());
      if (results[0] === access) await assert.rejects(test.execute(), /preparation-failed/);
      else await test.execute();
      assert.equal(test.commands.length, results.length);
    }
  });

  it('should invoke each native operation once and propagate an uncertain result without retrying', async () => {
    for (const [tool, input] of [
      ['create_thread', request],
      ['send_message_to_thread', { threadId: 'child', prompt: request.prompt }],
    ] as const) {
      const test = fixture([], true);
      await assert.rejects(test.send(codexNativeHandoff(tool, input)), /native rejection/);
      assert.deepEqual(JSON.parse(JSON.stringify(test.creations)), [input]);
      assert.equal(test.commands.length, 0);
    }
  });

  it('should keep publication and unsupported routes out of scheduled preparation', async () => {
    const test = fixture([]);
    await assert.rejects(test.execute({ action: 'publish' }, 'delivery'), /action-unsupported/);
    await assert.rejects(test.execute({ action: 'publish' }, 'feedback'), /action-unsupported/);
    assert.equal(test.commands.length, 0);
  });
});
