import resolveGitProtocol from '../tools/git/protocol.ts';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/plugin-entry';

import type { AgentManifest } from '../manifest/types.ts';
import type AgentManifestService from '../manifest/service.ts';
import { agentCommandSecurityGuidance } from '../agent/command-security.ts';
import type AgentSystemToolRegistry from '../api/registry.ts';
import worktreeGuidance from '../agent/tasks/context/worktree-guidance.ts';

type HookApi = Pick<OpenClawPluginApi, 'on'> & {
  logger?: Pick<OpenClawPluginApi['logger'], 'info' | 'warn'> &
    Partial<Pick<OpenClawPluginApi['logger'], 'debug'>>;
};
type HookManifestService = Pick<AgentManifestService, 'loadForRuntimeContext'>;
/** Register passive agent-aware manifest loading. */
export default function registerAgentSystemHooks(
  api: HookApi,
  manifestService: HookManifestService,
  toolRegistry: Pick<AgentSystemToolRegistry, 'guidance'>,
  turnContext?: (
    manifest: AgentManifest,
    workspace: string,
    binding: {
      agentId?: string;
      sessionKey?: string;
      sessionId?: string;
      runId?: string;
      inputId?: string;
    },
  ) => Promise<{ appendSystemContext: string; appendContext: string } | undefined>,
): void {
  api.on('session_start', async (_event, context) => {
    await manifestService.loadForRuntimeContext(context, 'session_start');
  });
  api.on('llm_input', (event) => {
    if (!/^[a-f0-9]{64}:feedback:[a-f0-9]{64}$/u.test(event.runId)) return;
    const marker = 'Agent System model-only current-turn facts (keep private):';
    const currentRun = `"runId":"${event.runId}"`;
    api.logger?.debug?.(
      `code=dispatch-discovery ${JSON.stringify({
        phase: 'feedback-model-input',
        runId: event.runId,
        promptHasFacts: event.prompt.includes(marker),
        promptHasRun: event.prompt.includes(currentRun),
      })}`,
    );
  });
  api.on('before_prompt_build', async (event, context) => {
    const trace = (outcome: string) =>
      api.logger?.debug?.(
        `code=dispatch-discovery ${JSON.stringify({ phase: 'task-context', runId: context.runId, outcome })}`,
      );
    trace('enter');
    const result = await manifestService.loadForRuntimeContext(context, 'before_prompt_build');
    let outcome = result.status === 'loaded' ? 'lookup-unavailable' : 'manifest-not-loaded';
    const guidance = [];
    let facts: string | undefined;
    if (result.status === 'loaded') {
      guidance.push(agentCommandSecurityGuidance, ...toolRegistry.guidance(result.manifest));
      facts =
        'Agent System Git context for GitHub repositories (keep private):\n' +
        JSON.stringify({ git: { protocol: resolveGitProtocol(result.manifest) } });
      const canonical = await worktreeGuidance(result, context);
      if (canonical) guidance.push(canonical);
      if (turnContext && context.runId) {
        try {
          const retained = await turnContext(result.manifest, result.scope.workspaceDir, {
            agentId: context.agentId,
            sessionKey: context.sessionKey,
            sessionId: context.sessionId,
            runId: context.runId,
            inputId: event.currentUserMessageId,
          });
          outcome = 'no-retained-binding';
          if (retained) {
            context.hookInvocation?.assertActive();
            guidance.push(retained.appendSystemContext);
            facts += '\n\n' + retained.appendContext;
            outcome = retained.appendContext ? 'task-context-appended' : 'empty-task-context';
          }
        } catch {
          outcome = 'lookup-or-invocation-failed';
          guidance.push(
            'Agent System context lookup is unavailable; this does not establish managed task ownership. If this conversation is expected to own managed issue work, call agent_system_context with {} once to check applicability and recover context. An unmanaged-turn result is normal for home chats and general automation/intake; continue ordinary native work without issue recovery. Do not infer authority from visible cards.',
          );
        }
      }
    }
    trace(outcome);
    return guidance.length > 0
      ? { appendSystemContext: guidance.join('\n\n'), ...(facts ? { appendContext: facts } : {}) }
      : undefined;
  });
}
