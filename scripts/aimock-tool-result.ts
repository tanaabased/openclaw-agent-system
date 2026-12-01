import { getTextContent, type ChatCompletionRequest } from '@copilotkit/aimock';

function unstampedText(message: ChatCompletionRequest['messages'][number]): string {
  return (getTextContent(message.content)?.trimStart() ?? '').replace(
    /^\[(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{4}-\d{2}-\d{2} \d{2}:\d{2} [^\]\n]+\] /u,
    '',
  );
}

export function isOpenClawTurnInput(message: ChatCompletionRequest['messages'][number]): boolean {
  if (message.role !== 'user') return false;
  const text = unstampedText(message);
  return ![
    'System prompt update. The sections below replace their earlier versions; everything else in the system prompt is unchanged.\n\n',
    '<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>',
    'OpenClaw runtime context:',
    'OpenClaw runtime context (internal):',
    'OpenClaw runtime context for the active user request in this turn.',
    'OpenClaw runtime context for the immediately preceding user message.',
  ].some((prefix) => text.startsWith(prefix));
}

/** Include a prepended carrier only when the host explicitly labels its owner as the active request. */
export function currentFixtureTurn(request: ChatCompletionRequest) {
  const boundary = request.messages.findLastIndex(isOpenClawTurnInput);
  const input = request.messages[boundary];
  // The provider can carry both the projected feedback input and its transcript text.
  // Bind them by the exact comment URL, never by the age of a facts marker.
  const source =
    input &&
    unstampedText(input).match(
      /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:issues|pull)\/\d+#issuecomment-\d+\b/u,
    )?.[0];
  if (source) {
    for (let index = boundary - 1; index >= 0; index--) {
      const item = request.messages[index]!;
      if (item.role === 'assistant' || item.role === 'tool') break;
      const content = unstampedText(item);
      if (
        item.role === 'user' &&
        content.includes('Agent System model-only current-turn facts (keep private):')
      ) {
        const line = content
          .split('Agent System model-only current-turn facts (keep private):\n')
          .at(-1)
          ?.split('\n')[0];
        try {
          if (line && JSON.parse(line).feedback?.replyTarget === source)
            return request.messages.slice(index);
        } catch {
          // Incomplete facts cannot establish the source of this turn.
        }
        break;
      }
    }
  }
  const preceding = request.messages[boundary - 1];
  const activeCarrier =
    preceding?.role === 'user' &&
    !isOpenClawTurnInput(preceding) &&
    unstampedText(preceding)
      .split('\n')
      .some((line) =>
        line.startsWith('OpenClaw runtime context for the active user request in this turn.'),
      );
  return request.messages.slice(Math.max(0, boundary - (activeCarrier ? 1 : 0)));
}

interface AIMockToolResultMessage {
  content?: unknown;
  role: string;
  tool_call_id?: string;
}

/** Recognize the pinned host's prompt projections, not arbitrary malformed results. */
export function isOpenClawProjectedToolResult(text: string): boolean {
  return (
    /^⚠️ \[\.\.\. middle content omitted — showing head and tail \.\.\.\]$/mu.test(text) ||
    /(?:^|\n)\[\.\.\. \d+ (?:more characters truncated; rerun with narrower args if needed|chars truncated; narrow args)\]\s*$/u.test(
      text,
    ) ||
    /(?:^|\n)\[\.\.\. \d+ more characters truncated; ask the target session for the missing section or a file containing the full reply; do not repeat the original task\]\s*$/u.test(
      text,
    ) ||
    /(?:^|\n)\[\.\.\. \d+ chars truncated; (?:full|partial) output at [^\n\]]+\]\s*$/u.test(text) ||
    /^\[(?:read |partial: )[^\n\]]+\]$/u.test(text.trim()) ||
    /^\[tool result elided: (?:full|partial) output preserved at [^\n]+; read it if the output is needed\]$/u.test(
      text.trim(),
    ) ||
    text.trim() ===
      '[tool result elided: aggregate tool-result budget exceeded; rerun the command if the output is needed]'
  );
}

/** Match an authored call id or OpenClaw's normalized Responses item framing. */
export function matchesOpenClawAIMockToolCallId(
  observedCallId: string,
  authoredCallId: string,
): boolean {
  if (observedCallId === authoredCallId) return true;
  if (!observedCallId.startsWith(authoredCallId)) return false;
  return /^_fc[-_][A-Za-z0-9_-]+$/u.test(observedCallId.slice(authoredCallId.length));
}

/** Match only the result for one scenario-owned model tool call. */
export function hasOpenClawAIMockToolResult(
  messages: readonly AIMockToolResultMessage[],
  callId: string,
): boolean {
  return messages.some(
    (message) =>
      message.role === 'tool' &&
      typeof message.tool_call_id === 'string' &&
      matchesOpenClawAIMockToolCallId(message.tool_call_id, callId),
  );
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) =>
      typeof part === 'object' && part !== null && 'text' in part
        ? (part as { text?: unknown }).text
        : undefined,
    )
    .filter((part): part is string => typeof part === 'string')
    .join('');
}

/** Read one scenario-owned tool result without accepting another call's output. */
export function openClawAIMockToolResultText(
  messages: readonly AIMockToolResultMessage[],
  callId: string,
): string | undefined {
  const message = messages.find(
    (candidate) =>
      candidate.role === 'tool' &&
      typeof candidate.tool_call_id === 'string' &&
      matchesOpenClawAIMockToolCallId(candidate.tool_call_id, callId),
  );
  return message === undefined ? undefined : contentText(message.content);
}

/** Explain a fixture miss without logging prompts, tool arguments, or tool output. */
export function traceOpenClawAIMockToolResults(
  scenario: string,
  messages: readonly (AIMockToolResultMessage & {
    tool_calls?: readonly { id: string; function?: { name?: string } }[];
  })[],
  calls: readonly { id: string; name: string }[],
): false {
  const correlate = (id: string | undefined) =>
    id === undefined
      ? undefined
      : calls.find((call) => matchesOpenClawAIMockToolCallId(id, call.id))?.id;
  const frames = messages.flatMap<object>((message) => {
    if (message.role === 'tool') {
      const content = contentText(message.content);
      return [
        {
          kind: 'result',
          idPresent: Boolean(message.tool_call_id),
          call: correlate(message.tool_call_id) ?? 'unmatched',
          approvalDenied: /denied by user/iu.test(content),
          approvalUnavailable: /approval[-_ ]unavailable/iu.test(content),
        },
      ];
    }
    return (message.tool_calls ?? []).map((call) => ({
      kind: 'call',
      idPresent: Boolean(call.id),
      namePresent: Boolean(call.function?.name),
      call: correlate(call.id) ?? 'unmatched',
    }));
  });
  process.stderr.write(
    `${scenario}: unmatched tool exchange ${JSON.stringify(frames.slice(-20))}\n`,
  );
  return false;
}

export default hasOpenClawAIMockToolResult;
