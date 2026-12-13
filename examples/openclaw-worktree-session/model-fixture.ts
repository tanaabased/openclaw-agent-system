import { getTextContent, type ChatCompletionRequest, type Fixture } from '@copilotkit/aimock';

import type { OpenClawAIMockScenario } from '../../scripts/aimock-scenario.ts';
import { openClawAIMockToolResultText } from '../../scripts/aimock-tool-result.ts';

function currentTurn(request: ChatCompletionRequest) {
  const index = request.messages.findLastIndex(
    ({ role, content }) =>
      role === 'user' &&
      !['<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>', 'OpenClaw runtime context:'].some((prefix) =>
        getTextContent(content)?.trimStart().startsWith(prefix),
      ),
  );
  return request.messages.slice(Math.max(0, index));
}

function currentPrompt(request: ChatCompletionRequest, phase: string): boolean {
  return (
    request.messages
      .filter(({ role }) => role === 'user')
      .map(({ content }) => getTextContent(content) ?? '')
      .findLast(
        (text) =>
          !['<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>', 'OpenClaw runtime context:'].some((prefix) =>
            text.trimStart().startsWith(prefix),
          ),
      )
      ?.includes(`Execute the worktree ${phase} probe.`) ?? false
  );
}

const probes = ['first', 'continued'].map((phase) => ({
  phase,
  id: `call_worktree_${phase}`,
  name: 'exec',
  resultMarker: `worktree-${phase}-verified`,
}));
const fixtures: Fixture[] = probes.flatMap(({ phase, id, resultMarker }) => {
  return [
    {
      match: {
        systemMessage: ['canonical-worktree-tanaabot'],
        toolName: 'exec',
        predicate: (request) =>
          currentPrompt(request, phase) &&
          !currentTurn(request).some(({ role }) => role === 'tool'),
      },
      response: {
        toolCalls: [
          {
            id,
            name: 'exec',
            arguments: JSON.stringify({
              command: `worktree-probe ${phase}`,
              timeoutSeconds: 90,
              yieldMs: 120000,
            }),
          },
        ],
      },
    },
    {
      match: {
        hasToolResult: true,
        systemMessage: ['canonical-worktree-tanaabot'],
        predicate: (request) =>
          currentPrompt(request, phase) &&
          openClawAIMockToolResultText(request.messages, id)?.includes(resultMarker) === true,
      },
      response: { content: `worktree-${phase}-ready` },
    },
  ];
});

const declaredRepo = {
  id: 'call_declared_checkout_repo',
  name: 'agent_system_github',
  resultMarker: 'tanaabased/big-test-bucket',
};
const declaredBranch = {
  id: 'call_declared_checkout_branch',
  name: 'agent_system_git',
};
const declaredComplete = 'declared-checkout-ready';
const declaredPrompt = (request: ChatCompletionRequest) =>
  currentPrompt(request, 'declared checkout');
const successful = (request: ChatCompletionRequest, id: string) =>
  /"exitCode"\s*:\s*0\b/u.test(openClawAIMockToolResultText(request.messages, id) ?? '');
fixtures.push(
  {
    match: {
      hasToolResult: false,
      toolName: declaredRepo.name,
      predicate: declaredPrompt,
    },
    response: {
      toolCalls: [
        {
          id: declaredRepo.id,
          name: declaredRepo.name,
          arguments: JSON.stringify({
            argv: ['repo', 'view', 'tanaabased/big-test-bucket', '--json', 'nameWithOwner'],
          }),
        },
      ],
    },
  },
  {
    match: {
      hasToolResult: true,
      toolName: declaredBranch.name,
      predicate: (request) =>
        declaredPrompt(request) &&
        successful(request, declaredRepo.id) &&
        openClawAIMockToolResultText(request.messages, declaredRepo.id)?.includes(
          declaredRepo.resultMarker,
        ) === true &&
        !openClawAIMockToolResultText(request.messages, declaredBranch.id),
    },
    response: {
      toolCalls: [
        {
          id: declaredBranch.id,
          name: declaredBranch.name,
          arguments: JSON.stringify({ argv: ['branch', 'declared-checkout-session'] }),
        },
      ],
    },
  },
  {
    match: {
      hasToolResult: true,
      predicate: (request) => declaredPrompt(request) && successful(request, declaredBranch.id),
    },
    response: { content: declaredComplete },
  },
);

export const worktreeExampleScenario: OpenClawAIMockScenario = {
  id: 'openclaw-worktree-session',
  model: { match: /^(?:aimock\/)?gpt-5\.5$/u, reference: 'aimock/gpt-5.5' },
  fixtures,
  finalResponses: [...probes.map(({ phase }) => `worktree-${phase}-ready`), declaredComplete],
  systemPromptSignals: ['canonical-worktree-tanaabot'],
  toolCalls: [...probes, declaredRepo, declaredBranch],
};
