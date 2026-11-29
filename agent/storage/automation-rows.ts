import type { AutomationRecord } from '../automations/automation-store.ts';
import type { CodexAutomationRecord } from '../automations/codex-automation-plan.ts';
import type { Ledger } from '../automations/codex-automation-snapshot.ts';
import type { AgentRows, InstallationRows } from './workflow-records.ts';

type Registration = AutomationRecord | CodexAutomationRecord;
type CommonFields = 'id' | 'nativeId' | 'removed' | 'retired';
type Retired = Omit<NonNullable<Registration['retired']>, 'atMs'>;
type Pending = Omit<NonNullable<AutomationRecord['pending']>, 'kind'>;
export type RegistrationPayload = (
  | Omit<CodexAutomationRecord, CommonFields>
  | (Omit<AutomationRecord, CommonFields | 'generation' | 'anchorMs' | 'pending'> & {
      pending?: Pending;
    })
) & { retired?: Retired };

export function registrationRow(
  scope: string,
  record: Registration,
  position: number,
): AgentRows['automationRegistrations'] {
  const { id, nativeId, removed, retired, ...rest } = record;
  const base = {
    scope,
    position,
    id,
    nativeId: nativeId ?? null,
    removed,
    retiredAtMs: retired?.atMs ?? null,
  };
  const retirement = retired && { retired: { reason: retired.reason } };
  if ('definition' in rest)
    return {
      ...base,
      generation: null,
      anchorMs: null,
      pendingKind: null,
      value: { ...rest, ...retirement },
    };
  const { generation, anchorMs, pending, ...payload } = rest;
  if (!pending)
    return {
      ...base,
      generation,
      anchorMs,
      pendingKind: null,
      value: { ...payload, ...retirement },
    };
  const { kind, ...pendingData } = pending;
  return {
    ...base,
    generation,
    anchorMs,
    pendingKind: kind,
    value: { ...payload, ...retirement, pending: pendingData },
  };
}

export function registrationRecord(row: AgentRows['automationRegistrations']): Registration {
  const { retired, ...rest } = row.value;
  if (!!retired !== (row.retiredAtMs !== null)) throw new Error('automation-ownership-invalid');
  const common = {
    id: row.id,
    removed: row.removed,
    ...(retired && { retired: { ...retired, atMs: row.retiredAtMs! } }),
  };
  if ('definition' in rest) {
    if (
      row.nativeId === null ||
      row.generation !== null ||
      row.anchorMs !== null ||
      row.pendingKind !== null
    )
      throw new Error('automation-ownership-invalid');
    return { ...rest, ...common, nativeId: row.nativeId };
  }
  const { pending, ...payload } = rest;
  if (row.generation === null || row.anchorMs === null || !!pending !== (row.pendingKind !== null))
    throw new Error('automation-ownership-invalid');
  return {
    ...payload,
    ...common,
    ...(row.nativeId === null ? {} : { nativeId: row.nativeId }),
    generation: row.generation,
    anchorMs: row.anchorMs,
    ...(pending && { pending: { ...pending, kind: row.pendingKind! } }),
  };
}

export function scheduleHeaderRow(
  scope: string,
  header: Omit<Ledger, 'records'>,
): InstallationRows['automationState'] {
  const { binding, ...value } = header;
  return {
    scope,
    value,
    codexHome: binding?.codexHome ?? null,
    workspace: binding?.workspace ?? null,
    agentId: binding?.agentId ?? null,
  };
}

export function scheduleHeader(row: InstallationRows['automationState']): Omit<Ledger, 'records'> {
  const { codexHome, workspace, agentId } = row;
  if (codexHome === null && workspace === null && agentId === null) return row.value;
  if (codexHome === null || workspace === null || agentId === null)
    throw new Error('automation-ownership-invalid');
  return { ...row.value, binding: { codexHome, workspace, agentId } };
}
