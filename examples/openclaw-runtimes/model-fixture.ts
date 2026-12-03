import { getTextContent, type ChatCompletionRequest, type Fixture } from '@copilotkit/aimock';

import type { OpenClawAIMockScenario } from '../../scripts/aimock-scenario.ts';
import {
  openClawAIMockToolResultText,
  traceOpenClawAIMockToolResults,
} from '../../scripts/aimock-tool-result.ts';

const model = /^(?:aimock\/)?gpt-5\.(?:5|4-nano)$/u;
const execCall = 'call_runtime_exec';
const sandboxExecCall = 'call_runtime_sandbox_exec';
// polling may return early on output; native exec owns the three-minute deadline.
const execPollCalls = Array.from({ length: 16 }, (_, index) => `call_runtime_poll_${index + 1}`);
const codexExecCall = 'call_runtime_codex_exec';
const codexPollCalls = [1, 2, 3].map((attempt) => `call_runtime_codex_poll_${attempt}`);

function codexExecResult(request: ChatCompletionRequest) {
  const ids = [codexExecCall, ...codexPollCalls];
  for (let index = ids.length - 1; index >= 0; index -= 1) {
    const text = openClawAIMockToolResultText(request.messages, ids[index]!);
    if (text !== undefined) return { index, text };
  }
  return undefined;
}

function codexExecSession(request: ChatCompletionRequest): number | undefined {
  const initial = openClawAIMockToolResultText(request.messages, codexExecCall);
  const match = initial?.match(/^Process running with session ID ([0-9]+)\r?$/mu);
  const sessionId = match ? Number(match[1]) : undefined;
  return sessionId !== undefined && Number.isSafeInteger(sessionId) ? sessionId : undefined;
}

function openClawExecResult(request: ChatCompletionRequest) {
  const ids = [execCall, ...execPollCalls];
  for (let index = ids.length - 1; index >= 0; index--) {
    const text = openClawAIMockToolResultText(request.messages, ids[index]!);
    if (text !== undefined) return { index, text };
  }
  return undefined;
}

function openClawExecSession(request: ChatCompletionRequest) {
  return openClawAIMockToolResultText(request.messages, execCall)?.match(
    /Command still running \(session ([A-Za-z0-9_:-]+), pid [0-9]+\)/u,
  )?.[1];
}

function userIncludes(request: ChatCompletionRequest, signal: string): boolean {
  return request.messages.some(
    ({ role, content }) => role === 'user' && getTextContent(content)?.includes(signal),
  );
}

