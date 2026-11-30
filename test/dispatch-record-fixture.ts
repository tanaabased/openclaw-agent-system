import type { BoundStorage } from '../agent/storage/storage-lifecycle.ts';
import {
  dispatchRecordRow,
  dispatchStateRow,
  dispatchRecordValue,
  dispatchStateValue,
} from '../agent/storage/journal-rows.ts';
import type { DispatchEnvelope } from '../agent/storage/dispatch-backend.ts';

// Seed retained rows directly so the journal can be tested against damaged and older payloads.
export async function seedDispatchRows(
  agent: BoundStorage['agent'],
  scope: string,
  state: { records: unknown[] },
) {
  const { records, ...header } = state;
  const ids = new Set<string>();
  const rows = records.map((record, index) => {
    const value = record as DispatchEnvelope['records'][number];
    const id = value?.id && !ids.has(value.id) ? value.id : 'damaged-' + index;
    ids.add(id);
    return {
      table: 'dispatchRecords' as const,
      action: 'insert' as const,
      row: { scope, id, position: index, ...dispatchRecordRow(value) },
    };
  });
  await agent.write([
    { table: 'dispatchRecords', action: 'clearScope', scope },
    {
      table: 'dispatchState',
      action: 'save',
      row: { scope, ...dispatchStateRow(header as Omit<DispatchEnvelope, 'records'>) },
    },
    ...rows,
  ]);
}

export async function readDispatchRows(agent: BoundStorage['agent'], scope: string) {
  const { dispatchState, dispatchRecords } = await agent.read({
    dispatchState: { scope },
    dispatchRecords: { scope },
  });
  const header = dispatchState[0] && dispatchStateValue(dispatchState[0]);
  return (
    header && {
      ...header,
      records: dispatchRecords.sort((a, b) => a.position - b.position).map(dispatchRecordValue),
    }
  );
}
