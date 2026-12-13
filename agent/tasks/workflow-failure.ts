import {
  PrivateStateFileLockBusyError,
  type PrivateStateContention,
  type LockDiagnostic,
} from '../../core/private-state-file-lock.ts';
import { providerDiagnostic, type ProviderDiagnostic } from '../../utils/provider-diagnostic.ts';
import { isDispatchSnapshotConflict } from './dispatch/dispatch-snapshot-conflict.ts';
import AssessmentValidationError from './assessment/assessment-validation.ts';
import WorkflowRequestError from './workflow-request-error.ts';
import { ContextMaterialError } from './implementation/implementation-material.ts';

import { snapshotReason } from '../../core/merge-state-snapshot.ts';

type FailureStep =
  | 'dispatch'
  | 'review-lifecycle'
  | 'retirement-effect-checkpoint'
  | 'dispatch-scope'
  | 'task-validation'
  | 'session-validation'
  | 'input-verification'
  | 'decision-persistence'
  | 'implementation-selection'
  | 'implementation-persistence'
  | 'implementation-material'
  | 'reply-candidate'
  | 'reply-candidate-persistence';

// Exception-local evidence only: keep the original error identity and never persist a stage.
const failureSteps = new WeakMap<object, FailureStep>();

export async function workflowFailureStep<T>(step: FailureStep, operation: () => T | Promise<T>) {
  try {
    return await operation();
  } catch (error) {
    if (error && typeof error === 'object' && !failureSteps.has(error))
      failureSteps.set(error, step);
    throw error;
  }
}

function exceptionCategory(error: unknown) {
  if (error instanceof TypeError) return 'type-error';
  if (error instanceof SyntaxError) return 'syntax-error';
  if (error instanceof RangeError) return 'range-error';
  if (error instanceof ReferenceError) return 'reference-error';
  if (error instanceof DOMException && error.name === 'AbortError') return 'aborted';
  return error instanceof Error ? 'error' : 'unknown';
}

const exceptionCodes = new Set([
  'EACCES',
  'EPERM',
  'ENOENT',
  'ENOSPC',
  'EDQUOT',
  'EROFS',
  'EIO',
  'EEXIST',
  'ENOTDIR',
  'EISDIR',
  'EMFILE',
  'ENFILE',
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EPIPE',
  'ETIMEDOUT',
  'ABORT_ERR',
]);

