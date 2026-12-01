import assert from 'node:assert/strict';

import { normalizeAgentSetup } from '../manifest/setup-schema.ts';

import { agentCommandSecurityGuidance } from '../agent/command-security.ts';
import type { OpenClawDispatchRecord } from '../agent/tasks/dispatch/openclaw-dispatch-state.ts';
import openclawTurnContext from '../agent/tasks/context/openclaw-turn-context.ts';
import registerAgentSystemHooks from '../core/register-hooks.ts';

describe('core/register-hooks', () => {
  it('should supply private context for native runs without an optional current message id', async () => {
    const traces: string[] = [];
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const record = {
      id: 'a'.repeat(64),
      threadId: 'agent:data:dashboard:issue',
      context: '{"body":"PRIVATE-GITHUB-FACT"}',
      request: { key: 'agent:data:dashboard:issue', agentId: 'data' },
      sessionCreation: { verified: true, sessionId: 'one' },
      nativeTurns: [{ role: 'assessment', turn: { runId: 'assessment' } }],
    } as OpenClawDispatchRecord;
    registerAgentSystemHooks(
      {
        logger: { debug: (message: string) => traces.push(message) },
        on(name: string, handler: (...args: unknown[]) => unknown) {
          handlers.set(name, handler);
        },
      } as never,
      {
        async loadForRuntimeContext() {
          return {
            status: 'loaded',
            scope: { agentId: 'data', workspaceDir: '/workspace' },
            path: '/workspace/agent.yaml',
            digest: 'digest',
            manifest: { schemaVersion: 1, agent: { id: 'data' } },
            diagnostics: [],
            validationChecks: [],
          } as const;
        },
      },
      { guidance: () => [] },
      async (_manifest, _workspace, binding) => openclawTurnContext(record, binding),
    );
    const hook = handlers.get('before_prompt_build')!;
    const binding = {
      agentId: 'data',
      sessionKey: record.threadId,
      sessionId: 'one',
      runId: 'assessment',
      hookInvocation: { assertActive() {} },
    };
    const event = { prompt: 'Assess the issue.', messages: [] };
    for (const currentUserMessageId of [undefined, 'native-input']) {
      const output = (await hook({ ...event, currentUserMessageId }, binding)) as {
        appendContext: string;
        appendSystemContext: string;
      };
      assert.doesNotMatch(output.appendContext, /PRIVATE-GITHUB-FACT/);
      assert.match(output.appendContext, /"runId":"assessment"/);
      assert.doesNotMatch(output.appendSystemContext, /PRIVATE-GITHUB-FACT/);
      if (currentUserMessageId) assert.match(output.appendContext, /native-input/);
      else assert.doesNotMatch(output.appendContext, /inputId/);
    }
    const later = (await hook(event, { ...binding, runId: 'later' })) as {
      appendContext: string;
    };
    assert.doesNotMatch(later.appendContext, /RETAINED-PLAN/);
    assert.match(later.appendContext, /"runId":"later"/);
    for (const authority of [
      {
        hookInvocation: {
          assertActive() {
            throw new Error('hook expired');
          },
        },
      },
    ]) {
      const refused = (await hook(event, { ...binding, ...authority })) as {
        appendContext: string;
        appendSystemContext: string;
      };
      assert.doesNotMatch(refused.appendContext, /"runId":"assessment"/);
      assert.match(refused.appendSystemContext, /context lookup is unavailable/);
    }
    await hook(event, { ...binding, sessionId: 'other' });
    assert.ok(traces.some((line) => line.includes('"outcome":"no-retained-binding"')));
    assert.ok(
      traces.some((line) => line.includes('"runId":"later","outcome":"task-context-appended"')),
    );
    assert.ok(traces.some((line) => line.includes('"outcome":"lookup-or-invocation-failed"')));
    assert.doesNotMatch(traces.join('\n'), /PRIVATE-GITHUB-FACT|native-input|Assess the issue/u);
    const visible = structuredClone(event);
    record.feedback = {
      baseline: {},
      events: [{ id: 'comment', turn: { runId: 'feedback' } }],
    } as OpenClawDispatchRecord['feedback'];
    const feedback = (await hook(event, { ...binding, runId: 'feedback' })) as {
      appendContext: string;
      appendSystemContext: string;
    };
    assert.match(feedback.appendContext, /"stage":"feedback"/);
    assert.doesNotMatch(feedback.appendContext, /"eventId"/);
    assert.doesNotMatch(feedback.appendSystemContext, /PRIVATE-GITHUB-FACT/);
    assert.deepEqual(event, visible);
    for (const change of [
      { runId: undefined },
      { sessionKey: 'other' },
      { sessionId: 'replaced' },
      { agentId: 'other' },
    ]) {
      const output = (await hook(event, { ...binding, ...change })) as {
        appendContext?: string;
      };
      assert.equal(JSON.parse(output.appendContext!.split('\n')[1]!).git.protocol, 'ssh');
      assert.doesNotMatch(output.appendContext!, /receipt|currentTurn/);
    }
  });

  it('should leave unmanaged prompts quiet and qualify failed lookup recovery', async () => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    let fail = false;
    registerAgentSystemHooks(
      {
        on(name: string, handler: (...args: unknown[]) => unknown) {
          handlers.set(name, handler);
        },
      } as never,
      {
        async loadForRuntimeContext() {
          return {
            status: 'loaded',
            scope: { agentId: 'data', workspaceDir: '/workspace' },
            path: '/workspace/agent.yaml',
            digest: 'digest',
            manifest: { schemaVersion: 1, agent: { id: 'data' } },
            diagnostics: [],
            validationChecks: [],
          } as const;
        },
      },
      { guidance: () => [] },
      async () => {
        if (fail) throw new Error('private-lookup-error');
        return undefined;
      },
    );
    const hook = handlers.get('before_prompt_build')!;
    const binding = {
      agentId: 'data',
      sessionKey: 'agent:data:main',
      sessionId: 'one',
      runId: 'run',
    };
    const quiet = (await hook({}, binding)) as { appendSystemContext: string };
    assert.doesNotMatch(quiet.appendSystemContext, /agent_system_context|task context/);
    fail = true;
    const failed = (await hook({}, binding)) as { appendSystemContext: string };
    assert.match(
      failed.appendSystemContext,
      /If this conversation is expected to own managed issue work/,
    );
    assert.match(failed.appendSystemContext, /unmanaged-turn/);
    assert.doesNotMatch(failed.appendSystemContext, /private-lookup-error/);
  });

  it('should load manifest metadata for lifecycle and prompt hooks', async () => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const calls: Array<{ agentId?: string; trigger: string }> = [];
    registerAgentSystemHooks(
      {
        on(name: string, handler: (...args: unknown[]) => unknown) {
          handlers.set(name, handler);
        },
      } as never,
      {
        async loadForRuntimeContext(context, trigger) {
          calls.push({ agentId: context.agentId, trigger });
          return { status: 'unresolved', diagnostics: [] };
        },
      },
      { guidance: () => [] },
    );

    await handlers.get('session_start')?.({}, { agentId: 'tanaabot', sessionId: 'one' });
    await handlers.get('before_prompt_build')?.({}, { agentId: 'tanaabot', sessionId: 'one' });

    const feedbackRun = 'a'.repeat(64) + ':feedback:' + 'b'.repeat(64);
    await handlers.get('llm_input')?.({ runId: feedbackRun, prompt: 'feedback' }, {});
    assert.deepEqual(calls, [
      { agentId: 'tanaabot', trigger: 'session_start' },
      { agentId: 'tanaabot', trigger: 'before_prompt_build' },
    ]);
  });

  it('should append central and configured tool guidance without setup command text', async () => {
    const normalized = normalizeAgentSetup('echo private-setup-command');
    assert.equal(normalized.status, 'valid');
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    registerAgentSystemHooks(
      {
        on(name: string, handler: (...args: unknown[]) => unknown) {
          handlers.set(name, handler);
        },
      } as never,
      {
        async loadForRuntimeContext() {
          return {
            status: 'loaded',
            scope: { agentId: 'data', workspaceDir: '/workspace' },
            path: '/workspace/agent.yaml',
            digest: 'digest',
            manifest: { schemaVersion: 1, agent: { id: 'data' }, setup: normalized.setup },
            diagnostics: [],
            validationChecks: [],
          } as const;
        },
      },
      { guidance: () => ['Prefer the configured Agent System tool.'] },
    );

    const result = await handlers.get('before_prompt_build')?.(
      {},
      { agentId: 'data', sessionId: 'one' },
    );

    assert.deepEqual(result, {
      appendSystemContext: `${agentCommandSecurityGuidance}\n\nPrefer the configured Agent System tool.`,
      appendContext:
        'Agent System Git context for GitHub repositories (keep private):\n' +
        JSON.stringify({ git: { protocol: 'ssh' } }),
    });
  });
});
