import assert from 'node:assert/strict';

import diagnostics from '../scripts/aimock-diagnostics.ts';
import resolveScenario from '../scripts/example-model-scenarios.ts';

type Entry = Parameters<typeof diagnostics>[1][number];

describe('scripts/aimock-diagnostics', () => {
  it('should distinguish a missing worktree result from a missing verification marker', () => {
    for (const [id, content, expected] of [
      ['call_worktree_continued', 'worktree-first-verified', 'no-result-for-call'],
      ['call_worktree_first', 'worktree-continued-verified', 'marker-missing'],
      ['call_worktree_first_fc-123', 'worktree-first-verified', 'marker-present'],
    ] as const) {
      const result = diagnostics(resolveScenario('openclaw-worktree-session'), [
        {
          method: 'POST',
          path: '/responses',
          response: { fixture: null, status: 503 },
          body: { messages: [{ role: 'tool', tool_call_id: id, content }] },
        },
      ]);
      assert.equal(result.requests?.[0]?.checks.resultMarkers?.call_worktree_first, expected);
    }
  });

  it('should retain leading dispatch decisions without including provider prose in their summary', () => {
    const value = {
      status: 'waiting',
      code: 'feedback-discovery-no-progress',
      diagnostic: { phase: 'assignment-search', reason: 'discovery-budget-exhausted' },
      context: 'private-context'.repeat(1000),
    };
    for (const content of [
      JSON.stringify(value),
      JSON.stringify({
        tool: { source: 'openclaw' },
        result: { content: [{ type: 'text', text: JSON.stringify(value) }] },
      }),
    ]) {
      const result = diagnostics(resolveScenario('openclaw-pr-discovery'), [
        {
          method: 'POST',
          path: '/responses',
          response: { fixture: null, status: 503 },
          body: {
            model: 'gpt-5.5',
            messages: [
              {
                role: 'tool',
                tool_call_id: 'call_notifications_next-0',
                content,
              },
            ],
          },
        },
      ]);
      const summary = result.requests![0]!.results[0]!.summary;
      assert.equal(summary.status, 'waiting');
      assert.equal(summary.code, 'feedback-discovery-no-progress');
      assert.equal(summary.phase, 'assignment-search');
      assert.equal(summary.reason, 'discovery-budget-exhausted');
      assert.equal(summary.hasContext, true);
      assert.doesNotMatch(JSON.stringify(summary), /private-context/u);
    }
  });

  it('should retain only condition diagnostics from an unexpected scheduled payload', () => {
    for (const [content, expected] of [
      [
        'Intake check: {"phase":"assignment-search","reason":"discovery-budget-exhausted","elapsedMs":20000,"extra":"private-data"}. private-instructions',
        { phase: 'assignment-search', reason: 'discovery-budget-exhausted', elapsedMs: 20000 },
      ],
      [
        'The dispatch condition failed (dispatch-condition-invalid) after 17 ms. private-instructions',
        { phase: 'dispatch', reason: 'dispatch-condition-invalid', elapsedMs: 17 },
      ],
      [
        'Intake check: {"phase":"private data","reason":"private data","elapsedMs":-1}. private-instructions',
        {},
      ],
      ['Intake check: {invalid}. private-instructions', undefined],
    ] as const) {
      const result = diagnostics(resolveScenario('openclaw-issue-pickup'), [
        {
          method: 'POST',
          path: '/responses',
          response: { fixture: null, status: 503 },
          body: { model: 'gpt-5.5', messages: [{ role: 'user', content }] },
        },
      ]);
      const condition = result.requests?.[0]?.intakeCondition;
      assert.deepEqual(condition && JSON.parse(JSON.stringify(condition)), expected);
      assert.doesNotMatch(
        JSON.stringify(result),
        /private-data|private data|private-instructions/u,
      );
    }
  });

  it('should distinguish adjacent context from stale task facts without exposing either', () => {
    const runId = 'a'.repeat(64) + ':assessment';
    const marker =
      'Agent System model-only current-turn facts (keep private):\n' +
      JSON.stringify({ currentTurn: { runId }, detail: 'private-receipt' });
    for (const adjacent of [true, false]) {
      const result = diagnostics(resolveScenario('openclaw-pr-journey'), [
        {
          method: 'POST',
          path: '/responses',
          response: { fixture: null, status: 503 },
          body: {
            messages: [
              { role: 'system', content: marker },
              { role: 'user', content: marker },
              { role: 'assistant', content: 'finished' },
              { role: 'user', content: 'OpenClaw runtime context:\n' + (adjacent ? marker : '') },
              { role: 'user', content: 'New request' },
            ],
          },
        },
      ]);
      const turn = result.requests![0]!.checks.turn;
      assert.equal(turn.hasTaskFacts, false);
      assert.deepEqual(turn.markerRoles, ['system', 'user']);
      assert.deepEqual(turn.factRuns, [
        { messageOffset: -4, runId },
        { messageOffset: -3, runId },
        ...(adjacent ? [{ messageOffset: -1, runId }] : []),
      ]);
      assert.equal(turn.precedingContextHasFacts, adjacent);
      assert.equal(turn.earlierUserMessagesHaveFacts, true);
      assert.doesNotMatch(JSON.stringify(result), /private-receipt/u);
    }
  });

  it('should stay concise when the mock has no failures', () => {
    assert.deepEqual(diagnostics(resolveScenario('os-execution'), []), {
      scenario: 'os-execution',
      failed: false,
    });
  });

  it('should report owned result shape without disclosing prompts or tool output', () => {
    const scenario = resolveScenario('os-execution');
    const entry: Entry = {
      method: 'POST',
      path: '/responses',
      response: { fixture: null, status: 503 },
      body: {
        model: 'gpt-5.5',
        messages: [
          { role: 'system', content: 'private-system-prompt' },
          { role: 'user', content: 'private-user-prompt' },
          { role: 'tool', tool_call_id: 'unrelated', content: 'unrelated-private-result' },
          {
            role: 'tool',
            tool_call_id: 'call_os_execution_pipe_fc-123',
            content: 'x'.repeat(5000) + 'Command timed out.',
          },
        ],
      },
    };
    const original = structuredClone(entry);
    const result = diagnostics(
      scenario,
      Array.from({ length: 20 }, () => entry),
    );
    assert.equal(result.failed, true);
    assert.equal(result.requests?.length, 6);
    assert.equal(result.requests?.[0]?.results.length, 1);
    assert.deepEqual(result.requests?.[0]?.results[0], {
      callId: 'call_os_execution_pipe_fc-123',
      blocks: [{ characters: 5018, json: false }],
      characters: 5018,
      projected: false,
      summary: { json: false },
    });
    assert.doesNotMatch(JSON.stringify(result), /Command timed out/u);
    assert.equal(result.requests?.[0]?.checks.model, true);
    assert.equal(result.requests?.[0]?.checks.systemPrompt, true);
    assert.equal(result.requests?.[0]?.checks.toolSearch, true);
    assert.equal(result.requests?.[0]?.checks.tools.exec, false);
    assert.doesNotMatch(JSON.stringify(result), /private|prompt|unrelated/u);
    assert.deepEqual(entry, original);
  });

  it('should expose repeated successful tool exchanges when a native turn stalls', () => {
    const entry: Entry = {
      method: 'POST',
      path: '/responses',
      response: { fixture: {}, status: 200 },
      body: {
        model: 'gpt-5.5',
        messages: [
          { role: 'user', content: 'private-prompt' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'call_material_0_6000',
                function: { name: 'agent_system_dispatch', arguments: 'private-arguments' },
              },
            ],
          },
          { role: 'tool', tool_call_id: 'call_material_0_6000', content: 'private-page' },
        ],
      },
    };
    const result = diagnostics(
      resolveScenario('os-execution'),
      Array.from({ length: 20 }, () => entry),
    );
    assert.equal(result.failed, false);
    assert.equal(result.requests?.length, 4);
    assert.deepEqual(result.requests?.at(-1)?.toolCalls, [
      { id: 'call_material_0_6000', name: 'agent_system_dispatch' },
    ]);
    assert.doesNotMatch(JSON.stringify(result), /private-/u);
  });

  it('should report evidence projection errors with the offending owned result', () => {
    const scenario = resolveScenario('openclaw-lifecycle-approvals');
    const result = diagnostics(scenario, [
      {
        method: 'POST',
        path: '/responses',
        response: { fixture: {}, status: 200 },
        body: {
          tools: ['tool_search', 'tool_call'].map((name) => ({ function: { name } })),
          messages: [
            { role: 'tool', tool_call_id: 'call_aimock_discover_1', content: 'invalid catalog' },
            { role: 'tool', tool_call_id: 'call_runtime_install', content: 'owned denial result' },
          ],
        },
      },
    ]);
    assert.equal(result.failed, true);
    assert.ok(result.error);
    assert.equal(result.requests?.[0]?.checks.toolSearch, false);
    assert.equal(result.requests?.[0]?.results[0]?.callId, 'call_runtime_install');
    assert.doesNotMatch(JSON.stringify(result), /owned denial result|invalid catalog/u);
  });

  it('should retain the first failed request after retries and later failures fill the journal', () => {
    const scenario = resolveScenario('openclaw-pr-journey');
    const entries: Entry[] = Array.from({ length: 12 }, (_, index) => ({
      method: 'POST',
      path: '/responses',
      response: { fixture: index === 0 ? {} : null, status: index === 0 ? 200 : 500 },
      body: {
        model: 'gpt-5.5',
        messages: [
          {
            role: 'tool',
            tool_call_id: 'call_notifications_context_fc-native',
            content: index === 1 ? 'original tool failure' : `later result ${index}`,
          },
        ],
      },
    }));
    const result = diagnostics(scenario, entries);
    assert.equal(result.requests?.length, 6);
    assert.equal(result.requests?.[0]?.results[0]?.characters, 'original tool failure'.length);
    assert.equal(result.requests?.at(-1)?.results[0]?.characters, 'later result 11'.length);
    assert.equal(diagnostics(scenario, entries.slice(0, 2)).requests?.length, 2);
  });

  it('should distinguish model and prompt mismatches from unavailable tools without disclosing inputs', () => {
    const scenario = resolveScenario('openclaw-pr-journey');
    const result = diagnostics(scenario, [
      {
        method: 'POST',
        path: '/responses',
        response: { fixture: null, status: 503 },
        body: {
          model: 'private-model',
          messages: [
            { role: 'system', content: scenario.systemPromptSignals[0]! + ' private-system' },
            { role: 'user', content: 'private-user' },
          ],
          tools: [{ function: { name: 'agent_system_dispatch' } }],
        },
      },
    ]);
    const checks = result.requests?.[0]?.checks;
    assert.equal(checks?.model, false);
    assert.equal(checks?.systemPrompt, true);
    assert.equal(checks?.tools.agent_system_dispatch, true);
    assert.equal(checks?.tools.agent_system_github, false);
    assert.doesNotMatch(JSON.stringify(result), /private-|Name:/u);
  });
});
