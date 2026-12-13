import assert from 'node:assert/strict';

import {
  getTextContent,
  matchFixture,
  type ChatCompletionRequest,
  type Fixture,
  type FixtureResponse,
} from '@copilotkit/aimock';

import type { OpenClawAIMockScenario, OpenClawAIMockToolCall } from './aimock-scenario.ts';
import {
  isOpenClawProjectedToolResult,
  isOpenClawTurnInput,
  matchesOpenClawAIMockToolCallId,
} from './aimock-tool-result.ts';
import contextMaterialExchange from './aimock-context-material.ts';

const discoveryPrefix = 'call_aimock_discover_';
const preExecutionDenial = /^(?:Error: )?Denied by user\. The tool call did not run\.(?:\n|$)/u;

function parse(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(text);
  assert.ok(value && typeof value === 'object' && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function searchTool(request: ChatCompletionRequest) {
  return request.tools?.find((tool) =>
    ['tool_search', 'openclaw_tool_search'].includes(tool.function.name),
  )?.function.name;
}

function dispatcher(request: ChatCompletionRequest) {
  return ['dispatch_action', 'tool_call'].find((name) =>
    request.tools?.some((tool) => tool.function.name === name),
  );
}

function controls(request: ChatCompletionRequest): boolean {
  return !!searchTool(request) && !!dispatcher(request);
}

function currentMessages(request: ChatCompletionRequest) {
  return request.messages.slice(Math.max(0, request.messages.findLastIndex(isOpenClawTurnInput)));
}

function discoveryResult(request: ChatCompletionRequest) {
  return currentMessages(request).find(
    (message) => message.role === 'tool' && message.tool_call_id?.startsWith(discoveryPrefix),
  );
}

function catalog(
  request: ChatCompletionRequest,
  message = discoveryResult(request),
): Map<string, string> {
  if (!message) return new Map();
  const payload = parse(getTextContent(message.content) ?? '');
  assert.ok(Array.isArray(payload.results), 'tool search must return grouped results');
  const entries = new Map<string, string>();
  for (const group of payload.results) {
    assert.ok(typeof group.query === 'string' && Array.isArray(group.candidates));
    for (const candidate of group.candidates) {
      if (candidate.name !== group.query) continue;
      assert.equal(candidate.source, 'openclaw');
      assert.equal(typeof candidate.id, 'string');
      assert.equal(typeof candidate.input, 'string');
      assert.ok(!entries.has(candidate.name), 'tool search returned an ambiguous name');
      entries.set(candidate.name, candidate.id);
    }
  }
  return entries;
}

/** Present real discovered tools and verified inner results to scenario assertions. */
export function normalizeToolSearchRequest(
  request: ChatCompletionRequest,
  expectedDeniedToolCalls: readonly OpenClawAIMockToolCall[] = [],
  expectedInvalidToolCalls: readonly OpenClawAIMockToolCall[] = [],
): ChatCompletionRequest {
  if (!controls(request)) return request;
  const dispatch = dispatcher(request)!;
  const messages = currentMessages(request);
  const historyLength = request.messages.length - messages.length;
  const available = catalog(request);
  const discoveredIds = new Map(
    messages
      .filter(
        (message) => message.role === 'tool' && message.tool_call_id?.startsWith(discoveryPrefix),
      )
      .flatMap((message) =>
        [...catalog(request, message)].map(([name, id]) => [id, name] as const),
      ),
  );
  const calls = new Map(
    messages.flatMap((message) =>
      (message.tool_calls ?? []).map((call) => [call.id, call] as const),
    ),
  );
  // A clipped earlier result cannot serve as execution evidence. Do not ignore
  // the latest result or malformed envelopes without a host clipping marker.
  const lastResult = messages.findLastIndex(({ role }) => role === 'tool');
  const clippedHistory = new Set(
    messages
      .slice(0, Math.max(0, lastResult))
      .flatMap(({ role, tool_call_id, content }) =>
        role === 'tool' &&
        tool_call_id &&
        calls.get(tool_call_id)?.function.name === dispatch &&
        isOpenClawProjectedToolResult(getTextContent(content) ?? '')
          ? [tool_call_id]
          : [],
      ),
  );
  function unwrap(callId: string, argumentText: string, content: string) {
    const args = parse(argumentText);
    const name = discoveredIds.get(String(args.id));
    assert.ok(name, 'wrapped call must target a discovered tool');
    const expectedDenial = expectedDeniedToolCalls.some(
      (call) => call.name === name && matchesOpenClawAIMockToolCallId(callId, call.id),
    );
    // approval may stop the call before the dispatcher can produce its execution envelope.
    if (expectedDenial && preExecutionDenial.test(content)) {
      return { name, arguments: JSON.stringify(args.args ?? {}), content };
    }
    let envelope: Record<string, unknown>;
    try {
      // OpenClaw appends this separate text block after the third identical call.
      // Responses joins the blocks with a newline. Validate the envelope as usual.
      const repeatPrefix =
        '\n[System note: You called ' +
        dispatch +
        ' with the same arguments 3 times in a row. Repeating it is unlikely to help. Change your approach: use different arguments or another tool, ask the user, or answer with what you have. ';
      const note = [
        'After 20 identical calls OpenClaw ends the turn.]',
        'OpenClaw blocks the 20th identical call.]',
      ]
        .map((ending) => repeatPrefix + ending)
        .find((note) => content.endsWith(note));
      const inner = note ? content.slice(0, -note.length) : content;
      // Plain text (for example, a file read) is also model-facing content on 12.8.
      if (!inner.trimStart().startsWith('{') && !isOpenClawProjectedToolResult(inner)) {
        assert.ok(!expectedDenial && !preExecutionDenial.test(inner), 'unexpected tool outcome');
        return { name, arguments: JSON.stringify(args.args ?? {}), content: inner };
      }
      envelope = parse(inner);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      const format = isOpenClawProjectedToolResult(content) ? 'projected' : 'not-recognized';
      const start = content.trimStart();
      const shape = start.startsWith('{')
        ? 'object-like'
        : start.startsWith('[')
          ? 'array-like'
          : 'text';
      const parseOffset = /\bposition (\d+)\b/u.exec(error.message)?.[1] ?? 'unknown';
      // V8 distinguishes an intact JSON value followed by more text from broken JSON.
      const trailingData = error.message.includes('after JSON');
      const position = messages[lastResult]?.tool_call_id === callId ? 'latest' : 'earlier';
      throw new SyntaxError(
        `Malformed wrapped result: tool=${name} call=${callId.slice(0, 128)} position=${position} format=${format} characters=${content.length} shape=${shape} parseOffset=${parseOffset} trailingData=${trailingData}`,
        { cause: error },
      );
    }
    if (
      expectedDenial &&
      envelope.status === 'error' &&
      envelope.tool === dispatch &&
      typeof envelope.error === 'string' &&
      preExecutionDenial.test(envelope.error)
    ) {
      return { name, arguments: JSON.stringify(args.args ?? {}), content: envelope.error };
    }
    // the host rejects invalid arguments before producing an executed-tool envelope.
    if (
      expectedInvalidToolCalls.some(
        (call) => call.name === name && matchesOpenClawAIMockToolCallId(callId, call.id),
      ) &&
      envelope.status === 'error' &&
      envelope.tool === dispatch &&
      typeof envelope.error === 'string' &&
      envelope.error.startsWith(`Invalid arguments for tool "${args.id}": `)
    ) {
      return { name, arguments: JSON.stringify(args.args ?? {}), content: envelope.error };
    }
    // In 12.8 the dispatcher sends the inner content to the model; the full
    // execution envelope remains in details. The tool message is correlated
    // with the actual dispatcher call and its discovered catalog id above.
    if (!('tool' in envelope) && envelope.status !== 'error' && !('isError' in envelope)) {
      return {
        name,
        arguments: JSON.stringify(args.args ?? {}),
        content: JSON.stringify(envelope),
      };
    }
    const tool = envelope.tool as Record<string, unknown> | undefined;
    assert.ok(
      tool && tool.id === args.id && tool.name === name,
      `wrapped result must identify the requested tool: ${JSON.stringify({
        callId: callId.slice(0, 256),
        expected: { id: String(args.id).slice(0, 256), name: name.slice(0, 256) },
        actual: {
          id: typeof tool?.id === 'string' ? tool.id.slice(0, 256) : undefined,
          name: typeof tool?.name === 'string' ? tool.name.slice(0, 256) : undefined,
          status: typeof envelope.status === 'string' ? envelope.status.slice(0, 64) : undefined,
          error: typeof envelope.error === 'string' ? envelope.error.slice(0, 1024) : undefined,
        },
      })}`,
    );
    const result = envelope.result as { content?: unknown; isError?: boolean } | undefined;
    assert.ok(
      result && Array.isArray(result.content),
      'wrapped result must contain the executed tool result',
    );
    const text = getTextContent(result.content) ?? '';
    assert.ok(
      result.isError !== true || (expectedDenial && text.startsWith('Denied by user.')),
      'the wrapped tool call failed',
    );
    return { name, arguments: JSON.stringify(args.args ?? {}), content: text };
  }
  return {
    ...request,
    tools: [
      ...(request.tools ?? []),
      ...[...available.keys()]
        .filter((name) => !request.tools?.some((tool) => tool.function.name === name))
        .map((name) => ({ type: 'function' as const, function: { name } })),
    ],
    messages: request.messages.flatMap((message, index) => {
      // openclaw may truncate old tool envelopes; retain them as context, not execution proof.
      if (index < historyLength) return [message];
      if (
        message.role === 'tool' &&
        (message.tool_call_id?.startsWith(discoveryPrefix) ||
          clippedHistory.has(message.tool_call_id ?? ''))
      )
        return [];
      if (message.role === 'assistant') {
        const toolCalls = message.tool_calls?.filter(
          (call) => !call.id.startsWith(discoveryPrefix) && !clippedHistory.has(call.id),
        );
        if (message.tool_calls?.length && !toolCalls?.length) return [];
        return [
          {
            ...message,
            tool_calls: toolCalls?.map((call) => {
              if (call.function.name !== dispatch) return call;
              const result = messages.find(
                (candidate) => candidate.role === 'tool' && candidate.tool_call_id === call.id,
              );
              if (!result) return call;
              const projected = unwrap(
                call.id,
                call.function.arguments,
                getTextContent(result.content) ?? '',
              );
              return {
                ...call,
                function: { name: projected.name, arguments: projected.arguments },
              };
            }),
          },
        ];
      }
      const call = calls.get(message.tool_call_id ?? '');
      if (message.role !== 'tool' || call?.function.name !== dispatch) return [message];
      const projected = unwrap(
        call.id,
        call.function.arguments,
        getTextContent(message.content) ?? '',
      );
      return [{ ...message, content: projected.content }];
    }),
  };
}

function wrapResponse(request: ChatCompletionRequest, response: FixtureResponse): FixtureResponse {
  if (!controls(request) || !('toolCalls' in response) || !response.toolCalls) return response;
  const available = catalog(request);
  return {
    ...response,
    toolCalls: response.toolCalls.map((call) => {
      if (request.tools?.some((tool) => tool.function.name === call.name)) return call;
      const id = available.get(call.name);
      assert.ok(id, `tool search did not expose ${call.name}`);
      return {
        ...call,
        name: dispatcher(request)!,
        arguments: JSON.stringify({ id, args: JSON.parse(call.arguments) }),
      };
    }),
  };
}

/** Run the same scenario through OpenClaw's advertised direct or Tool Search surface. */
export default function withToolSearch(scenario: OpenClawAIMockScenario): OpenClawAIMockScenario {
  const names = [...new Set(scenario.toolCalls.map((call) => call.name))];
  if (!names.length) return scenario;
  const needsDiscovery = (request: ChatCompletionRequest) =>
    controls(request) && !scenario.skipToolSearch?.(request);
  const discovery: Fixture = {
    match: {
      model: scenario.model.match,
      predicate: (request) => needsDiscovery(request) && !discoveryResult(request),
    },
    response: (request) => ({
      toolCalls: [
        {
          id: `${discoveryPrefix}${request.messages.filter(isOpenClawTurnInput).length}`,
          name: searchTool(request)!,
          arguments: JSON.stringify({ queries: names.map((query) => ({ query, limit: 1 })) }),
        },
      ],
    }),
  };
  const adapted = new Map<Fixture, Fixture>();
  const exchange = (request: ChatCompletionRequest) =>
    contextMaterialExchange(
      normalizeToolSearchRequest(
        request,
        scenario.expectedDeniedToolCalls,
        scenario.expectedInvalidToolCalls,
      ),
      scenario.manuallyPagedTools,
    );
  const materials: Fixture = {
    match: {
      model: scenario.model.match,
      predicate: (request) =>
        (!needsDiscovery(request) || !!discoveryResult(request)) && !!exchange(request).pending,
    },
    response: (request) => {
      const pending = exchange(request).pending;
      assert.ok(pending);
      return wrapResponse(request, pending);
    },
  };
  for (const fixture of scenario.fixtures) {
    const response = fixture.response;
    adapted.set(fixture, {
      ...fixture,
      match: {
        predicate: (request) => {
          if (needsDiscovery(request) && !discoveryResult(request)) return false;
          const material = exchange(request);
          return !material.pending && matchFixture([fixture], material.request) !== null;
        },
      },
      response:
        typeof response !== 'function' && !('toolCalls' in response)
          ? response
          : async (request) =>
              wrapResponse(
                request,
                typeof response === 'function'
                  ? await response(exchange(request).request)
                  : response,
              ),
    });
  }
  return {
    ...scenario,
    toolSearchDiscoveryFixture: discovery,
    fixtures: [discovery, materials, ...adapted.values()],
    dynamicFinalResponseFixtures: scenario.dynamicFinalResponseFixtures?.map((fixture) =>
      adapted.get(fixture)!,
    ),
  };
}
