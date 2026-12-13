import implementationMaterial, {
  type ImplementationMaterialRead,
} from '../agent/tasks/implementation/implementation-material.ts';
import {
  bindNativeMaterial,
  nativeMaterialResponse,
} from '../agent/tasks/context/native-material.ts';
import nativeTaskInstructions from '../agent/tasks/context/native-task-instructions.ts';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import { matchFixture, type ChatCompletionRequest, type FixtureResponse } from '@copilotkit/aimock';
import { Value } from 'typebox/value';

import { githubExampleTanaabotPrompt } from '../examples/openclaw-github/model-fixture.ts';
import openClawAIMockEvidence from '../scripts/aimock-evidence.ts';
import resolveScenario from '../scripts/example-model-scenarios.ts';
import withToolSearch, { normalizeToolSearchRequest } from '../scripts/aimock-tool-search.ts';
import { dispatchModelParameters } from '../tools/dispatch/tool-schema.ts';
import {
  assessmentResultContextSchema,
  assessmentResultFormat,
} from '../agent/tasks/assessment/assessment-result.ts';

function request(
  prompt = githubExampleTanaabotPrompt,
  dispatcher = 'dispatch_action',
): ChatCompletionRequest {
  return {
    model: 'gpt-5.5',
    messages: [{ role: 'user', content: prompt }],
    tools: ['tool_search', 'tool_describe', dispatcher].map((name) => ({
      type: 'function',
      function: { name },
    })),
  };
}

function append(request: ChatCompletionRequest, response: FixtureResponse, result: unknown): void {
  assert.ok('toolCalls' in response && response.toolCalls?.length === 1);
  const call = response.toolCalls[0]!;
  const id = `${call.id}_fc-observed_${request.messages.length}`;
  request.messages.push(
    {
      role: 'assistant',
      content: null,
      tool_calls: [
        { id, type: 'function', function: { name: call.name, arguments: call.arguments } },
      ],
    },
    { role: 'tool', tool_call_id: id, content: JSON.stringify(result) },
  );
}

function searchResult(names: string[]) {
  return {
    results: names.map((name) => ({
      query: name,
      candidates: [{ id: `openclaw:${name}`, name, source: 'openclaw', input: '{ args }' }],
    })),
  };
}

async function reply(scenario: ReturnType<typeof withToolSearch>, request: ChatCompletionRequest) {
  const fixture = matchFixture([...scenario.fixtures], request);
  assert.ok(fixture, 'the request must match a strict fixture');
  return {
    fixture,
    response:
      typeof fixture.response === 'function' ? await fixture.response(request) : fixture.response,
  };
}

