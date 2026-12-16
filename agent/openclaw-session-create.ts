import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';

import { validateSessionsCreateParams } from '@openclaw/gateway-protocol';
import type { OpenClawConfig } from 'openclaw/plugin-sdk/config-contracts';
import { buildAgentMainSessionKey } from 'openclaw/plugin-sdk/routing';

import type { OpenClawDispatchRecord } from './tasks/dispatch/openclaw-dispatch-state.ts';
import sessionSettings from './models/session-settings.ts';
import type SessionDispatchCredential from '../credentials/session-dispatch.ts';
import type { DispatchAuthority, DispatchRequest } from '../credentials/session-dispatch.ts';

export interface DispatchCaller {
  sessionKey: string;
  sessionId: string;
  runId: string;
  toolCallId: string;
  inputId?: string;
  execOriginRunId?: string;
  jobId?: string;
}

export class IssueSessionMismatchError extends Error {
  constructor(readonly field: string) {
    super('dispatch-session-mismatch');
  }
}

export function sessionObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('dispatch-session-response-invalid');
  return value as Record<string, unknown>;
}

export async function describeIssueSession(
  request: DispatchRequest,
  record: OpenClawDispatchRecord,
  config: OpenClawConfig,
  scope: 'workflow' | 'capacity' | 'feedback' | 'conversation' | 'retained' = 'workflow',
) {
  const expected = record.request;
  if (!expected || !('key' in expected) || !record.sessionCreation)
    throw new Error('dispatch-session-intent-missing');
  const described = sessionObject(await request('sessions.describe', { key: expected.key }));
  if (!described.session) throw new Error('dispatch-session-reconcile-required');
  const row = sessionObject(described.session);
  const model =
    typeof row.model === 'string' && row.model
      ? row.model.includes('/')
        ? row.model
        : typeof row.modelProvider === 'string' && row.modelProvider
          ? `${row.modelProvider}/${row.model}`
          : undefined
      : undefined;
  const effort =
    typeof row.thinkingLevel === 'string' && row.thinkingLevel ? row.thinkingLevel : undefined;
  const cwd = row.spawnedCwd ?? row.workspaceDir;
  const mainParent =
    (config.session?.dmScope ?? 'main') === 'main' && config.session?.scope !== 'global'
      ? buildAgentMainSessionKey({ agentId: expected.agentId, mainKey: config.session?.mainKey })
      : undefined;
  function match(condition: unknown, field: string): asserts condition {
    if (!condition) throw new IssueSessionMismatchError(field);
  }
  match(row.key === expected.key, 'key');
  match(row.agentId === expected.agentId, 'agentId');
  match(
    typeof row.sessionId === 'string' &&
      row.sessionId &&
      (!record.sessionCreation.sessionId || row.sessionId === record.sessionCreation.sessionId),
    'sessionId',
  );
  if (scope === 'capacity') {
    // Capacity observes the exact verified session; it does not authorize delivery.
    match(
      record.sessionCreation.verified && record.sessionCreation.sessionId === row.sessionId,
      'sessionId',
    );
    match(record.threadId === expected.key, 'key');
  } else match(row.archived !== true && !row.archivedAt, 'archived');
  // Conversation and retained presentation prove custody; their owners authorize each effect.
  if (scope === 'retained' || scope === 'conversation') return row.sessionId;
  match(
    typeof cwd === 'string' &&
      (scope === 'feedback' || scope === 'capacity'
        ? resolve(cwd) === resolve(expected.cwd)
        : (await realpath(cwd)) === (await realpath(expected.cwd))),
    'cwd',
  );
  const settings = sessionSettings({
    requested: { model: expected.model, effort: expected.thinkingLevel },
    observed: { model, effort },
    creationVerified: record.sessionCreation.verified === true,
    requireInitialReadback: true,
  });
  if (settings.mismatch)
    throw new IssueSessionMismatchError(settings.mismatch === 'effort' ? 'thinkingLevel' : 'model');
  match(
    row.parentSessionKey === undefined || row.parentSessionKey === mainParent,
    'parentSessionKey',
  );
  match(!row.spawnedBy, 'spawnedBy');
  match(row.spawnDepth === undefined || row.spawnDepth === 0, 'spawnDepth');
  record.effective = settings.effective;
  return row.sessionId;
}

export async function verifyEmptyIssueSession(
  request: DispatchRequest,
  record: OpenClawDispatchRecord,
  config: OpenClawConfig,
  requirePending = false,
) {
  const sessionId = await describeIssueSession(request, record, config);
  const history = sessionObject(
    await request('chat.history', {
      sessionKey:
        record.threadId ??
        (record.request && 'key' in record.request ? record.request.key : undefined),
      limit: 1,
    }),
  );
  const info = sessionObject(history.sessionInfo);
  if (
    history.sessionId !== sessionId ||
    info.hasActiveRun !== false ||
    (requirePending && sessionObject(history.pendingInputs).total !== 0) ||
    !Array.isArray(history.messages) ||
    history.messages.length !== 0
  )
    throw new Error('dispatch-session-not-empty-idle');
  return sessionId;
}

/** Caller serializes the attempt checkpoint; uncertain creation is read back, never resent. */
export default async function createIssueSession(input: {
  credential: Pick<SessionDispatchCredential, 'use'>;
  record: OpenClawDispatchRecord;
  save(): Promise<void>;
  authority: DispatchAuthority;
  config: OpenClawConfig;
}) {
  const { record, save, authority } = input;
  const params = record.request;
  const creation = record.sessionCreation;
  if (!params || !('key' in params) || !creation || !validateSessionsCreateParams(params))
    throw new Error('dispatch-session-intent-invalid');
  const guard = async () => {
    authority.signal?.throwIfAborted();
    await authority.assertCurrent?.();
    authority.signal?.throwIfAborted();
  };
  await guard();
  const reused = creation.attempted;
  return input.credential.use(authority, async (request) => {
    if (!creation.attempted) {
      await guard();
      creation.attempted = true;
      await save();
      await guard();
      // labels are unique even for archived sessions; issue titles may repeat after retirement.
      const { label, ...creationParams } = params;
      const created = sessionObject(
        await request('sessions.create', { ...creationParams, displayName: label }),
      );
      if (
        created.key !== params.key ||
        typeof created.sessionId !== 'string' ||
        !created.sessionId ||
        created.runStarted !== false
      )
        throw new Error('dispatch-session-create-unverified');
      creation.sessionId = created.sessionId;
      await save();
    }
    creation.sessionId = await verifyEmptyIssueSession(request, record, input.config);
    await guard();
    creation.verified = true;
    delete creation.resetFence;
    record.threadId = params.key;

    delete record.blocker;
    delete record.failureStage;
    await save();
    return {
      status: 'session-created' as const,
      id: record.id,
      effect: reused ? 'reconciled' : 'created',
      sessionKey: params.key,
      sessionId: creation.sessionId,
      label: params.label,
      group: params.category,
      workspace: params.cwd,
      model: record.effective?.model,
      effort: record.effective?.effort,
      runStarted: false,
    };
  });
}
