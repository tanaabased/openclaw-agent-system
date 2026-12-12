import openClawDispatchTrigger from './openclaw-dispatch-trigger.ts';
import automationModels, { coordinatorProfile } from './automation-models.ts';
import codexDispatchHandoff from '../tasks/dispatch/codex-dispatch-handoff.ts';
import type { AgentManifest } from '../../manifest/types.ts';
import type { ResolvedAutomation } from '../../manifest/automation-schema.ts';
import { githubWorkflowIntervalMinutes } from '../../channels/github/workflow-policy.ts';

export const reviewAutomationId = 'github-review-request';

/** project the review coordinator to the selected runtime. */
export default function reviewJobs(
  manifest: AgentManifest,
  runtime?: { entrypoint: string; pluginData: string },
  adapter: 'codex' | 'openclaw' = 'codex',
): ResolvedAutomation[] {
  const policy = manifest.github?.notifications;
  const settings = policy?.reviewRequest;
  if (!settings || !policy?.runtimes.includes(adapter)) return [];
  return automationModels(
    [
      {
        id: reviewAutomationId,
        origin: 'builtin',
        displayName: '🔎 REVIEW REQUESTS',
        enabled: !settings.paused,
        runtimes: [adapter],
        schedule: {
          kind: 'every',
          missedRun: 'native',
          seconds: githubWorkflowIntervalMinutes(policy, 'reviewRequest') * 60,
        },
        thread: { name: 'REVIEW REQUESTS' },
        model: settings.model ?? coordinatorProfile(manifest.models),
        ...(settings.effort === undefined ? {} : { effort: settings.effort }),
        overrides: {},
        ...(adapter === 'openclaw'
          ? {
              internalOpenClaw: {
                toolsAllow: ['*'],
                trigger: {
                  script: openClawDispatchTrigger({ action: 'review', operation: 'check' }),
                },
              },
            }
          : {}),
        payload: {
          kind: 'prompt',
          prompt:
            adapter === 'openclaw'
              ? 'If the condition supplied a scan blocker, show it once if the scan is still blocked; use the fresh outcome if it recovered. Use agent_system_dispatch action review. Call scan, then next. For routing-required assess the returned PR evidence using the shared rubric and call prepare with target, assessment and title. Creation and source delivery are native operations handled by the tool. Never create chats or send messages yourself. Continue next for unrelated eligible work after a delivered input. Show each returned intake presentation once, including scan obstacles and verified chat creation or resumption. On Run Now, show the terminal result even when empty or waiting. A normal unchanged scheduled check stays quiet at the condition gate. Preserve a partial scan, obstacle or start when next returns unchanged and omit the subsequent empty card. If prepare reports pending, leave its receipt alone and call untargeted next for unrelated work. Stop on a terminal waiting result, uncertainty, denial or capacity.'
              : [
                  'Observe authorized individual GitHub review requests through dispatch review scan. Retain pending requests while CI runs without comments, reviewer turns, pushes or reruns. Settled failed CI is eligible for review. Provider failures are failures, not no-change results. Native scheduler pause and approval denials remain binding.',
                  'Use native list_projects and list_threads before dispatch review next. For routing-required, read its PR and bounded diff and assess with the returned shared rubric. Call dispatch review prepare with its target, a concise title and assessment. No copied IDs, authority, inventory or workspace arguments. Explicit model overrides belong only to operator launches.',
                  'On prepared, evidence-prepared or retirement-prepared, execute the exact returned nativeHandoff once. Reconcile the same target afterward when supplied, including uncertain creation or evidence delivery. Never reconstruct or repeat native requests. On uncertain or denied stop that action; do not nudge or recreate the chat. Continue next only when the runtime permits it. Existing chats own substantive review and publication; do not relay their reasoning or repair code.',
                  'Use the shared command block with runtimeRoute:"dispatch" and runtimeInput:{action:"review",operation:"scan"|"next"|"prepare"|"reconcile",...authoredChoices}. Use the returned intake cards in the final heartbeat. Keep scan obstacles and verified starts or resumes from this run; omit an empty card after other outcomes. If nothing else happened, copy quietResponse as the whole heartbeat. Its message gives Run Now the outcome while scheduled polling stays quiet. For verified work or actionable obstacles use NOTIFY. A failed scan cannot report an empty result.',
                  ...(runtime ? [codexDispatchHandoff(runtime)] : []),
                ].join('\n\n'),
        },
      },
    ],
    manifest.models,
    adapter,
  );
}
