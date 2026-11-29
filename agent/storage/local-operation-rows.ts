import type { AgentRows, InstallationRows } from './workflow-records.ts';
import type { PickupEnrollment } from '../issue-pickup-enrollment.ts';
import type { ImplementationEntry } from '../tasks/implementation/implementation-entry-state.ts';
import type { NativeRetirementEntry } from '../tasks/retirement/native-retirement.ts';
import type { SidebarState } from '../codex-sidebar-journal.ts';
import type { AssignmentClaimState } from '../tasks/dispatch/assignment-claim-store.ts';

type Instance = Omit<AssignmentClaimState, 'claims'>;
export type DirectEntry = ImplementationEntry | NativeRetirementEntry;

export function instanceRow({ instanceId: id, displayName, ...value }: Instance) {
  return { id, displayName, value };
}

export function instanceValue({ id, displayName, value }: InstallationRows['instances']): Instance {
  return { ...value, instanceId: id, displayName };
}

export function sidebarRow(scope: string, { name, sectionId, ...value }: SidebarState) {
  return { scope, name, sectionId: sectionId ?? null, value };
}

export function sidebarValue({
  value,
  name,
  sectionId,
}: InstallationRows['sidebarPlacements']): SidebarState {
  return { ...value, name, ...(sectionId !== null && { sectionId }) };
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
    value: { ...rest, enrollment: details },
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
  value,
}: AgentRows['pickupEnrollments']): PickupEnrollment {
  return {
    ...value,
    instanceId,
    timezone,
    ...(nativeId !== null && { nativeId }),
    enrollment: { ...value.enrollment, runtime, scope, id: enrollmentId, startedAt },
  };
}

export function directRow(
  scope: string,
  kind: AgentRows['directEntries']['kind'],
  entry: DirectEntry,
): AgentRows['directEntries'] {
  if ('id' in entry && kind === 'implementation') {
    const { id, target: implementationTarget, repositoryId, subjectId, ...value } = entry;
    return {
      scope,
      kind,
      id,
      implementationTarget,
      repositoryId,
      subjectId,
      attemptedAt: null,
      archived: null,
      value,
    };
  }
  if ('digest' in entry && kind === 'native-retirement') {
    const { digest: id, at: attemptedAt, archived, ...value } = entry;
    return {
      scope,
      kind,
      id,
      implementationTarget: null,
      repositoryId: null,
      subjectId: null,
      attemptedAt,
      archived: archived ?? null,
      value,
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
  value,
}: AgentRows['directEntries']): DirectEntry {
  if (
    kind === 'implementation' &&
    'checkout' in value &&
    implementationTarget !== null &&
    repositoryId !== null &&
    subjectId !== null &&
    attemptedAt === null &&
    archived === null
  )
    return { ...value, id, target: implementationTarget, repositoryId, subjectId };
  if (
    kind === 'native-retirement' &&
    'source' in value &&
    attemptedAt !== null &&
    archived !== false &&
    implementationTarget === null &&
    repositoryId === null &&
    subjectId === null
  )
    return { ...value, digest: id, at: attemptedAt, ...(archived && { archived }) };
  throw new Error(kind + '-state-invalid');
}
