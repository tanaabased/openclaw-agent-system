import type { DispatchRequest } from '../../../credentials/session-dispatch.ts';
import { nativeObject } from '../../../utils/native-object.ts';
import { completeOpenClawMessage, openClawHistoryPages } from '../../openclaw-history.ts';
import type { DispatchCaller } from '../../openclaw-session-create.ts';
import { nestedCall, nestedToolResult, resultValue } from '../context/openclaw-native-material.ts';
import { taskResponse } from './task-response.ts';

export default function openClawResponse(
  request: DispatchRequest,
  caller: DispatchCaller,
  blocks: readonly unknown[] = [],
  debug = false,
) {
  async function* history() {
    const pages: Record<string, unknown>[][] = [];
    let failure = false;
    let foundRun = false;
    try {
      for await (const page of openClawHistoryPages(request, caller)) {
        pages.unshift(page);
        if (
          page.some(
            (message) =>
              nativeObject(message.__openclaw) &&
              message.__openclaw.runId === caller.runId &&
              message.role === 'user',
          )
        )
          break;
      }
    } catch {
      failure = true;
    }
    const dispatch = ['agent_system_dispatch'];
    const nestedParents = new Set<string>();
    const outputs: { parent?: unknown; value: unknown }[] = [];
    for (const partial of pages.flat()) {
      const child = nestedCall(partial, dispatch);
      if (child && child.runId === caller.runId) {
        if (
          nativeObject(partial.__openclaw) &&
          partial.__openclaw.runId !== undefined &&
          partial.__openclaw.runId !== caller.runId
        )
          continue;
        foundRun = true;
        try {
          const result = await nestedToolResult(request, caller, partial, dispatch, child);
          if (!result) continue;
          const value = resultValue(result);
          if (!nativeObject(value)) continue;
          if (typeof child.parentToolCallId === 'string') nestedParents.add(child.parentToolCallId);
          outputs.push({ value });
        } catch {
          failure = true;
        }
        continue;
      }
      if (!nativeObject(partial.__openclaw) || partial.__openclaw.runId !== caller.runId) continue;
      foundRun = true;
      if (
        partial.role !== 'toolResult' ||
        !['agent_system_dispatch', 'tool_call', 'dispatch_action'].includes(
          String(partial.toolName),
        )
      )
        continue;
      try {
        const message = await completeOpenClawMessage(request, caller, partial);
        const value = resultValue(message);
        if (message.toolName === 'agent_system_dispatch') outputs.push({ value });
        else if (
          nativeObject(value) &&
          nativeObject(value.tool) &&
          value.tool.source === 'openclaw' &&
          value.tool.name === 'agent_system_dispatch' &&
          nativeObject(value.result)
        )
          outputs.push({ parent: message.toolCallId, value: resultValue(value.result) });
      } catch {
        failure = true;
      }
    }
    // Older hosts expose a wrapper; current hosts can also publish its child activity.
    for (const { parent, value } of outputs)
      if (typeof parent !== 'string' || !nestedParents.has(parent)) yield value;
    if (failure || !foundRun) throw new Error('response-history-incomplete');
  }
  return taskResponse('openclaw', blocks, history, { debug });
}