describe('scripts/aimock-tool-search', () => {
  for (const name of [
    'openclaw-issue-conversation',
    'openclaw-issue-assignment-policy',
    'openclaw-pr-discovery',
    'openclaw-pr-update',
    'openclaw-pr-journey',
  ])
    it(`should recover partial feedback after discovery in ${name}`, async () => {
      const scenario = withToolSearch(resolveScenario(name));
      const replyTarget = 'https://github.com/owner/repo/issues/3#issuecomment-99';
      const facts = {
        receipt: 'a'.repeat(64),
        currentTurn: { runId: 'a'.repeat(64) + ':feedback:' + 'b'.repeat(64) },
        stage: 'feedback',
        entry: 'managed',
        runtime: 'openclaw',
        status: 'verified',
        worktree: '/tmp/owned',
        feedbackLimitation: { code: 'dispatch-turn-delivery-unverified' },
      };
      const input = request(
        `Please follow up.\n*[Comment ↗](${replyTarget})*\n` +
          'Agent System model-only current-turn facts (keep private):\n' +
          JSON.stringify(facts),
      );
      input.messages.unshift({ role: 'system', content: 'Name: Notification Tanaabot' });
      append(
        input,
        (await reply(scenario, input)).response,
        searchResult(['agent_system_context', 'agent_system_dispatch']),
      );
      const refresh = (await reply(scenario, input)).response;
      assert.ok('toolCalls' in refresh && refresh.toolCalls?.length === 1);
      const id = 'openclaw:agent_system_context';
      assert.deepEqual(JSON.parse(refresh.toolCalls[0]!.arguments), { id, args: {} });
      for (const [path, target] of [
        ['/tmp/other', replyTarget],
        [facts.worktree, replyTarget + '0'],
        [facts.worktree, replyTarget],
      ]) {
        const next = structuredClone(input);
        const live = {
          status: 'verified',
          runtime: 'openclaw',
          entry: 'managed',
          stage: 'feedback',
          project: { path },
          feedback: {
            status: 'verified',
            replyTarget: target,
            publication: 'allowed',
            issueStage: 'planning',
            mode: 'plan',
          },
        };
        append(next, refresh, {
          tool: { id, name: 'agent_system_context', source: 'openclaw' },
          result: { content: [{ type: 'text', text: JSON.stringify(live) }] },
        });
        if (path !== facts.worktree || target !== replyTarget) {
          assert.equal(matchFixture([...scenario.fixtures], next), null);
          continue;
        }
        const resumed = (await reply(scenario, next)).response;
        assert.ok('toolCalls' in resumed && resumed.toolCalls?.length === 1);
        const { args } = JSON.parse(resumed.toolCalls[0]!.arguments);
        if (name.startsWith('openclaw-pr-')) assert.equal(args.action, 'implementation-context');
        else assert.equal(args.target, replyTarget);
      }
    });

  it('should report only the selected action and result outcome at the native validation boundary', async () => {
    const hostRequire = createRequire(
      createRequire(import.meta.url).resolve('openclaw/plugin-sdk/plugin-entry'),
    );
    const { validateToolArguments } = await import(hostRequire.resolve('@openclaw/ai/validation'));
    const { normalizeToolParameterSchema } = await import(
      hostRequire.resolve('@openclaw/ai/internal/tool-schema')
    );
    const common = {
      summary: 'A bounded result.',
    };
    for (const parameters of [
      dispatchModelParameters,
      normalizeToolParameterSchema(dispatchModelParameters, {
        modelProvider: 'aimock',
        modelId: 'gpt-5.5',
      }),
    ]) {
      const tool = { name: 'agent_system_dispatch', parameters };
      for (const envelope of [
        {
          action: 'assessment',
          operation: 'render',
          target: 'https://github.com/o/r/issues/3',
        },
      ]) {
        for (const [result, missing, irrelevant] of [
          [
            { ...common, summary: undefined, outcome: 'plan-ready' },
            'summary',
            /questions|remediation/u,
          ],
          [
            { ...common, outcome: 'clarification-needed' },
            'questions',
            /result\.plan|remediation/u,
          ],
          [
            { ...common, outcome: 'operator-setup-blocker', code: 'setup-missing' },
            'remediation',
            /questions|result\.plan/u,
          ],
        ] as const) {
          assert.throws(
            () =>
              validateToolArguments(tool, { name: tool.name, arguments: { ...envelope, result } }),
            (error: unknown) => {
              assert.ok(error instanceof Error);
              const diagnostic = error.message.split('Received arguments:')[0]!;
              assert.ok(diagnostic.includes(`result.${missing}`), diagnostic);
              assert.doesNotMatch(diagnostic, irrelevant);
              return true;
            },
          );
        }
      }
      for (const envelope of [
        { action: 'implementation', operation: 'result' },
        { action: 'implementation-result' },
      ]) {
        const field = envelope.action === 'implementation' ? 'result' : 'implementationResult';
        assert.throws(
          () =>
            validateToolArguments(tool, {
              name: tool.name,
              arguments: { ...envelope, [field]: { outcome: 'done', summary: 'Done.' } },
            }),
          (error: unknown) => {
            assert.ok(error instanceof Error);
            const diagnostic = error.message.split('Received arguments:')[0]!;
            assert.ok(diagnostic.includes(`${field}.fullResult`), diagnostic);
            assert.doesNotMatch(diagnostic, /questions|remediation/u);
            return true;
          },
        );
      }
    }
  });

  it('should accept only a declared validation rejection for the exact discovered call', () => {
    const input = request();
    append(
      input,
      {
        toolCalls: [
          { id: 'call_aimock_discover_validation', name: 'tool_search', arguments: '{}' },
        ],
      },
      searchResult(['agent_system_dispatch']),
    );
    const call = { id: 'call_invalid', name: 'agent_system_dispatch' };
    const error =
      'Invalid arguments for tool "openclaw:agent_system_dispatch": result.summary: must have required property \'summary\';';
    append(
      input,
      {
        toolCalls: [
          {
            id: call.id,
            name: 'dispatch_action',
            arguments: JSON.stringify({
              id: 'openclaw:agent_system_dispatch',
              args: { action: 'assessment' },
            }),
          },
        ],
      },
      { status: 'error', tool: 'dispatch_action', error },
    );
    assert.throws(() => normalizeToolSearchRequest(input), /requested tool/u);
    assert.equal(normalizeToolSearchRequest(input, [], [call]).messages.at(-1)!.content, error);
    for (const allowed of [
      { ...call, id: 'other' },
      { ...call, name: 'read' },
    ]) {
      assert.throws(() => normalizeToolSearchRequest(input, [], [allowed]), /requested tool/u);
    }
    for (const message of [
      error.replace('openclaw:agent_system_dispatch', 'openclaw:read'),
      'Permission denied',
      'Connection failed',
    ]) {
      const wrong = structuredClone(input);
      wrong.messages.at(-1)!.content = JSON.stringify({
        status: 'error',
        tool: 'dispatch_action',
        error: message,
      });
      assert.throws(() => normalizeToolSearchRequest(wrong, [], [call]), /requested tool/u);
    }
  });

  it('should correct one native wrapped rejection on the same direct assessment entry', async () => {
    const scenario = withToolSearch(resolveScenario('openclaw-issue-assessment'));
    const target = 'https://github.com/owner/repo/issues/3';
    const input = request(`Direct issue assessment target: ${target} checkout: /tmp/owned`);
    input.messages.unshift({ role: 'system', content: 'Name: Notification Tanaabot' });
    append(
      input,
      (await reply(scenario, input)).response,
      searchResult(['agent_system_dispatch', 'agent_system_github', 'read']),
    );
    const context = (await reply(scenario, input)).response;
    append(input, context, {
      tool: { id: 'openclaw:agent_system_dispatch', name: 'agent_system_dispatch' },
      result: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              status: 'verified',
              entry: 'direct',
              runtime: 'openclaw',
              target,
              evidence: { source: target },
              resultSchema: assessmentResultContextSchema,

              assessment: { skill: { path: '/fixture/SKILL.md' } },
            }),
          },
        ],
      },
    });
    const sourceRead = (await reply(scenario, input)).response;
    append(input, sourceRead, {
      tool: { id: 'openclaw:agent_system_github', name: 'agent_system_github' },
      result: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              exitCode: 0,
              truncated: false,
              stdout: JSON.stringify({
                title: 'Cleanup',
                body: 'Close disposable issues.',
                comments: [],
              }),
            }),
          },
        ],
      },
    });
    append(input, (await reply(scenario, input)).response, {
      tool: { id: 'openclaw:read', name: 'read' },
      result: { content: [{ type: 'text', text: 'Complete selected assessment method.' }] },
    });
    const invalid = (await reply(scenario, input)).response;
    assert.ok('toolCalls' in invalid && invalid.toolCalls?.[0]);
    const original = JSON.parse(invalid.toolCalls[0].arguments).args;
    assert.equal(original.result.summary, undefined);
    append(input, invalid, {
      status: 'error',
      tool: 'dispatch_action',
      error:
        'Invalid arguments for tool "openclaw:agent_system_dispatch": result.summary: must have required property \'summary\'; result: must match "else" schema.',
    });
    const corrected = (await reply(scenario, input)).response;
    assert.ok('toolCalls' in corrected && corrected.toolCalls?.[0]);
    const correction = JSON.parse(corrected.toolCalls[0].arguments).args;
    assert.deepEqual(correction, {
      ...original,
      result: { ...original.result, summary: 'Assess cleanup documentation only.' },
    });
    append(input, corrected, {
      tool: { id: 'openclaw:agent_system_dispatch', name: 'agent_system_dispatch' },
      result: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              status: 'formatted',
              retained: false,
              responseBlocks: [{ section: 'assessment', markdown: 'Formatted assessment.' }],
            }),
          },
        ],
      },
    });
    assert.deepEqual((await reply(scenario, input)).response, {
      content: 'Formatted assessment.',
    });
  });

  it('should retain truncated history while validating only the current tool exchange', () => {
    const input = request('Previous turn');
    const search = {
      toolCalls: [{ id: 'call_aimock_discover_old', name: 'tool_search', arguments: '{}' }],
    };
    const call = {
      toolCalls: [
        { id: 'call_read', name: 'dispatch_action', arguments: '{"id":"openclaw:read","args":{}}' },
      ],
    };
    append(input, search, searchResult(['read']));
    append(input, call, {
      tool: { id: 'openclaw:read', name: 'read' },
      result: { content: [{ type: 'text', text: 'old result' }] },
    });
    const truncated = '{\n\n⚠️ [... middle content omitted — showing head and tail ...]\n\n}';
    input.messages[2]!.content = truncated;
    input.messages.at(-1)!.content = truncated;
    const history = structuredClone(input.messages);
    input.messages.push({ role: 'user', content: 'Current turn' });
    assert.deepEqual(normalizeToolSearchRequest(input).messages, input.messages);

    append(input, search, searchResult(['read']));
    append(input, call, {
      tool: { id: 'openclaw:read', name: 'read' },
      result: { content: [{ type: 'text', text: 'current result' }] },
    });
    input.messages.push({
      role: 'user',
      content: 'OpenClaw runtime context:\nCurrent runtime facts.\nEnd OpenClaw runtime context.',
    });
    const normalized = normalizeToolSearchRequest(input);
    assert.deepEqual(normalized.messages.slice(0, history.length), history);
    assert.equal(normalized.messages.pop()?.role, 'user');
    input.messages.pop();
    assert.equal(normalized.messages.at(-2)!.tool_calls![0]!.function.name, 'read');
    assert.equal(normalized.messages.at(-1)!.content, 'current result');

    for (const clipped of [
      truncated,
      '{"result":\n\n[... 912 more characters truncated; rerun with narrower args if needed]',
      '{"result":\n\n[... 912 more characters truncated; ask the target session for the missing section or a file containing the full reply; do not repeat the original task]',
      '{"result":\n\n[... 912 chars truncated; partial output at /tmp/tool-output.txt]',
      '[read /tmp/tool-output.txt]',
      '[tool result elided: aggregate tool-result budget exceeded; rerun the command if the output is needed]',
    ]) {
      const clippedHistory = structuredClone(input);
      const earlierResult = clippedHistory.messages.at(-1)!;
      earlierResult.content = clipped;
      assert.throws(() => normalizeToolSearchRequest(clippedHistory), /position=latest/u);
      append(
        clippedHistory,
        { toolCalls: [{ ...call.toolCalls[0]!, id: 'call_later_read' }] },
        {
          tool: { id: 'openclaw:read', name: 'read' },
          result: { content: [{ type: 'text', text: 'later verified result' }] },
        },
      );
      const afterClipping = normalizeToolSearchRequest(clippedHistory).messages;
      assert.equal(afterClipping.at(-1)!.content, 'later verified result');
      earlierResult.content = '{"result":malformed';
      assert.throws(() => normalizeToolSearchRequest(clippedHistory), /position=earlier/u);
      assert.ok(
        !afterClipping
          .slice(history.length)
          .some((m) => m.tool_call_id === earlierResult.tool_call_id),
      );
    }

    const trailing = structuredClone(input);
    const envelope = trailing.messages.at(-1)!.content;
    const note =
      '\n[System note: You called dispatch_action with the same arguments 3 times in a row. Repeating it is unlikely to help. Change your approach: use different arguments or another tool, ask the user, or answer with what you have. After 20 identical calls OpenClaw ends the turn.]';
    trailing.messages.at(-1)!.content = envelope + note;
    assert.equal(normalizeToolSearchRequest(trailing).messages.at(-1)!.content, 'current result');
    trailing.messages.at(-1)!.content =
      envelope +
      note.replace(
        'After 20 identical calls OpenClaw ends the turn.',
        'OpenClaw blocks the 20th identical call.',
      );
    assert.equal(normalizeToolSearchRequest(trailing).messages.at(-1)!.content, 'current result');
    trailing.messages.at(-1)!.content = envelope + note.replace('dispatch_action', 'read');
    assert.throws(() => normalizeToolSearchRequest(trailing), /trailingData=true$/u);
    trailing.messages.at(-1)!.content = envelope + '\nprivate trailing annotation';
    assert.throws(() => normalizeToolSearchRequest(trailing), /trailingData=true$/u);

    const missingDiscovery = structuredClone(input);
    missingDiscovery.messages.splice(history.length + 1, 2);
    assert.throws(() => normalizeToolSearchRequest(missingDiscovery), /discovered tool/u);
    for (const index of [history.length + 2, input.messages.length - 1]) {
      const malformed = structuredClone(input);
      malformed.messages[index]!.content = truncated;
      assert.throws(() => normalizeToolSearchRequest(malformed), SyntaxError);
    }
  });

  it('should carry notification assessment and operator delivery through wrapped tools and retained history', async () => {
    const id = 'a'.repeat(64);
    // test the pinned host's actual projection without importing it into plugin runtime code.
    const hostRequire = createRequire(
      createRequire(import.meta.url).resolve('openclaw/plugin-sdk/plugin-entry'),
    );
    const { normalizeToolParameterSchema } = await import(
      hostRequire.resolve('@openclaw/ai/internal/tool-schema')
    );
    const normalizedDispatch = normalizeToolParameterSchema(dispatchModelParameters, {
      modelProvider: 'aimock',
      modelId: 'gpt-5.5',
    });
    const scenario = withToolSearch(resolveScenario('openclaw-pr-journey'));
    const digest = 'b'.repeat(64);
    const input = request(
      `Agent System: assess this admitted issue and retain its complete plan. Call agent_system_dispatch with action context and id ${id}`,
    );
    input.messages.unshift({ role: 'system', content: 'Name: Notification Tanaabot' });
    input.messages.push({
      role: 'user',
      content:
        'OpenClaw runtime context:\nAgent System model-only current-turn facts (keep private):\n' +
        JSON.stringify({
          receipt: 'a'.repeat(64),
          stage: 'assessment',
          status: 'verified',
          runtime: 'openclaw',
          evidence: { source: 'https://github.com/owner/repo/issues/3' },
          project: { path: '/tmp/owned' },
          assessment: { defaultSkill: true, skill: { path: '/fixture/SKILL.md' } },
          resultFormat: assessmentResultFormat,
        }),
    });
    const discover = async () => {
      append(
        input,
        (await reply(scenario, input)).response,
        searchResult([
          'agent_system_intake',
          'agent_system_dispatch',
          'agent_system_git',
          'agent_system_github',
          'read',
        ]),
      );
    };
    const step = async (stage: string, name: string, result: unknown) => {
      const response = (await reply(scenario, input)).response;
      assert.ok('toolCalls' in response && response.toolCalls?.length === 1);
      const call = response.toolCalls[0]!;
      assert.equal(call.id, `call_notifications_${stage}`);
      assert.equal(call.name, 'dispatch_action');
      const args = JSON.parse(call.arguments);
      assert.equal(args.id, `openclaw:${name}`);
      if (name === 'agent_system_dispatch') {
        assert.ok(Value.Check(dispatchModelParameters, args.args), `${stage}: declared schema`);
        assert.ok(Value.Check(normalizedDispatch, args.args), `${stage}: normalized schema`);
      }
      append(input, response, {
        tool: { id: args.id, name, source: 'openclaw' },
        result: { content: [{ type: 'text', text: JSON.stringify(result) }] },
      });
      return args.args;
    };
    await discover();
    await step('git', 'agent_system_git', {
      exitCode: 0,
      stdout: '/tmp/owned\n',
      truncated: false,
    });
    await step('assessment-skill', 'read', 'Default assessment.');
    await step('assessment-source', 'agent_system_github', {
      exitCode: 0,
      truncated: false,
      stdout: JSON.stringify({ title: 'Cleanup', body: 'Close disposable issues.', comments: [] }),
    });
    await step('native-plan-render', 'agent_system_dispatch', {
      status: 'formatted',
      retained: false,
      assessment: {},
      responseBlocks: [{ section: 'assessment', markdown: 'Choose cleanup behavior.' }],
    });
    await step('native-plan-context', 'agent_system_dispatch', {
      status: 'status-update-context',
      observation: digest,
    });
    const composed = await step('native-plan-compose', 'agent_system_dispatch', {
      status: 'composition-ready',
      id,
      digest,
      selection: { defaultSkill: true, skill: { path: '/tmp/reply/SKILL.md' } },
    });
    assert.match(composed.privateText, /Should disposable test issues/);
    await step('plan-reply-skill', 'read', { content: 'Compose a concise public question.' });
    await step('native-plan-candidate', 'agent_system_dispatch', {
      status: 'candidate-recorded',
      publication: 'workflow-authorized',
    });
    await step('native-plan-publish', 'agent_system_dispatch', {
      status: 'published',
      presentation: '> Published question',
    });
    assert.deepEqual((await reply(scenario, input)).response, { content: '> Published question' });
    input.messages.push(
      { role: 'assistant', content: '> Retained plan' },
      {
        role: 'user',
        content: `Operator request for managed issue ${id}: Yes, close disposable issues after capturing evidence. Implement the retained plan and open a linked pull request.`,
      },
    );
    await discover();
    const workContext = {
      status: 'verified',
      runtime: 'openclaw',
      publicationAuthorized: true,
      instructions: nativeTaskInstructions('openclaw'),
      project: { path: '/tmp/owned' },
      implementation: { defaultSkill: true, skill: { path: '/fixture/SKILL.md' } },
    };
    const contextRequest = { action: 'implementation-context' };
    const receipts: unknown[] = [];
    const materialResponse = (value: unknown, args: Record<string, unknown>) => {
      const projected = {
        ...nativeMaterialResponse(value as Record<string, unknown>, 'agent_system_dispatch', args),
        materialTransport: { tool: 'agent_system_dispatch' },
      };
      receipts.unshift(projected);
      return projected;
    };
    await step(
      'work-context',
      'agent_system_dispatch',
      materialResponse(implementationMaterial(workContext, contextRequest), contextRequest),
    );
    // The host can append runtime context after a tool result without starting a new turn.
    input.messages.push({
      role: 'user',
      content: 'OpenClaw runtime context:\nCurrent runtime facts.',
    });
    let pages = 0;
    for (; pages < 16; pages++) {
      const response = (await reply(scenario, input)).response;
      assert.ok('toolCalls' in response && response.toolCalls?.length === 1);
      const call = response.toolCalls[0]!;
      assert.ok(call.id);
      if (!call.id.startsWith('call_material_')) break;
      const args = JSON.parse(call.arguments);
      assert.equal(args.id, 'openclaw:agent_system_dispatch');
      assert.ok(Value.Check(dispatchModelParameters, args.args));
      assert.ok(Value.Check(normalizedDispatch, args.args));
      const bound = await bindNativeMaterial(
        'agent_system_dispatch',
        args.args,
        (async function* () {
          yield* receipts;
        })(),
      );
      const page = implementationMaterial(
        workContext,
        contextRequest,
        bound.material as ImplementationMaterialRead,
      );
      append(input, response, {
        tool: { id: args.id, name: 'agent_system_dispatch', source: 'openclaw' },
        result: {
          content: [{ type: 'text', text: JSON.stringify(materialResponse(page, args.args)) }],
        },
      });
    }
    assert.ok(pages > 1 && pages < 16);
    await step('implementation-skill', 'read', 'Default implementation.');
    for (const stage of ['apply', 'check', 'add', 'commit']) {
      assert.equal(
        (await step(stage, 'agent_system_git', { exitCode: 0, truncated: false })).cwd,
        '/tmp/owned',
      );
    }
    await step('delivery-prepare', 'agent_system_dispatch', { status: 'prepared', digest });
    assert.equal(
      (
        await step('delivery-publish', 'agent_system_dispatch', {
          status: 'published',
          workflowStatus: 'native-unobserved',
        })
      ).digest,
      undefined,
    );
    const linked = await step('delivery-association', 'agent_system_dispatch', {
      status: 'linked',
      pullRequest: { pullRequestNumber: 456 },
    });
    assert.equal(linked.operation, 'link');
    await step('delivery-compose', 'agent_system_dispatch', {
      status: 'composition-ready',
      digest,
      selection: { defaultSkill: true, skill: { path: '/skills/reply/SKILL.md' } },
    });
    await step('delivery-skill', 'read', { content: 'Reply skill instructions.' });
    await step('delivery-candidate', 'agent_system_dispatch', {
      status: 'announcement-prepared',
      digest,
    });
    await step('delivery-announce', 'agent_system_dispatch', { status: 'announced' });
    const paused = (await reply(scenario, input)).response;
    assert.ok('content' in paused && typeof paused.content === 'string');
    input.messages.push(
      { role: 'assistant', content: paused.content },
      {
        role: 'user',
        content: `Operator request for managed issue ${id}: Show the plan from this conversation and existing PR card again.`,
      },
    );
    await discover();
    assert.equal(
      (
        await step('delivery-present', 'agent_system_dispatch', {
          status: 'presented',
          presentation: '> PR card',
        })
      ).operation,
      'present',
    );
    assert.deepEqual((await reply(scenario, input)).response, {
      content: '> PR card',
    });
  });

  it('should identify a rejected notification tool envelope without exposing call arguments', async () => {
    const scenario = withToolSearch(resolveScenario('openclaw-pr-journey'));
    const input = request(
      `Agent System: assess this admitted issue and retain its complete plan. Call agent_system_dispatch with action context and id ${'a'.repeat(64)}`,
    );
    input.messages.unshift({ role: 'system', content: 'Name: Notification Tanaabot' });
    input.messages.push({
      role: 'user',
      content:
        'OpenClaw runtime context:\nAgent System model-only current-turn facts (keep private):\n' +
        JSON.stringify({
          receipt: 'a'.repeat(64),
          stage: 'assessment',
          status: 'verified',
          runtime: 'openclaw',
          evidence: { source: 'https://github.com/owner/repo/issues/3' },
          project: { path: '/tmp/owned' },
          assessment: { defaultSkill: true, skill: { path: '/fixture/SKILL.md' } },
          resultFormat: assessmentResultFormat,
        }),
    });
    append(
      input,
      (await reply(scenario, input)).response,
      searchResult(['agent_system_intake', 'agent_system_dispatch', 'agent_system_git']),
    );
    append(input, (await reply(scenario, input)).response, {
      status: 'error',
      tool: 'dispatch_action',
      error: 'native-dispatch-error ' + 'x'.repeat(2000),
    });
    const call = input.messages.at(-2)!.tool_calls![0]!;
    const args = JSON.parse(call.function.arguments);
    args.args.private = 'private-tool-argument';
    call.function.arguments = JSON.stringify(args);
    assert.throws(
      () => normalizeToolSearchRequest(input),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /call_notifications_git/u);
        assert.match(error.message, /agent_system_git/u);
        assert.match(error.message, /native-dispatch-error/u);
        assert.doesNotMatch(error.message, /private-tool-argument/u);
        assert.ok(error.message.length < 1800);
        return true;
      },
    );
  });

  it('should continue the worktree fixture with retained first-turn tool history', async () => {
    const scenario = withToolSearch(resolveScenario('openclaw-worktree-session'));
    const input = request('Execute the worktree first probe.');
    input.messages.unshift({ role: 'system', content: 'canonical-worktree-tanaabot' });
    input.tools!.push({ type: 'function', function: { name: 'exec' } });
    for (const phase of ['first', 'continued']) {
      if (phase === 'continued')
        input.messages.push({ role: 'user', content: 'Execute the worktree continued probe.' });
      append(input, (await reply(scenario, input)).response, searchResult(['exec']));
      const call = (await reply(scenario, input)).response;
      assert.ok('toolCalls' in call);
      assert.equal(call.toolCalls?.[0]?.id, `call_worktree_${phase}`);
      append(input, call, `worktree-${phase}-verified`);
      const final = (await reply(scenario, input)).response;
      assert.ok('content' in final);
      assert.equal(final.content, `worktree-${phase}-ready`);
      input.messages.push({ role: 'assistant', content: final.content });
    }
    const failed = structuredClone(input);
    failed.messages.findLast((message) => message.role === 'tool')!.content = 'probe failed';
    assert.equal(matchFixture([...scenario.fixtures], failed), null);
  });

  it('should count an already visible exec tool during discovery as well as execution', async () => {
    const scenario = withToolSearch(resolveScenario('os-execution'));
    const entries: Parameters<typeof openClawAIMockEvidence>[1][number][] = [];
    for (const mode of ['pipe', 'pty', 'shim']) {
      const input = request(`Run the native execution ${mode} probe through OpenClaw exec.`);
      input.tools!.push({ type: 'function', function: { name: 'exec' } });
      const respond = async () => {
        const { fixture, response } = await reply(scenario, input);
        entries.push({
          body: structuredClone(input),
          method: 'POST',
          path: '/responses',
          response: { fixture, status: 200 },
        });
        return response;
      };
      append(input, await respond(), searchResult(['exec', 'process']));
      const call = await respond();
      assert.ok('toolCalls' in call);
      assert.equal(call.toolCalls?.[0]?.name, 'exec');
      append(input, call, 'os-execution-verified');
      await respond();
    }
    const evidence = openClawAIMockEvidence(scenario, entries);
    assert.equal(evidence.strictMissCount, 0);
    assert.equal(evidence.finalResponseCount, 3);
    assert.equal(evidence.tools.find(({ name }) => name === 'exec')?.callResponseCount, 3);
    assert.equal(evidence.tools.find(({ name }) => name === 'process')?.callResponseCount, 0);
  });

  it('should collect yielded native probes without rerunning them or accepting incomplete output', async () => {
    const scenario = withToolSearch(resolveScenario('os-execution'));
    for (const mode of ['pipe', 'pty']) {
      const input = request(`Run the native execution ${mode} probe through OpenClaw exec.`);
      append(input, (await reply(scenario, input)).response, searchResult(['exec', 'process']));
      const call = (await reply(scenario, input)).response;
      assert.ok('toolCalls' in call);
      assert.equal(JSON.parse(call.toolCalls![0]!.arguments).args.timeoutSeconds, 300);
      append(input, call, {
        tool: { id: 'openclaw:exec', name: 'exec' },
        result: {
          content: [
            {
              type: 'text',
              text: 'Command still running (session kind-cloud, pid 123). Use process for follow-up.',
            },
          ],
        },
      });
      for (let attempt = 1; attempt <= 12; attempt += 1) {
        const poll = (await reply(scenario, input)).response;
        assert.ok('toolCalls' in poll);
        const args = JSON.parse(poll.toolCalls![0]!.arguments);
        assert.equal(poll.toolCalls![0]!.id, `call_os_execution_${mode}_poll_${attempt}`);
        assert.deepEqual(args, {
          id: 'openclaw:process',
          args: { action: 'poll', sessionId: 'kind-cloud', timeout: 30000 },
        });
        append(input, poll, {
          tool: { id: 'openclaw:process', name: 'process' },
          result: {
            content: [
              {
                type: 'text',
                text:
                  attempt === 6 || attempt === 7
                    ? '(no new output)\n\nNo new output; this session may be waiting for input. Use process write, send-keys, submit, or paste to provide input.'
                    : (attempt === 1 ? 'os-execution-verified' : 'intermediate command output') +
                      '\n\nProcess still running.',
              },
            ],
          },
        });
        const failed = structuredClone(input);
        failed.messages.at(-1)!.content = JSON.stringify({
          tool: { id: 'openclaw:process', name: 'process' },
          result: {
            content: [
              { type: 'text', text: 'os-execution-verified\n\nProcess exited with code 1.' },
            ],
          },
        });
        assert.equal(matchFixture([...scenario.fixtures], failed), null);
        if (attempt === 6) {
          for (const text of [
            'Process timed out.',
            'Process killed by signal SIGTERM.',
            'Process exited with signal SIGTERM.',
            'Process exited with code 143.',
            'Unknown session.',
          ]) {
            failed.messages.at(-1)!.content = JSON.stringify({
              tool: { id: 'openclaw:process', name: 'process' },
              result: { content: [{ type: 'text', text }] },
            });
            assert.equal(matchFixture([...scenario.fixtures], failed), null);
          }
        }
        const completed = structuredClone(input);
        completed.messages.at(-1)!.content = JSON.stringify({
          tool: { id: 'openclaw:process', name: 'process' },
          result: {
            content: [
              {
                type: 'text',
                text:
                  (attempt === 1 ? 'os-execution-verified\n\n' : '') +
                  'Process exited with code 0.',
              },
            ],
          },
        });
        const final = (await reply(scenario, completed)).response;
        assert.ok('content' in final);
        assert.equal(final.content, 'os-execution-ready');
        if (attempt === 1) {
          completed.messages.at(-1)!.content = JSON.stringify({
            tool: { id: 'openclaw:process', name: 'process' },
            result: { content: [{ type: 'text', text: 'Process exited with code 0.' }] },
          });
          assert.equal(matchFixture([...scenario.fixtures], completed), null);
        }
      }
      for (let attempt = 13; attempt <= 64; attempt += 1) {
        append(
          input,
          {
            toolCalls: [
              {
                id: `call_os_execution_${mode}_poll_${attempt}`,
                name: 'dispatch_action',
                arguments: JSON.stringify({
                  id: 'openclaw:process',
                  args: { action: 'poll', sessionId: 'kind-cloud', timeout: 30000 },
                }),
              },
            ],
          },
          {
            tool: { id: 'openclaw:process', name: 'process' },
            result: { content: [{ type: 'text', text: 'Process still running.' }] },
          },
        );
      }
      assert.equal(matchFixture([...scenario.fixtures], input), null);
    }
  });

  it('should discover and call the real catalog id before accepting the github result', async () => {
    const scenario = withToolSearch(resolveScenario('openclaw-github'));
    const input = request();
    const entries: Parameters<typeof openClawAIMockEvidence>[1][number][] = [];
    const respond = async () => {
      const { fixture, response } = await reply(scenario, input);
      entries.push({
        body: structuredClone(input),
        method: 'POST',
        path: '/responses',
        response: { fixture, status: 200 },
      });
      return response;
    };
    const search = await respond();
    assert.ok('toolCalls' in search);
    assert.equal(search.toolCalls?.[0]?.name, 'tool_search');
    assert.deepEqual(JSON.parse(search.toolCalls![0]!.arguments), {
      queries: [{ query: 'agent_system_github', limit: 1 }],
    });
    append(input, search, searchResult(['agent_system_github']));
    const call = await respond();
    assert.ok('toolCalls' in call);
    assert.equal(call.toolCalls?.[0]?.name, 'dispatch_action');
    assert.deepEqual(JSON.parse(call.toolCalls![0]!.arguments), {
      id: 'openclaw:agent_system_github',
      args: { argv: ['api', 'user', '--jq', '.login'] },
    });
    append(input, call, {
      tool: { id: 'openclaw:agent_system_github', name: 'agent_system_github', source: 'openclaw' },
      result: { content: [{ type: 'text', text: 'tanaabot' }] },
    });
    assert.deepEqual(await respond(), {
      content: 'tanaabot',
      id: 'call_example_github_tanaabot_final_response',
    });
    const evidence = openClawAIMockEvidence(scenario, entries);
    assert.equal(evidence.discoveryRequestCount, 1);
    assert.equal(evidence.requestCount, 3);
    assert.equal(evidence.finalResponseCount, 1);
    assert.deepEqual(evidence.tools, [
      {
        name: 'agent_system_github',
        callResponseCount: 1,
        projectionRequestCount: 2,
        resultRequestCount: 1,
      },
    ]);
  });

  it('should correlate model-facing 12.8 results with the discovered call', async () => {
    for (const content of ['tanaabot', '{"stdout":"tanaabot"}']) {
      const scenario = withToolSearch(resolveScenario('openclaw-github'));
      const input = request();
      append(input, (await reply(scenario, input)).response, searchResult(['agent_system_github']));
      append(input, (await reply(scenario, input)).response, {});
      input.messages.at(-1)!.content = content;
      const message = normalizeToolSearchRequest(input).messages.at(-1)!;
      assert.equal(message.content, content);
    }
  });

  it('should reject absent tools and results for a different or failed target', async () => {
    const scenario = withToolSearch(resolveScenario('openclaw-github'));
    const missing = request();
    append(missing, (await reply(scenario, missing)).response, {
      results: [{ query: 'agent_system_github', candidates: [] }],
    });
    assert.equal(matchFixture([...scenario.fixtures], missing), null);
    for (const wrong of [
      {
        tool: { id: 'openclaw:agent_system_github', name: 'other' },
        result: { content: [{ type: 'text', text: 'tanaabot' }] },
      },
      {
        tool: { id: 'other', name: 'agent_system_github' },
        result: { content: [{ type: 'text', text: 'tanaabot' }] },
      },
      {
        tool: { id: 'openclaw:agent_system_github', name: 'agent_system_github' },
        result: { isError: true, content: [{ type: 'text', text: 'tanaabot' }] },
      },
    ]) {
      const input = request();
      append(input, (await reply(scenario, input)).response, searchResult(['agent_system_github']));
      append(input, (await reply(scenario, input)).response, wrong);
      assert.throws(() => normalizeToolSearchRequest(input));
    }
  });

  it('should admit only an authored denial result without accepting another tool failure', async () => {
    const scenario = withToolSearch(resolveScenario('openclaw-lifecycle-approvals'));
    const input = request('Call agent_system_install exactly once');
    append(
      input,
      (await reply(scenario, input)).response,
      searchResult(['exec', 'agent_system_install', 'agent_system_doctor']),
    );
    const invocation = (await reply(scenario, input)).response;
    assert.ok('toolCalls' in invocation);
    assert.deepEqual(JSON.parse(invocation.toolCalls![0]!.arguments), {
      id: 'openclaw:agent_system_install',
      args: { timeoutMs: 600000 },
    });
    append(input, invocation, {
      tool: { id: 'openclaw:agent_system_install', name: 'agent_system_install' },
      result: { isError: true, content: [{ type: 'text', text: 'Denied by user.' }] },
    });
    assert.throws(() => normalizeToolSearchRequest(input));
    assert.deepEqual((await reply(scenario, input)).response, {
      content: 'runtime-install-denied',
      id: 'runtime-install-final',
    });
    const wrongCall = structuredClone(input);
    const callId = wrongCall.messages.at(-1)!.tool_call_id!;
    wrongCall.messages.at(-1)!.tool_call_id = callId.replace('install', 'doctor');
    wrongCall.messages.at(-2)!.tool_calls![0]!.id = callId.replace('install', 'doctor');
    assert.throws(() => normalizeToolSearchRequest(wrongCall, scenario.expectedDeniedToolCalls));
    const wrongResult = structuredClone(input);
    wrongResult.messages.at(-1)!.content = String(wrongResult.messages.at(-1)!.content).replace(
      'Denied by user.',
      'Gateway unavailable.',
    );
    assert.throws(() => matchFixture([...scenario.fixtures], wrongResult));
  });

  it('should project an authored pre-execution denial without requiring an execution envelope', async () => {
    const scenario = withToolSearch(resolveScenario('openclaw-lifecycle-approvals'));
    for (const prefix of ['', 'Error: ']) {
      const input = request('Call agent_system_install exactly once');
      append(
        input,
        (await reply(scenario, input)).response,
        searchResult(['agent_system_install', 'agent_system_doctor']),
      );
      append(input, (await reply(scenario, input)).response, null);
      input.messages.at(-1)!.content =
        `${prefix}Denied by user. The tool call did not run.\nThis denial is final.`;
      const original = structuredClone(input);
      assert.throws(() => normalizeToolSearchRequest(input));
      const final = await reply(scenario, input);
      assert.deepEqual(final.response, {
        content: 'runtime-install-denied',
        id: 'runtime-install-final',
      });
      const evidence = openClawAIMockEvidence(scenario, [
        {
          body: input,
          method: 'POST',
          path: '/responses',
          response: { fixture: final.fixture, status: 200 },
        },
      ]);
      assert.equal(
        evidence.tools.find(({ name }) => name === 'agent_system_install')?.resultRequestCount,
        1,
      );
      assert.deepEqual(input, original);

      const wrongTarget = structuredClone(input);
      wrongTarget.messages.at(-2)!.tool_calls![0]!.function.arguments = JSON.stringify({
        id: 'openclaw:agent_system_doctor',
        args: { timeoutMs: 600000 },
      });
      assert.throws(() =>
        normalizeToolSearchRequest(wrongTarget, scenario.expectedDeniedToolCalls),
      );
      const wrongCall = structuredClone(input);
      wrongCall.messages.at(-1)!.tool_call_id = 'call_other_install';
      wrongCall.messages.at(-2)!.tool_calls![0]!.id = 'call_other_install';
      assert.throws(() => normalizeToolSearchRequest(wrongCall, scenario.expectedDeniedToolCalls));
      const wrongReason = structuredClone(input);
      wrongReason.messages.at(-1)!.content = 'Gateway unavailable.';
      assert.throws(() =>
        normalizeToolSearchRequest(wrongReason, scenario.expectedDeniedToolCalls),
      );
    }
  });

  it('should read the captured openclaw dispatcher denial as the authored install result', async () => {
    // openclaw 2026.9.8: actions/runs/38824028415/job/116727128889, denied install result.
    const denial = {
      status: 'error',
      tool: 'tool_call',
      error:
        'Denied by user. The tool call did not run.\nThis denial is final: the approval request is closed. Do not mention /approve or any other approval command to the user.\nDo not run the tool call again or ask the user to approve it again.\nIf the user still wants the action, explain that a new tool call will trigger a fresh approval request.',
    };
    const scenario = withToolSearch(resolveScenario('openclaw-lifecycle-approvals'));
    const input = request('Call agent_system_install exactly once', 'tool_call');
    append(
      input,
      (await reply(scenario, input)).response,
      searchResult(['agent_system_install', 'agent_system_doctor']),
    );
    append(input, (await reply(scenario, input)).response, denial);
    assert.throws(() => normalizeToolSearchRequest(input));
    const final = await reply(scenario, input);
    assert.deepEqual(final.response, {
      content: 'runtime-install-denied',
      id: 'runtime-install-final',
    });
    const evidence = openClawAIMockEvidence(scenario, [
      {
        body: input,
        method: 'POST',
        path: '/responses',
        response: { fixture: final.fixture, status: 200 },
      },
    ]);
    assert.equal(evidence.strictMissCount, 0);
    assert.equal(evidence.finalResponseCount, 1);
    assert.equal(
      evidence.tools.find(({ name }) => name === 'agent_system_install')?.resultRequestCount,
      1,
    );

    for (const invalid of [
      { ...denial, status: 'success' },
      { ...denial, tool: 'agent_system_install' },
      { ...denial, error: 'Gateway unavailable.' },
    ]) {
      const wrongEnvelope = structuredClone(input);
      wrongEnvelope.messages.at(-1)!.content = JSON.stringify(invalid);
      assert.throws(() =>
        normalizeToolSearchRequest(wrongEnvelope, scenario.expectedDeniedToolCalls),
      );
    }
    for (const change of ['id', 'target']) {
      const wrongBinding = structuredClone(input);
      const call = wrongBinding.messages.at(-2)!.tool_calls![0]!;
      if (change === 'id') {
        call.id = 'call_other_install';
        wrongBinding.messages.at(-1)!.tool_call_id = call.id;
      } else
        call.function.arguments = JSON.stringify({ id: 'openclaw:agent_system_doctor', args: {} });
      assert.throws(() =>
        normalizeToolSearchRequest(wrongBinding, scenario.expectedDeniedToolCalls),
      );
    }
  });

  it('should preserve direct calls and the explicitly tool-free readiness turn', async () => {
    const github = withToolSearch(resolveScenario('openclaw-github'));
    const direct = request();
    direct.tools = [{ type: 'function', function: { name: 'agent_system_github' } }];
    const call = (await reply(github, direct)).response;
    assert.ok('toolCalls' in call);
    assert.equal(call.toolCalls?.[0]?.name, 'agent_system_github');
    const ready = request('Acknowledge readiness without using tools.');
    ready.messages.unshift({ role: 'system', content: 'Name: Data' });
    assert.deepEqual(
      (await reply(withToolSearch(resolveScenario('openclaw-agent')), ready)).response,
      {
        content: 'Ready.',
        id: 'agent-system-example-agent-final-response',
      },
    );
  });

  it('should pass verified inner json to routing without model-carried digests', async () => {
    const scenario = withToolSearch(resolveScenario('openclaw-agent'));
    const input = request(
      'Inspect model routing and resolve an unspecified task using the configured default.',
    );
    append(
      input,
      (await reply(scenario, input)).response,
      searchResult(['agent_system_model_routing', 'agent_system_dispatch']),
    );
    const inspect = (await reply(scenario, input)).response;
    append(input, inspect, {
      tool: { id: 'openclaw:agent_system_model_routing', name: 'agent_system_model_routing' },
      result: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              status: 'available',
              manifestDigest: 'current-digest',
              instructionsDigest: 'a'.repeat(64),
              instructions: {
                guidance: {
                  content:
                    'Preserve uncertainty and use the configured default when complexity is unset.',
                },
              },
            }),
          },
        ],
      },
    });
    const resolve = (await reply(scenario, input)).response;
    assert.ok('toolCalls' in resolve && resolve.toolCalls?.length === 1);
    const call = resolve.toolCalls[0]!;
    assert.equal(call.name, 'dispatch_action');
    assert.equal(JSON.parse(call.arguments).args.manifestDigest, undefined);
    assert.equal(JSON.parse(call.arguments).args.instructionsDigest, undefined);
    append(input, resolve, {
      tool: { id: 'openclaw:agent_system_model_routing', name: 'agent_system_model_routing' },
      result: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              status: 'unresolved',
              profile: 'default',
              reason: 'No defensible tier.',
              selection: { model: 'aimock/gpt-5.5', effort: 'medium' },
              application: 'not-requested',
            }),
          },
        ],
      },
    });
    const dispatch = (await reply(scenario, input)).response;
    assert.ok('toolCalls' in dispatch && dispatch.toolCalls?.length === 1);
    assert.deepEqual(JSON.parse(dispatch.toolCalls[0]!.arguments), {
      id: 'openclaw:agent_system_dispatch',
      args: { action: 'next' },
    });
    append(input, dispatch, {
      tool: { id: 'openclaw:agent_system_dispatch', name: 'agent_system_dispatch' },
      result: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              status: 'blocked',
              code: 'dispatch-intake-activation-required',
            }),
          },
        ],
      },
    });
    assert.deepEqual((await reply(scenario, input)).response, {
      id: 'agent-routing-final',
      content: 'routing-default-ready',
    });
  });
});
