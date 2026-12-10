import type { AgentRows, InstallationRows } from './workflow-records.ts';
import type { PickupEnrollment } from '../issue-pickup-enrollment.ts';
import type { ImplementationEntry } from '../tasks/implementation/implementation-entry-state.ts';
import type { NativeRetirementEntry } from '../tasks/retirement/native-retirement.ts';
import type { SidebarState } from '../codex-sidebar-journal.ts';
import type { AssignmentClaimState } from '../tasks/dispatch/assignment-claim-store.ts';

type Instance = Omit<AssignmentClaimState, 'claims'>;
export type DirectEntry = ImplementationEntry | NativeRetirementEntry;

export function instanceRow({ instanceId: id, displayName, ...data }: Instance) {
  return { id, displayName, data };
}

export function instanceValue({ id, displayName, data }: InstallationRows['instances']): Instance {
  return { ...data, instanceId: id, displayName };
}

export function sidebarRow(scope: string, { name, sectionId, ...data }: SidebarState) {
  return { scope, name, sectionId: sectionId ?? null, data };
}

export function sidebarValue({
  data,
  name,
  sectionId,
}: InstallationRows['sidebarPlacements']): SidebarState {
  return { ...data, name, ...(sectionId !== null && { sectionId }) };
}

export function pickupRow({
  instanceId,
  timezone,
  nativeId,
  enrollment,
  ...rest
}: PickupEnrollment) {
  const { runtime, scope, id: enrollmentId, startedAt, ...details } = enrollment;
  return {
    runtime,
    scope,
    enrollmentId,
    startedAt,
    instanceId,
    timezone,
    nativeId: nativeId ?? null,
    data: { ...rest, enrollment: details },
  };
}

export function pickupValue({
  runtime,
  scope,
  enrollmentId,
  startedAt,
  instanceId,
  timezone,
  nativeId,
  data,
}: AgentRows['pickupEnrollments']): PickupEnrollment {
  return {
    ...data,
    instanceId,
    timezone,
    ...(nativeId !== null && { nativeId }),
    enrollment: { ...data.enrollment, runtime, scope, id: enrollmentId, startedAt },
  };
}

export interface DirectEntrySelection {
  id: string;
  requireSole?: boolean;
}
export const maximumDirectEntryBytes = 8 * 1024 * 1024;

export function directRow(
  scope: string,
  kind: AgentRows['directEntries']['kind'],
  entry: DirectEntry,
): AgentRows['directEntries'] {
  if ('id' in entry && kind === 'implementation') {
    const { id, target: implementationTarget, repositoryId, subjectId, ...data } = entry;
    return {
      scope,
      kind,
      id,
      implementationTarget,
      repositoryId,
      subjectId,
      attemptedAt: null,
      archived: null,
      data,
    };
  }
  if ('digest' in entry && kind === 'native-retirement') {
    const { digest: id, at: attemptedAt, archived, ...data } = entry;
    return {
      scope,
      kind,
      id,
      implementationTarget: null,
      repositoryId: null,
      subjectId: null,
      attemptedAt,
      archived: archived ?? null,
      data,
    };
  }
  throw new Error(kind + '-state-invalid');
}

export function directValue({
  kind,
  id,
  implementationTarget,
  repositoryId,
  subjectId,
  attemptedAt,
  archived,
  data,
}: AgentRows['directEntries']): DirectEntry {
  if (
    kind === 'implementation' &&
    'checkout' in data &&
    implementationTarget !== null &&
    repositoryId !== null &&
    subjectId !== null &&
    attemptedAt === null &&
    archived === null
  )
    return { ...data, id, target: implementationTarget, repositoryId, subjectId };
  if (
    kind === 'native-retirement' &&
    'source' in data &&
    attemptedAt !== null &&
    archived !== false &&
    implementationTarget === null &&
    repositoryId === null &&
    subjectId === null
  )
    return { ...data, digest: id, at: attemptedAt, ...(archived && { archived }) };
  throw new Error(kind + '-state-invalid');
}