/** preserve public codes and bounded provider evidence through wrapped runtime failures. */
export default function workflowFailure(
  error: unknown,
  fallback: string,
  fallbackStep?: FailureStep,
) {
  let code: string | undefined;
  let diagnostic: ProviderDiagnostic | undefined;
  let origin: LockDiagnostic | undefined;
  let contention: PrivateStateContention | undefined;
  let conflictReason: ReturnType<typeof snapshotReason>;
  let committedChanges: string[] | undefined;
  let snapshotConflict: 'owner' | 'occurrence' | undefined;
  let inputVerificationReason: string | undefined;
  let recovery: { instruction: string; fields?: string[] } | undefined;
  let step: FailureStep | undefined;
  let category = exceptionCategory(error);
  let exceptionCode: string | undefined;
  const seen = new Set<unknown>();
  for (let value = error; value && typeof value === 'object' && !seen.has(value);) {
    seen.add(value);
    if (seen.size > 8) break;
    step ??= failureSteps.get(value);
    if (isDispatchSnapshotConflict(value) && value.committedChanges.length)
      committedChanges ??= value.committedChanges;
    const innerCategory = exceptionCategory(value);
    if (category === 'error' || category === 'unknown') category = innerCategory;
    if (value instanceof PrivateStateFileLockBusyError) {
      contention ??= value.contention;
      origin ??= value.origin;
    }
    if (value instanceof AssessmentValidationError || value instanceof WorkflowRequestError)
      recovery ??= value.recovery;
    if (value instanceof ContextMaterialError && value.code.endsWith('-stale'))
      recovery ??= {
        instruction:
          'Refresh the owning context and restart the affected field at offset 0 using its returned page requests. The runtime supplies the content version; do not supply identity or digest fields or mix pages from different versions.',
      };
    const entry = value as {
      conflictReason?: unknown;
      snapshotConflict?: unknown;
      inputVerificationReason?: unknown;
      code?: unknown;
      message?: unknown;
      providerDiagnostic?: ProviderDiagnostic;
      cause?: unknown;
    };
    conflictReason ??= snapshotReason(entry.conflictReason);
    if (entry.snapshotConflict === 'owner' || entry.snapshotConflict === 'occurrence')
      snapshotConflict ??= entry.snapshotConflict;
    if (
      typeof entry.inputVerificationReason === 'string' &&
      [
        'bound-input-missing',
        'bound-input-missing-or-duplicate',
        'input-identity-conflict',
        'session-evidence-mismatch',
        'input-receipt-conflict',
        'input-receipt-invalid-or-cancelled',
        'input-owner-unverified',
      ].includes(entry.inputVerificationReason)
    )
      inputVerificationReason ??= entry.inputVerificationReason;
    const candidate = typeof entry.code === 'string' ? entry.code : entry.message;
    if (typeof entry.code === 'string' && exceptionCodes.has(entry.code))
      exceptionCode ??= entry.code;
    if (!code && typeof candidate === 'string' && /^[a-z][a-z0-9-]{0,127}$/u.test(candidate))
      code = candidate;
    const source = entry.providerDiagnostic;
    if (!diagnostic && source && typeof source === 'object')
      diagnostic = providerDiagnostic(
        source.provider,
        source.operation,
        source.classification,
        source,
      );
    value = entry.cause;
  }
  return {
    code: code ?? fallback,
    ...(diagnostic ? { providerDiagnostic: diagnostic } : {}),
    ...(origin ? { origin } : {}),
    ...(contention ? { contention } : {}),
    ...(conflictReason ? { conflictReason } : {}),
    ...(committedChanges ? { committedChanges } : {}),
    ...(snapshotConflict ? { snapshotConflict } : {}),
    ...(inputVerificationReason ? { inputVerificationReason } : {}),
    ...(recovery ? { recovery } : {}),
    ...(step || fallbackStep
      ? {
          failureDiagnostic: {
            step: step ?? fallbackStep!,
            category,
            ...(exceptionCode ? { code: exceptionCode } : {}),
          },
        }
      : {}),
  };
}

/** return bounded operation identity without copying prompts, paths, or other request content. */
export function workflowFailureScope(runtime: 'codex' | 'openclaw', route: string, input: unknown) {
  const request = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const actions = new Set([
    'launch',
    'inspect',
    'observe-denials',
    'next',
    'prepare',
    'publish',
    'reconcile',
    'compose',
    'candidate',
    'announce',
    'present',
    'context',
    'result',
    'summary',
    'handoff',
    'report',
    'retry-denied',
    'retry',
    'reset',
    'retire',
    'recover',
    'bind',
    'link',
    'cancel',
    'start',
    'assess',
    'feedback',
    'delivery',
    'review',
    'scan',
    'implementation-context',
    'implementation-result',
  ]);
  const action =
    typeof request.action === 'string' && actions.has(request.action) ? request.action : undefined;
  const nested =
    action === 'delivery' && request.delivery && typeof request.delivery === 'object'
      ? (request.delivery as Record<string, unknown>)
      : undefined;
  const operation = nested?.action ?? request.operation;
  return {
    runtime,
    operation: [
      route,
      action,
      typeof operation === 'string' && actions.has(operation) ? operation : undefined,
    ]
      .filter(Boolean)
      .join(':'),
    ...(typeof request.id === 'string' && /^[a-f0-9]{64}$/.test(request.id)
      ? { id: request.id }
      : {}),
    ...(typeof request.eventId === 'string' && /^[a-f0-9]{64}$/.test(request.eventId)
      ? { eventId: request.eventId }
      : {}),
  };
}
