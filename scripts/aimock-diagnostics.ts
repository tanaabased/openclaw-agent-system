import { getTextContent, type ChatCompletionRequest } from '@copilotkit/aimock';

import openClawAIMockEvidence from './aimock-evidence.ts';
import type { OpenClawAIMockScenario } from './aimock-scenario.ts';
import {
  isOpenClawProjectedToolResult,
  isOpenClawTurnInput,
  matchesOpenClawAIMockToolCallId,
  openClawAIMockToolResultText,
} from './aimock-tool-result.ts';
import { normalizeToolSearchRequest } from './aimock-tool-search.ts';

type JournalEntry = Parameters<typeof openClawAIMockEvidence>[1][number];

interface OpenClawAIMockDiagnostics {
  scenario: string;
  failed: boolean;
  error?: string;
  requests?: Array<{
    method: string;
    path: string;
    status: number;
    matched: boolean;
    intakeCondition?: ReturnType<typeof intakeConditionDiagnostic>;
    toolCalls: Array<{ id: string | undefined; name: string | undefined }>;
    checks: {
      model: boolean;
      systemPrompt: boolean;
      userPrompt: boolean;
      toolSearch: boolean;
      turn: {
        userInputs: number;
        contextMessages: number;
        toolResults: number;
        hasTaskFacts: boolean;
        markerRoles: string[];
        factRuns: { messageOffset: number; runId: string }[];
        intakeReport?: 'current' | 'historical';
        precedingContextHasFacts: boolean;
        earlierUserMessagesHaveFacts: boolean;
      };
      tools: Record<string, boolean>;
      resultMarkers?: Record<string, string>;
    };
    results: Array<{
      callId: string | undefined;
      characters: number;
      projected: boolean;
      summary: ReturnType<typeof toolResultSummary>;
    }>;
  }>;
}

function toolResultSummary(text: string) {
  const label = (value: unknown) =>
    typeof value === 'string' && /^[a-z][a-z0-9-]{0,127}$/u.test(value) ? value : undefined;
  try {
    let value = JSON.parse(text);
    for (let depth = 0; depth < 4 && typeof value === 'string'; depth++) value = JSON.parse(value);
    if (Array.isArray(value)) value = JSON.parse(getTextContent(value) ?? '');
    if (value?.tool?.source === 'openclaw' && Array.isArray(value.result?.content))
      value = JSON.parse(getTextContent(value.result.content) ?? '');
    return {
      json: true,
      status: label(value?.status),
      code: label(value?.code),
      nextAction: label(value?.nextAction),
      outcome: label(value?.outcome),
      hasId: typeof value?.id === 'string',
      hasTarget: typeof value?.target === 'string',
      hasContext: Boolean(value?.context),
      hasMaterial: Boolean(value?.contextMaterials || value?.materialPage),
      phase: label(value?.diagnostic?.phase),
      reason: label(value?.diagnostic?.reason),
    };
  } catch {
    return { json: false };
  }
}

/** Extract only generated condition diagnostics, never the surrounding prompt or provider text. */
function intakeConditionDiagnostic(request: ChatCompletionRequest) {
  for (const message of (request.messages ?? [])
    .filter((item) => item.role === 'user')
    .slice(-4)
    .reverse()) {
    const text = getTextContent(message.content) ?? '';
    const failure =
      /The (dispatch|intake) condition failed \(([a-z][a-z0-9-]{0,100})\) after (\d{1,12}) ms\./u.exec(
        text,
      );
    if (failure) return { phase: failure[1], reason: failure[2], elapsedMs: Number(failure[3]) };
    const match = /Intake check: (\{[^\n]{1,4096}?\})\. /u.exec(text);
    if (!match) continue;
    try {
      const value = JSON.parse(match[1]!);
      const label = (input: unknown) =>
        typeof input === 'string' && /^[a-z][a-z0-9-]{0,100}$/u.test(input) ? input : undefined;
      return {
        phase: label(value.phase),
        reason: label(value.reason),
        elapsedMs:
          Number.isSafeInteger(value.elapsedMs) && value.elapsedMs >= 0
            ? value.elapsedMs
            : undefined,
      };
    } catch {
      // A malformed diagnostic must not expose the rest of the prompt.
    }
  }
  return undefined;
}

