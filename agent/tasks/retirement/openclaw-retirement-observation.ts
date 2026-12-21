import { isAbsolute } from 'node:path';
import type { DispatchRequest } from '../../../credentials/session-dispatch.ts';
import type { OpenClawDispatchRecord } from '../dispatch/openclaw-dispatch-state.ts';
import retirementSessionIdentity from './openclaw-retirement-identity.ts';
import observeUnavailableRetirementSession from './openclaw-retirement-unavailable.ts';
import workflowFailure from '../workflow-failure.ts';

export function retirementObject(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    const type =
      value === null
        ? 'null'
        : value === undefined
          ? 'missing'
          : Array.isArray(value)
            ? 'array'
            : typeof value;
    throw new Error('dispatch-session-response-invalid-' + field + '-' + type);
  }
  return value as Record<string, unknown>;
}

/** observe the exact native session, including archived sessions and pending inputs. */
export async function observeRetiringSession(
  request: DispatchRequest,
  record: OpenClawDispatchRecord,
  agentId: string,
  mode: boolean | 'operator' = false,
) {
  const intent = retirementSessionIdentity(record);
  if (!intent) return undefined;
  if (
    !intent.sessionId ||
    intent.agentId !== agentId ||
    (record.threadId && record.threadId !== intent.key) ||
    (record.worktree ?? record.reviewAdmission?.workspaceDir) !== intent.cwd
  )
    throw new Error('retirement-session-identity-unresolved');
  return observeRetiringResource(
    request,
    {
      key: intent.key,
      sessionId: intent.sessionId,
      agentId,
      cwd: intent.cwd,
      allowMovedReview:
        mode === 'operator' &&
        !!record.reviewAdmission &&
        !record.worktree &&
        record.threadId === intent.key &&
        record.retirement?.operatorRequest?.targetId === record.id,
    },
    mode,
  );
}

/** shared native execution evidence for a task and its proven descendants. */
export async function observeRetiringResource(
  request: DispatchRequest,
  intent: {
    key: string;
    sessionId: string;
    agentId: string;
    cwd: string;
    allowMovedReview?: boolean;
  },
  mode: boolean | 'operator' = false,
) {
  const { key, agentId } = intent;
  const row = retirementObject(
    retirementObject(await request('sessions.describe', { key }), 'sessions-describe').session,
    'sessions-describe-session',
  );
  const cwd = row.spawnedCwd ?? row.spawnedWorkspaceDir ?? row.workspaceDir;
  if (
    row.key !== key ||
    row.agentId !== agentId ||
    row.sessionId !== intent.sessionId ||
    (cwd !== intent.cwd && !(intent.allowMovedReview && typeof cwd === 'string' && isAbsolute(cwd)))
  )
    throw new Error('retirement-session-identity-changed');
  const archived = row.archived === true || Boolean(row.archivedAt);
  if (mode === true) {
    // verified closure authorizes native retirement without requiring complete queue history.
    const busy = row.hasActiveRun === true || row.status === 'running' || row.status === 'queued';
    return { row, archived, idle: !busy };
  }
  const history = retirementObject(
    await request('chat.history', { sessionKey: key, limit: 1 }),
    'chat-history',
  );
  if (history.sessionId !== row.sessionId)
    throw new Error('retirement-session-history-unavailable');
  const info = retirementObject(history.sessionInfo, 'chat-history-session-info');
  let page = history;
  let total: number | undefined;
  let before: number | undefined;
  const seen = new Set<string>();
  let idle =
    info.hasActiveRun === false &&
    row.hasActiveRun !== true &&
    row.status !== 'running' &&
    row.status !== 'queued';
  for (;;) {
    if (page.sessionId !== row.sessionId) throw new Error('retirement-session-history-unavailable');
    const execution = retirementObject(page.sessionInfo, 'chat-history-session-info');
    const pending = retirementObject(page.pendingInputs, 'chat-history-pending-inputs');
    if (
      !Number.isSafeInteger(pending.total) ||
      Number(pending.total) < 0 ||
      (total !== undefined && total !== pending.total) ||
      (pending.queuedCount !== undefined &&
        (!Number.isSafeInteger(pending.queuedCount) || Number(pending.queuedCount) < 0))
    )
      throw new Error('retirement-pending-inputs-unresolved');
    total = Number(pending.total);
    idle &&= execution.hasActiveRun === false && (pending.queuedCount ?? 0) === 0;
    const items = pending.items ?? (total === 0 ? [] : undefined);
    if (!Array.isArray(items)) throw new Error('retirement-pending-inputs-unresolved');
    for (const item of items) {
      const entry = retirementObject(item, 'chat-history-pending-input');
      if (
        typeof entry.id !== 'string' ||
        !entry.id ||
        seen.has(entry.id) ||
        !['queued', 'cancelled', 'interrupted'].includes(String(entry.state))
      )
        throw new Error('retirement-pending-inputs-unresolved');
      seen.add(entry.id);
      // persisted queued inputs remain unresolved even when the live queue is empty.
      if (entry.state === 'queued' || entry.queued === true) idle = false;
    }
    if (pending.nextBefore === undefined) {
      if (seen.size !== total) {
        const active = execution.hasActiveRun;
        const run = active === true ? 'yes' : active === false ? 'no' : 'unknown';
        // For explicit disposal of an already archived session, missing display
        // history alone is not a veto. Keep all observed live-work checks.
        if (!(
          mode === 'operator' &&
          archived &&
          seen.size < total &&
          typeof active === 'boolean' &&
          pending.queuedCount !== undefined
        ))
          throw new Error('retirement-pending-inputs-unresolved', {
            cause: {
              total,
              visible: seen.size,
              queued: pending.queuedCount ?? null,
              activeRun: run,
            },
          });
      }
      break;
    }
    if (
      !Number.isSafeInteger(pending.nextBefore) ||
      Number(pending.nextBefore) < 1 ||
      (before !== undefined && Number(pending.nextBefore) >= before) ||
      !items.length ||
      seen.size >= total
    )
      throw new Error('retirement-pending-inputs-unresolved');
    before = Number(pending.nextBefore);
    page = retirementObject(
      await request('chat.history', {
        sessionKey: key,
        limit: 1,
        pendingBefore: before,
      }),
      'chat-history',
    );
  }
  const last = Array.isArray(history.messages) ? history.messages.at(-1) : undefined;
  return {
    row,
    archived,
    idle,
    ...(cwd !== intent.cwd ? { workspaceRetained: true } : {}),
    ...(typeof info.activeLeafEntryId === 'string'
      ? { activityId: info.activeLeafEntryId }
      : last && typeof last === 'object' && typeof last.id === 'string'
        ? { activityId: last.id }
        : {}),
  };
}

/** retirement and operator reset share native observation and unavailable-session classification. */
export default async function observeRetirementSession(
  request: DispatchRequest,
  record: OpenClawDispatchRecord,
  agentId: string,
  owner: string,
  mode: boolean | 'operator' = false,
) {
  try {
    const observed = await observeRetiringSession(request, record, agentId, mode);
    return observed && { ...observed, unavailableSession: undefined };
  } catch (error) {
    const unavailableSession = await observeUnavailableRetirementSession({
      record,
      agentId,
      owner,
      request,
      code: workflowFailure(error, 'retirement-native-observation-unavailable').code,
    });
    if (!unavailableSession) throw error;
    return { row: undefined, archived: false, idle: false, unavailableSession };
  }
}
