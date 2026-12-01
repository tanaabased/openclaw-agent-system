import assert from 'node:assert/strict';

import hasOpenClawAIMockToolResult, {
  currentFixtureTurn,
  isOpenClawTurnInput,
  matchesOpenClawAIMockToolCallId,
  openClawAIMockToolResultText,
} from '../scripts/aimock-tool-result.ts';

const toolCallId = 'call_example';

describe('scripts/aimock-tool-result', () => {
  it('should not start a new turn for timestamped runtime context', () => {
    for (const heading of [
      'OpenClaw runtime context (internal):',
      'OpenClaw runtime context for the active user request in this turn.',
      'OpenClaw runtime context for the immediately preceding user message.',
    ]) {
      assert.equal(isOpenClawTurnInput({ role: 'user', content: heading }), false);
    }
    const stamp = '[Tue 2026-12-01 03:40 UTC] ';
    assert.equal(
      isOpenClawTurnInput({ role: 'user', content: stamp + 'OpenClaw runtime context:\nfacts' }),
      false,
    );
    assert.equal(
      isOpenClawTurnInput({ role: 'user', content: stamp + 'Continue with the task.' }),
      true,
    );
  });

  it('should retain the active request across a user-role system prompt update', () => {
    const user = (content: string) => ({ role: 'user' as const, content });
    const header =
      'System prompt update. The sections below replace their earlier versions; everything else in the system prompt is unchanged.';
    const active = [
      user('Refresh native assessment.'),
      user('OpenClaw runtime context:\nCurrent runtime facts.'),
      user(header + '\n\n## Updated section\nGuidance'),
      { role: 'tool' as const, tool_call_id: 'call_refresh', content: '{}' },
    ];
    assert.deepEqual(
      currentFixtureTurn({ model: 'fixture', messages: [user('Earlier request.'), ...active] }),
      active,
    );
    assert.ok(isOpenClawTurnInput(user('Please explain this ' + header)));
  });

  it('keeps adjacent active-request context without replaying the prior request', () => {
    const user = (content: string) => ({ role: 'user' as const, content });
    const request = user('Implement the approved change.');
    for (const [owner, active] of [
      ['the active user request in this turn', true],
      ['the immediately preceding user message', false],
    ] as const) {
      for (const stamp of ['', '[Tue 2026-12-01 03:40 UTC] ']) {
        const carrier = user(stamp + 'OpenClaw runtime context for ' + owner + '.');
        const items = [user('Earlier request'), carrier, request];
        assert.deepEqual(
          currentFixtureTurn({ model: 'fixture', messages: items }),
          active ? [carrier, request] : [request],
        );
      }
    }
  });

  it('should retain projected feedback only for the selected comment', () => {
    const target = 'https://github.com/example/repo/issues/1#issuecomment-12';
    const user = (content: string) => ({ role: 'user' as const, content });
    const facts = user(
      'Agent System model-only current-turn facts (keep private):\n' +
        JSON.stringify({ feedback: { replyTarget: target } }),
    );
    for (const source of [target, target + '3']) {
      const input = user(source);
      const messages = [facts, { role: 'system' as const, content: 'metadata' }, input];
      assert.deepEqual(
        currentFixtureTurn({ model: 'fixture', messages }),
        source === target ? messages : [input],
      );
    }
  });

  it('should recognize only the requested scenario tool result', () => {
    assert.equal(
      hasOpenClawAIMockToolResult(
        [{ role: 'assistant' }, { role: 'tool', tool_call_id: toolCallId }],
        toolCallId,
      ),
      true,
    );
    assert.equal(
      hasOpenClawAIMockToolResult(
        [
          {
            role: 'tool',
            tool_call_id: `${toolCallId}_fc-observed_123`,
          },
        ],
        toolCallId,
      ),
      true,
    );
    assert.equal(
      hasOpenClawAIMockToolResult([{ role: 'tool', tool_call_id: 'call_other' }], toolCallId),
      false,
    );
  });

  it('should reject unrelated suffixes that merely share the authored prefix', () => {
    assert.equal(
      matchesOpenClawAIMockToolCallId(`${toolCallId}_fc-observed_123`, toolCallId),
      true,
    );
    assert.equal(
      matchesOpenClawAIMockToolCallId(`${toolCallId}_message-observed`, toolCallId),
      false,
    );
  });

  it('should return text only for the requested tool result', () => {
    assert.equal(
      openClawAIMockToolResultText(
        [
          { content: 'other', role: 'tool', tool_call_id: 'call_other' },
          {
            content: [{ text: '{"login":"emoriwan"}' }],
            role: 'tool',
            tool_call_id: `${toolCallId}_fc-observed_123`,
          },
        ],
        toolCallId,
      ),
      '{"login":"emoriwan"}',
    );
  });
});