function requestChecks(scenario: OpenClawAIMockScenario, entry: JournalEntry) {
  const request = entry.body as ChatCompletionRequest;
  const text = (role: string) =>
    (request.messages ?? [])
      .filter((message) => message.role === role)
      .map((message) => getTextContent(message.content) ?? '')
      .join('\n');
  const normalized = (() => {
    try {
      return normalizeToolSearchRequest(
        request,
        scenario.expectedDeniedToolCalls,
        scenario.expectedInvalidToolCalls,
      );
    } catch {
      return undefined;
    }
  })();
  const resultMarkers = Object.fromEntries(
    scenario.toolCalls.flatMap(({ id, resultMarker }) => {
      if (!resultMarker) return [];
      if (!normalized) return [[id, 'normalization-failed']];
      const result = openClawAIMockToolResultText(normalized.messages ?? [], id);
      if (result === undefined) return [[id, 'no-result-for-call']];
      return [[id, result.includes(resultMarker) ? 'marker-present' : 'marker-missing']];
    }),
  );
  const messages = request.messages ?? [];
  const boundary = Math.max(0, messages.findLastIndex(isOpenClawTurnInput));
  const current = messages.slice(boundary);
  let preceding = boundary;
  while (preceding > 0) {
    const message = messages[preceding - 1]!;
    if (message.role !== 'user' || isOpenClawTurnInput(message)) break;
    preceding--;
  }
  const containsMarker = ({ content }: ChatCompletionRequest['messages'][number]) =>
    (getTextContent(content) ?? '').includes(
      'Agent System model-only current-turn facts (keep private):',
    );
  const hasFacts = (message: ChatCompletionRequest['messages'][number]) =>
    message.role === 'user' && containsMarker(message);
  return {
    model: scenario.model.match.test(request.model ?? ''),
    turn: {
      // Keep only structural evidence for a misplaced turn boundary. A prior
      // instruction can otherwise look identical to a missing operator input.
      boundaryMessages: messages.slice(Math.max(0, boundary - 2), boundary + 1).map((message) => {
        const content = (getTextContent(message.content) ?? '').trimStart();
        const firstLine = content.split('\n', 1)[0] ?? '';
        return {
          role: message.role,
          characters: content.length,
          firstLineLength: firstLine.length,
          firstWordLengths: firstLine
            .split(/\s+/u)
            .slice(0, 10)
            .map((word) => word.length),
        };
      }),
      operatorSignals: messages
        .flatMap((message, index) => {
          if (message.role !== 'user') return [];
          const content = getTextContent(message.content) ?? '';
          return Object.entries({
            inspect: 'Inspect saved discovery for ',
            resume: 'Publish retained reply:',
            preview: 'Preview reviewer delivery without publishing.',
            refresh: 'Refresh native assessment for managed issue ',
            consider: 'Consider current plan for managed issue ',
            answer: 'Answer for managed issue ',
            retire: 'Retire this managed task now ',
            launch: 'Implement the cleanup note and update this existing PR.',
          })
            .filter(([, signal]) => content.includes(signal))
            .map(([operation]) => ({ operation, messageOffset: index - boundary }));
        })
        .slice(-12),
      hasTaskFacts: current.some(hasFacts),
      markerRoles: [...new Set(messages.filter(containsMarker).map(({ role }) => role))],
      factRuns: messages.flatMap((message, index) => {
        const content = getTextContent(message.content) ?? '';
        const runs = [];
        for (const match of content.matchAll(
          /Agent System model-only current-turn facts \(keep private\):\n([^\n]+)/gu,
        )) {
          try {
            const runId: unknown = JSON.parse(match[1]!).currentTurn?.runId;
            if (
              typeof runId === 'string' &&
              /^[a-f0-9]{64}:(?:assessment|feedback:[a-f0-9]{64})$/u.test(runId)
            )
              runs.push({ messageOffset: index - boundary, runId });
          } catch {
            // A clipped marker is not evidence of a particular run.
          }
        }
        return runs;
      }),
      precedingContextHasFacts: messages.slice(preceding, boundary).some(hasFacts),
      earlierUserMessagesHaveFacts: messages.slice(0, preceding).some(hasFacts),
      ...(scenario.id === 'openclaw-issue-intake' &&
      openClawAIMockToolResultText(messages, 'call_notifications_report') !== undefined
        ? {
            intakeReport:
              openClawAIMockToolResultText(current, 'call_notifications_report') === undefined
                ? ('historical' as const)
                : ('current' as const),
          }
        : {}),
      userInputs: messages.filter(isOpenClawTurnInput).length,
      contextMessages: current.filter(
        (message) => message.role === 'user' && !isOpenClawTurnInput(message),
      ).length,
      toolResults: current.filter((message) => message.role === 'tool').length,
    },
    systemPrompt: scenario.systemPromptSignals.every((signal) => text('system').includes(signal)),
    userPrompt: (scenario.userPromptSignals ?? []).every((signal) => text('user').includes(signal)),
    toolSearch: normalized !== undefined,
    ...(Object.keys(resultMarkers).length ? { resultMarkers } : {}),
    tools: Object.fromEntries(
      scenario.toolCalls.map(({ name }) => [
        name,
        normalized?.tools?.some((tool) => tool.function.name === name) === true,
      ]),
    ),
  };
}

