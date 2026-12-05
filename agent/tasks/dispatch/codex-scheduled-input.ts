import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import { nativeObject } from '../../../utils/native-object.ts';
import codexToolOutputText from '../../codex-tool-output-text.ts';
import type { CodexThreadRequest } from '../../codex-thread-client.ts';

/** Newer app-servers omit scheduler input from the item projection. Read only the
 * current turn's native opening records from the host-selected rollout for effects. */
export default async function codexScheduledInput(
  request: CodexThreadRequest,
  threadId: string,
  turnId: string,
): Promise<string | undefined> {
  const { thread } = await request('thread/read', { threadId, includeTurns: false });
  if (
    !nativeObject(thread) ||
    thread.id !== threadId ||
    typeof thread.path !== 'string' ||
    !isAbsolute(thread.path) ||
    !basename(thread.path).endsWith('-' + threadId + '.jsonl')
  )
    return undefined;
  const file = await open(thread.path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const chunk = Buffer.alloc(64 * 1024);
    let end = (await file.stat()).size;
    let suffix = Buffer.alloc(0);
    let input: string | undefined;
    let atEnd = true;
    while (end > 0) {
      const start = Math.max(0, end - chunk.length);
      const { bytesRead } = await file.read(chunk, 0, end - start, start);
      if (bytesRead !== end - start) return undefined;
      const data = Buffer.concat([chunk.subarray(0, bytesRead), suffix]);
      let right = data.length;
      while (right > 0) {
        const newline = data.lastIndexOf(10, right - 1);
        if (newline < 0 && start > 0) break;
        const line = data.subarray(newline + 1, right);
        right = Math.max(newline, 0);
        // The host may still be appending its final JSONL record.
        if (atEnd) {
          atEnd = false;
          continue;
        }
        // Only decode host event headers and scheduler inputs, never message text.
        const header = line.subarray(0, 240).toString();
        if (
          !/"type":"event_msg","payload":\{"type":"task_started"/u.test(header) &&
          !/"type":"response_item","payload":\{"type":"function_call_output"/u.test(header)
        )
          continue;
        const record = JSON.parse(line.toString());
        const item = record.payload;
        if (record.type === 'event_msg' && item.type === 'task_started') {
          const origin = item.turn_attribution;
          return item.turn_id === turnId &&
            origin?.turn_id === turnId &&
            ['automation_heartbeat_scheduled', 'automation_heartbeat_run_now'].includes(
              origin.turn_trigger,
            )
            ? input
            : undefined;
        }
        if (
          record.type === 'response_item' &&
          item.type === 'function_call_output' &&
          item.namespace === 'agent' &&
          item.name === 'automation_run' &&
          !item.call_id &&
          item.internal_chat_message_metadata_passthrough?.turn_id === turnId
        )
          input = codexToolOutputText(item.output);
      }
      suffix = Buffer.from(data.subarray(0, right));
      end = start;
    }
    return undefined;
  } finally {
    await file.close();
  }
}
