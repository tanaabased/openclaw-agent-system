import type { IntakeRecord, IntakeState } from '../../channels/github/intake/record-store.ts';
import type { DispatchEnvelope } from './dispatch-backend.ts';

import { rememberWriters, writersFor } from '../tasks/dispatch/dispatch-snapshot-conflict.ts';
type JsonObject = Record<string, unknown>;
type Field = readonly [
  column: string,
  kind: 'string' | 'number',
  ...path: [] | [parent: string, child: string],
];
function object(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function split<const Fields extends readonly Field[]>(source: object, fields: Fields) {
  const data: JsonObject = { ...source };
  const columns: Record<string, string | number | null> = {};
  for (const [column, kind, parent, child] of fields) {
    const nested = parent && data[parent];
    const target = parent ? (object(nested) ? { ...nested } : undefined) : data;
    const key = child ?? column;
    const saved = target?.[key];
    columns[column] = null;
    if (!target || !(kind === 'string' ? typeof saved === 'string' : Number.isSafeInteger(saved)))
      continue;
    columns[column] = saved as string | number;
    delete target[key];
    if (parent) data[parent] = target;
  }
  return { data, ...columns } as { data: JsonObject } & {
    [F in Fields[number] as F[0]]: (F[1] extends 'string' ? string : number) | null;
  };
}

function restore(row: { data: JsonObject } & JsonObject, fields: readonly Field[]) {
  const data = { ...row.data };
  for (const [column, , parent, child] of fields) {
    const saved = row[column];
    if (saved === null) continue;
    if (parent && child) {
      const nested = data[parent];
      if (!object(nested)) throw new Error('journal-record-invalid');
      data[parent] = { ...nested, [child]: saved };
    } else data[column] = saved;
  }
  return data;
}

const intakeRecordFields = [
  ['agentId', 'string'],
  ['repositoryNodeId', 'string', 'repository', 'nodeId'],
  ['issueNodeId', 'string', 'issue', 'nodeId'],
  ['issueNumber', 'number', 'issue', 'number'],
  ['assignmentNodeId', 'string', 'assignment', 'nodeId'],
  ['observedAt', 'number'],
  ['admittedAt', 'number'],
  ['status', 'string'],
] as const;
export function intakeRecordRow(value: IntakeRecord) {
  return split(value, intakeRecordFields);
}
export function intakeRecordValue(row: ReturnType<typeof intakeRecordRow>) {
  return restore(row, intakeRecordFields) as IntakeRecord;
}

const intakeStateFields = [
  ['agentId', 'string'],
  ['workspaceDir', 'string'],
  ['baselineAt', 'number'],
  ['checkpoint', 'number'],
  ['lastAttemptAt', 'number'],
  ['resetGeneration', 'string'],
] as const;
export function intakeStateRow(value: Omit<IntakeState, 'records'>) {
  return split(value, intakeStateFields);
}
export function intakeStateValue(row: ReturnType<typeof intakeStateRow>) {
  return restore(row, intakeStateFields) as Omit<IntakeState, 'records'>;
}

export const dispatchRecordFields = [
  ['issueKey', 'string'],
  ['worktree', 'string'],
  ['requestKey', 'string', 'request', 'key'],
  ['receiptThreadId', 'string'],
  ['intakeId', 'string'],
  ['sourceThreadId', 'string'],
  ['threadId', 'string'],
  ['createdAt', 'number'],
  ['dispatchedAt', 'number'],
  ['lifecycleCheckedAt', 'number'],
  ['retryAfter', 'number'],
  ['retirementReason', 'string', 'retirement', 'reason'],
  ['retirementAt', 'number', 'retirement', 'at'],
  ['retirementEligibleAt', 'number', 'retirement', 'eligibleAt'],
] as const;
export function dispatchRecordRow(
  value: DispatchEnvelope['records'][number],
  previous?: DispatchEnvelope['records'][number],
) {
  return { ...split(value, dispatchRecordFields), writers: writersFor(value, previous) };
}
export function dispatchRecordValue(row: ReturnType<typeof dispatchRecordRow>) {
  return rememberWriters(
    restore(row, dispatchRecordFields) as DispatchEnvelope['records'][number],
    row.writers,
  );
}

const dispatchStateFields = [
  ['resetGeneration', 'string'],
  ['discoveryCycleAt', 'number'],
  ['discoveryCheckedAt', 'number'],
  ['intakeHealth', 'string'],
] as const;
export function dispatchStateRow(
  value: Omit<DispatchEnvelope, 'records'>,
  previous?: Omit<DispatchEnvelope, 'records'>,
) {
  return { ...split(value, dispatchStateFields), writers: writersFor(value, previous, true) };
}
export function dispatchStateValue(row: ReturnType<typeof dispatchStateRow>) {
  return restore(row, dispatchStateFields) as Omit<DispatchEnvelope, 'records'>;
}