/** Report bounded, scenario-owned tool results without prompts or transport credentials. */
export default function openClawAIMockDiagnostics(
  scenario: OpenClawAIMockScenario,
  entries: readonly JournalEntry[],
): OpenClawAIMockDiagnostics {
  const error = (() => {
    try {
      openClawAIMockEvidence(scenario, entries);
      return undefined;
    } catch (cause) {
      return cause instanceof Error ? cause.name : 'UnknownError';
    }
  })();
  const failed =
    error !== undefined ||
    entries.some(
      (entry) =>
        entry.body !== null && (entry.response.fixture === null || entry.response.status >= 400),
    );
  if (!failed && !entries.some((entry) => entry.body !== null))
    return { scenario: scenario.id, failed: false };
  const firstFailure = entries.findIndex(
    (entry) =>
      entry.body !== null && (entry.response.fixture === null || entry.response.status >= 400),
  );
  const recent = entries
    .flatMap((entry, index) =>
      entry.body !== null &&
      (index >= entries.length - 4 ||
        entry.response.fixture === null ||
        entry.response.status >= 400)
        ? [index]
        : [],
    )
    .slice(firstFailure === -1 ? -6 : -5);
  const relevant = (
    firstFailure === -1
      ? recent
      : [firstFailure, ...recent.filter((index) => index !== firstFailure)]
  ).map((index) => entries[index]!);
  return {
    scenario: scenario.id,
    failed,
    ...(error === undefined ? {} : { error }),
    requests: relevant.map((entry) => ({
      method: entry.method,
      path: entry.path,
      status: entry.response.status,
      matched: entry.response.fixture !== null,
      ...(intakeConditionDiagnostic(entry.body as ChatCompletionRequest)
        ? { intakeCondition: intakeConditionDiagnostic(entry.body as ChatCompletionRequest) }
        : {}),
      toolCalls: (entry.body?.messages ?? [])
        .flatMap((message) => message.tool_calls ?? [])
        .slice(-3)
        .map((call) => ({ id: call.id?.slice(0, 128), name: call.function?.name?.slice(0, 128) })),
      checks: requestChecks(scenario, entry),
      results: ((entry.body as ChatCompletionRequest | null)?.messages ?? [])
        .filter(
          (message) =>
            message.role === 'tool' &&
            scenario.toolCalls.some((call) =>
              matchesOpenClawAIMockToolCallId(message.tool_call_id ?? '', call.id),
            ),
        )
        .slice(-3)
        .map((message) => {
          const content = getTextContent(message.content) ?? '';
          return {
            blocks: (Array.isArray(message.content) ? message.content : [message.content])
              .slice(0, 8)
              .map((part) => {
                const text =
                  typeof part === 'string'
                    ? part
                    : part && 'text' in part && typeof part.text === 'string'
                      ? part.text
                      : undefined;
                return {
                  characters: text?.length,
                  json: text === undefined ? false : toolResultSummary(text).json,
                };
              }),
            callId: message.tool_call_id,
            summary: toolResultSummary(content),
            characters: content.length,
            projected: isOpenClawProjectedToolResult(content),
          };
        }),
    })),
  };
}
