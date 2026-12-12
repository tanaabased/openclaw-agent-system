import type { IntakeRecord, IntakeState } from '../../channels/github/intake/record-store.ts';
import type { DispatchEnvelope } from './dispatch-backend.ts';

import { rememberWriters, writersFor } from '../tasks/dispatch/dispatch-snapshot-conflict.ts';
type JsonObject = Record<string, unknown>;
type Field = readonly [column: string, path: string, kind: 'string' | 'number'];
function object(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function split<const Fields extends readonly Field[]>(source: object, fields: Fields) {
  const data: JsonObject = { ...source };
  const columns: Record<string, string | number | null> = {};
  for (const [column, path, kind] of fields) {
    const [parent, child] = path.split('.');
    const nested = data[parent!];
    const target = child ? (object(nested) ? { ...nested } : undefined) : data;
    const key = child ?? parent!;
    const saved = target?.[key];
    columns[column] = null;
    if (!target || !(kind === 'string' ? typeof saved === 'string' : Number.isSafeInteger(saved)))
      continue;
    columns[column] = saved as string | number;
    delete target[key];
    if (child) data[parent!] = target;
  }
  return { data, ...columns } as { data: JsonObject } & {
    [F in Fields[number] as F[0]]: (F[2] extends 'string' ? string : number) | null;
  };
}

function restore(row: { data: JsonObject } & JsonObject, fields: readonly Field[]) {
  const data = { ...row.data };
  for (const [column, path] of fields) {
    const saved = row[column];
    if (saved === null) continue;
    const [parent, child] = path.split('.');
    if (child) {
      const nested = data[parent!];
      if (!object(nested)) throw new Error('journal-record-invalid');
      data[parent!] = { ...nested, [child]: saved };
    } else data[parent!] = saved;
  }
  return data;
}

const intakeRecordFields = [
  ['agentId', 'agentId', 'string'],
  ['repositoryNodeId', 'repository.nodeId', 'string'],
  ['issueNodeId', 'issue.nodeId', 'string'],
  ['issueNumber', 'issue.number', 'number'],
  ['assignmentNodeId', 'assignment.nodeId', 'string'],
  ['observedAt', 'observedAt', 'number'],
  ['admittedAt', 'admittedAt', 'number'],
  ['status', 'status', 'string'],
] as const;
export function intakeRecordRow(value: IntakeRecord) {
  return split(value, intakeRecordFields);
}
export function intakeRecordValue(row: ReturnType<typeof intakeRecordRow>) {
  return restore(row, intakeRecordFields) as IntakeRecord;
}

const intakeStateFields = [
  ['agentId', 'agentId', 'string'],
  ['workspaceDir', 'workspaceDir', 'string'],
  ['baselineAt', 'baselineAt', 'number'],
  ['checkpoint', 'checkpoint', 'number'],
  ['lastAttemptAt', 'lastAttemptAt', 'number'],
  ['resetGeneration', 'resetGeneration', 'string'],
] as const;
export function intakeStateRow(value: Omit<IntakeState, 'records'>) {
  return split(value, intakeStateFields);
}
export function intakeStateValue(row: ReturnType<typeof intakeStateRow>) {
  return restore(row, intakeStateFields) as Omit<IntakeState, 'records'>;
}

export const dispatchRecordFields = [
  ['issueKey', 'issueKey', 'string'],
  ['worktree', 'worktree', 'string'],
  ['requestKey', 'request.key', 'string'],
  ['receiptThreadId', 'receiptThreadId', 'string'],
  ['intakeId', 'intakeId', 'string'],
  ['sourceThreadId', 'sourceThreadId', 'string'],
  ['threadId', 'threadId', 'string'],
  ['createdAt', 'createdAt', 'number'],
  ['dispatchedAt', 'dispatchedAt', 'number'],
  ['lifecycleCheckedAt', 'lifecycleCheckedAt', 'number'],
  ['retryAfter', 'retryAfter', 'number'],
  ['retirementReason', 'retirement.reason', 'string'],
  ['retirementAt', 'retirement.at', 'number'],
  ['retirementEligibleAt', 'retirement.eligibleAt', 'number'],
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
  ['resetGeneration', 'resetGeneration', 'string'],
  ['discoveryCycleAt', 'discoveryCycleAt', 'number'],
  ['discoveryCheckedAt', 'discoveryCheckedAt', 'number'],
  ['intakeHealth', 'intakeHealth', 'string'],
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
