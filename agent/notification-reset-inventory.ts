import { automationHash } from './automation-hash.ts';
import type { ManagedIssueState as IntakeState } from './tasks/managed-issue.ts';
import type { DispatchRecord } from './tasks/dispatch/codex-dispatch-state.ts';
import type { OpenClawDispatchRecord } from './tasks/dispatch/openclaw-dispatch-state.ts';
import type { NotificationResetResource } from './notification-reset-state.ts';
import withoutDispatchObservationTimes from './tasks/dispatch/dispatch-observation-times.ts';

export type ResetDispatchRecord = DispatchRecord | OpenClawDispatchRecord;
export interface ResetInventory {
  intake: IntakeState;
  records: ResetDispatchRecord[];
}

export function encodeResetInventory({ intake, records }: ResetInventory) {
  return JSON.stringify({ intake, records: records.map(withoutDispatchObservationTimes) });
}

/** retain ownership before clearing routing; path names alone never establish custody. */
export function notificationResetResources(inventory: ResetInventory): NotificationResetResource[] {
  const result = new Map<string, NotificationResetResource>();
  const add = (
    kind: NotificationResetResource['kind'],
    id: string,
    description: string,
    record: ResetDispatchRecord,
    details: string[],
  ) => {
    const key = `${kind}:${id}`;
    if (!result.has(key))
      result.set(key, {
        id: key,
        kind,
        description,
        identity: record.id,
        details,
        state: 'pending',
      });
  };
  for (const record of inventory.records) {
    if (record.threadId)
      add('chat', record.threadId, record.threadId, record, ['archive the managed conversation']);
    if (record.worktree)
      add('worktree', record.worktree, record.worktree, record, [
        'remove the managed checkout including modified, untracked, and ignored files',
        'keep the repository and named branches',
      ]);
  }
  // archive before deleting the checkout; a cleanup failure retains the recovery inventory.
  return [...result.values()].sort(
    (a, b) =>
      ['chat', 'worktree'].indexOf(a.kind) - ['chat', 'worktree'].indexOf(b.kind) ||
      a.id.localeCompare(b.id),
  );
}

/** Only the generation and task inventory can change which local resources reset owns. */
export async function resetInventoryRevision(journal: {
  read(): Promise<{
    resetGeneration?: string;
    records: ResetDispatchRecord[];
    isolatedRecords?: unknown[];
  }>;
}) {
  const { resetGeneration, records, isolatedRecords } = await journal.read();
  return automationHash([
    resetGeneration,
    records.map(withoutDispatchObservationTimes),
    isolatedRecords,
  ]);
}
