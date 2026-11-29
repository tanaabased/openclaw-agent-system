import { omit } from 'lodash-es';
import type { AgentRows, InstallationRows } from './workflow-records.ts';
import type { AssignmentClaimRecord } from '../tasks/dispatch/assignment-claim-store.ts';
import type { ReplyDraft } from '../tasks/feedback/reply-store.ts';
import type {
  NotificationResetRecord,
  NotificationResetResource,
} from '../notification-reset-state.ts';

export function draftRow(scope: string, draft: ReplyDraft): AgentRows['replyDrafts'] {
  const {
    id,
    turnId,
    inputId,
    authorLogin,
    authorNodeId,
    ownerId,
    publication,
    attempted,
    receipt,
    ...value
  } = draft;
  return {
    scope,
    id,
    turnId,
    inputId,
    authorLogin,
    authorNodeId,
    ownerId: ownerId ?? null,
    publication: publication ?? null,
    attempted: attempted ?? null,
    receiptNodeId: receipt?.nodeId ?? null,
    receiptDatabaseId: receipt?.databaseId ?? null,
    value,
  };
}
export function draftValue({
  value,
  id,
  turnId,
  inputId,
  authorLogin,
  authorNodeId,
  ownerId,
  publication,
  attempted,
  receiptNodeId,
  receiptDatabaseId,
}: AgentRows['replyDrafts']): ReplyDraft {
  if ((receiptNodeId === null) !== (receiptDatabaseId === null))
    throw new Error('reply-state-invalid');
  return {
    ...value,
    id,
    turnId,
    inputId,
    authorLogin,
    authorNodeId,
    ...(ownerId !== null && { ownerId }),
    ...(publication !== null && { publication }),
    ...(attempted !== null && { attempted }),
    ...(receiptNodeId !== null &&
      receiptDatabaseId !== null && {
        receipt: { nodeId: receiptNodeId, databaseId: receiptDatabaseId },
      }),
  };
}

export function claimRow(
  id: string,
  claim: AssignmentClaimRecord,
): InstallationRows['assignmentClaims'] {
  const {
    instanceId,
    firstPass,
    attempted,
    commentId,
    winnerId,
    cleanupPending,
    cleaned,
    ...value
  } = claim;
  return {
    id,
    instanceId,
    firstPass,
    attempted,
    commentId: commentId ?? null,
    winnerId: winnerId ?? null,
    cleanupPending: cleanupPending ?? null,
    cleaned: cleaned ?? null,
    value,
  };
}
export function claimValue({
  instanceId,
  firstPass,
  attempted,
  commentId,
  winnerId,
  cleanupPending,
  cleaned,
  value,
}: InstallationRows['assignmentClaims']): AssignmentClaimRecord {
  return {
    ...value,
    instanceId,
    firstPass,
    attempted,
    ...(commentId !== null && { commentId }),
    ...(winnerId !== null && { winnerId }),
    ...(cleanupPending !== null && { cleanupPending }),
    ...(cleaned !== null && { cleaned }),
  };
}

export function resetRow(record: NotificationResetRecord): AgentRows['notificationResets'] {
  const {
    scope,
    id: resetId,
    runtime,
    agentId,
    workspace,
    phase,
    purge,
    fresh,
    createdAt,
    baselineAt,
    ...value
  } = omit(record, 'resources');
  return {
    scope,
    resetId,
    runtime,
    agentId,
    workspace,
    phase,
    purge,
    fresh: fresh ?? null,
    createdAt,
    baselineAt: baselineAt ?? null,
    value,
  };
}
export function resetValue(
  {
    scope,
    resetId: id,
    runtime,
    agentId,
    workspace,
    phase,
    purge,
    fresh,
    createdAt,
    baselineAt,
    value,
  }: AgentRows['notificationResets'],
  resources: NotificationResetResource[],
): NotificationResetRecord {
  return {
    ...value,
    scope,
    id,
    runtime,
    agentId,
    workspace,
    phase,
    purge,
    ...(fresh !== null && { fresh }),
    createdAt,
    ...(baselineAt !== null && { baselineAt }),
    resources,
  };
}
export function resourceRow(
  scope: string,
  position: number,
  { id: resourceId, kind, state, identity, ...value }: NotificationResetResource,
): AgentRows['notificationResetResources'] {
  return { scope, position, resourceId, kind, state, identity, value };
}
export function resourceValue({
  resourceId: id,
  kind,
  state,
  identity,
  value,
}: AgentRows['notificationResetResources']): NotificationResetResource {
  return { ...value, id, kind, state, identity };
}