const fixtures: Fixture[] = [
  {
    match: {
      model,
      hasToolResult: false,
      toolName: 'exec_command',
      predicate: (request) => userIncludes(request, 'agent-system-runtime-probe codex'),
    },
    response: {
      toolCalls: [
        {
          id: codexExecCall,
          name: 'exec_command',
          arguments: JSON.stringify({
            cmd: 'agent-system-runtime-probe codex',
            yield_time_ms: 30000,
            max_output_tokens: 1000,
          }),
        },
      ],
    },
  },
  ...codexPollCalls.map((callId, index): Fixture => ({
    match: {
      model: /^gpt-5\.4-nano$/u,
      hasToolResult: true,
      toolName: 'write_stdin',
      predicate: (request) => {
        const latest = codexExecResult(request);
        const sessionId = codexExecSession(request);
        return (
          latest?.index === index &&
          sessionId !== undefined &&
          latest.text.split(/\r?\n/u).includes(`Process running with session ID ${sessionId}`)
        );
      },
    },
    response: (request) => ({
      toolCalls: [
        {
          id: callId,
          name: 'write_stdin',
          arguments: JSON.stringify({
            session_id: codexExecSession(request),
            chars: '',
            yield_time_ms: 300000,
            max_output_tokens: 1000,
          }),
        },
      ],
    }),
  })),
  {
    match: {
      model,
      hasToolResult: true,
      predicate: (request) => {
        const latest = codexExecResult(request);
        return (
          latest !== undefined &&
          /^Process exited with code 0\.?\r?$/mu.test(latest.text) &&
          /^runtime-boundary-verified\r?$/mu.test(latest.text)
        );
      },
    },
    response: { content: 'runtime-codex-exec-ready', id: 'runtime-codex-exec-final' },
  },
  {
    match: {
      model,
      hasToolResult: false,
      toolName: 'exec',
      predicate: (request) => userIncludes(request, 'agent-system-runtime-probe openclaw'),
    },
    response: {
      toolCalls: [
        {
          id: execCall,
          name: 'exec',
          arguments: JSON.stringify({
            command: 'agent-system-runtime-probe openclaw',
            host: 'gateway',
            timeoutSeconds: 180,
            yieldMs: 1000,
          }),
        },
      ],
    },
  },
  ...execPollCalls.map((id, index): Fixture => ({
    match: {
      model,
      hasToolResult: true,
      toolName: 'process',
      predicate: (request) => {
        const latest = openClawExecResult(request);
        const session = openClawExecSession(request);
        return (
          session !== undefined &&
          latest?.index === index &&
          (index === 0
            ? latest.text.includes(`Command still running (session ${session},`)
            : latest.text.includes('Process still running.') ||
              latest.text.includes('No new output; this session may be waiting for input.'))
        );
      },
    },
    response: (request) => ({
      toolCalls: [
        {
          id,
          name: 'process',
          arguments: JSON.stringify({
            action: 'poll',
            sessionId: openClawExecSession(request),
            timeout: 30000,
          }),
        },
      ],
    }),
  })),
  {
    match: {
      model,
      hasToolResult: true,
      predicate: (request) => {
        const latest = openClawExecResult(request);
        const verified = [execCall, ...execPollCalls].some((id) =>
          /^runtime-boundary-verified\r?$/mu.test(
            openClawAIMockToolResultText(request.messages, id) ?? '',
          ),
        );
        return (
          verified &&
          latest !== undefined &&
          (latest.index === 0
            ? openClawExecSession(request) === undefined &&
              !/Command timed out|Process exited with code [1-9]/u.test(latest.text)
            : openClawExecSession(request) !== undefined &&
              /Process exited with code 0\./u.test(latest.text))
        );
      },
    },
    response: { content: 'runtime-exec-ready', id: 'runtime-exec-final' },
  },
  {
    match: {
      model,
      hasToolResult: false,
      toolName: 'exec',
      predicate: (request) => userIncludes(request, 'Check Docker sandbox startup'),
    },
    response: {
      toolCalls: [
        {
          id: sandboxExecCall,
          name: 'exec',
          arguments: JSON.stringify({
            command:
              'test -f /.dockerenv || { echo runtime-docker-not-in-container >&2; exit 1; }; ' +
              'test -s /tmp/openclaw-agent-git/git || { echo runtime-docker-wrapper-missing >&2; exit 1; }; ' +
              'echo runtime-docker-exec-verified',
            host: 'sandbox',
            timeoutSeconds: 30,
            yieldMs: 30000,
          }),
        },
      ],
    },
  },
  {
    match: {
      model,
      hasToolResult: true,
      predicate: (request) => {
        const output = openClawAIMockToolResultText(request.messages, sandboxExecCall);
        if (output === undefined) return false;
        if (/^runtime-docker-exec-verified\r?$/mu.test(output)) return true;
        const marker = output.match(/^runtime-docker-(not-in-container|wrapper-missing)\r?$/mu);
        const reason =
          marker?.[1] ??
          (/timed out/iu.test(output)
            ? 'timeout'
            : /permission denied/iu.test(output)
              ? 'permission-denied'
              : 'no-success-marker');
        process.stderr.write(
          `Runtime Docker probe failed: ${reason} (${output.length} characters)\n`,
        );
        return false;
      },
    },
    response: { content: 'runtime-docker-exec-ready', id: 'runtime-docker-exec-final' },
  },
  {
    match: {
      model: /^gpt-5\.4-nano$/u,
      hasToolResult: true,
      predicate: (request) => {
        const output = codexExecResult(request)?.text ?? '';
        const pathComparison = output.match(
          /^Runtime Git identity mismatch: configured=(shim|other|missing|config-unreadable|path-unparseable|path-not-matched) effective=(shim|other|missing)\r?$/mu,
        );
        if (pathComparison) process.stderr.write(pathComparison[0].trimEnd() + '\n');
        const mismatch = output.match(
          /^Runtime Git identity mismatch: route=(contextual-shim|gateway-shim|host-or-other) cwd=(fixture-workspace|other-working-directory) identity=(codex-fixture|openclaw-fixture|other)\r?$/mu,
        );
        if (mismatch)
          process.stderr.write(
            `Runtime Git identity mismatch: route=${mismatch[1]} cwd=${mismatch[2]} identity=${mismatch[3]}\n`,
          );
        const failure = output.match(
          /^Runtime probe failed at (resolve-fixture-root|check-runtime-environment|read-managed-git-identity|verify-managed-git-identity|verify-cross-agent-denial|verify-operator-command-denial|verify-no-approval-side-effects|write-verification-receipt) \(exit ([0-9]{1,3})\)\r?$/mu,
        );
        if (failure)
          process.stderr.write(`Runtime probe failed at ${failure[1]} (exit ${failure[2]})\n`);
        return traceOpenClawAIMockToolResults('openclaw-runtimes', request.messages, [
          { id: codexExecCall, name: 'exec_command' },
          ...codexPollCalls.map((id) => ({ id, name: 'write_stdin' })),
        ]);
      },
    },
    response: {},
  },
];

export const runtimeBoundaryScenario: OpenClawAIMockScenario = {
  id: 'openclaw-runtimes',
  model: { match: model, reference: 'aimock/gpt-5.5' },
  fixtures,
  finalResponses: ['runtime-codex-exec-ready', 'runtime-exec-ready', 'runtime-docker-exec-ready'],
  systemPromptSignals: [],
  toolCalls: [
    { id: execCall, name: 'exec' },
    { id: sandboxExecCall, name: 'exec' },
    ...execPollCalls.map((id) => ({ id, name: 'process' })),
    { id: codexExecCall, name: 'exec_command' },
    ...codexPollCalls.map((id) => ({ id, name: 'write_stdin' })),
  ],
};
