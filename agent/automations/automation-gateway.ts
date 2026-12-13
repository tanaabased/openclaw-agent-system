import { nativeObject } from '../../utils/native-object.ts';
import { AutomationError } from './automation-errors.ts';
import { setTimeout } from 'node:timers/promises';
import type { callGatewayFromCli } from 'openclaw/plugin-sdk/gateway-runtime';
import retrySessionRead, {
  isSessionRead,
  staleSessionRead,
} from '../openclaw-session-read-retry.ts';
import automationCompatibilityDiagnostic from './automation-compatibility-diagnostic.ts';

import {
  assertPrivateStateLocksHeld,
  privateStateLockSignal,
} from '../../core/private-state-lock-context.ts';
import { openclawSessionCreateTimeoutMs } from '../openclaw-session-timeout.ts';

export type AutomationGateway = (
  method:
    | 'models.list'
    | 'sessions.resolve'
    | 'sessions.list'
    | 'sessions.create'
    | 'sessions.patch'
    | 'cron.list'
    | 'cron.get'
    | 'cron.add'
    | 'cron.update'
    | 'cron.status'
    | 'cron.run'
    | 'cron.runs',
  params: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

/** admission is not execution completion; retain only bounded non-secret result fields. */
export function nativeAutomationRun(value: unknown) {
  if (!nativeObject(value) || value.ok !== true)
    throw new AutomationError('automation-native-response-invalid');
  if (value.enqueued === true) {
    if (typeof value.runId !== 'string' || !value.runId.trim())
      throw new AutomationError('automation-native-response-invalid');
    return { status: 'queued' as const, runId: value.runId };
  }
  if (
    value.ran !== false ||
    !['already-running', 'not-due', 'disabled', 'invalid-spec', 'stopped'].includes(
      String(value.reason),
    )
  )
    throw new AutomationError('automation-native-response-invalid');
  return { status: 'skipped' as const, reason: String(value.reason) };
}

export interface AutomationHistoryOptions {
  limit: number;
  offset: number;
  runId?: string;
}

/** raw model output and provider errors do not belong in the operator status envelope. */
export function nativeAutomationHistory(
  value: unknown,
  nativeId: string,
  options: AutomationHistoryOptions,
) {
  if (
    !nativeObject(value) ||
    !Array.isArray(value.entries) ||
    !Number.isSafeInteger(value.total) ||
    Number(value.total) < 0 ||
    value.offset !== Math.min(options.offset, Number(value.total)) ||
    value.limit !== options.limit ||
    typeof value.hasMore !== 'boolean' ||
    value.entries.length > options.limit
  )
    throw new AutomationError('automation-native-response-invalid');
  const entries = value.entries.map((entry: unknown) => {
    if (
      !nativeObject(entry) ||
      entry.jobId !== nativeId ||
      entry.action !== 'finished' ||
      !Number.isSafeInteger(entry.ts) ||
      Number(entry.ts) < 0 ||
      (entry.status !== undefined && !['ok', 'error', 'skipped'].includes(String(entry.status))) ||
      (entry.deliveryStatus !== undefined &&
        !['delivered', 'not-delivered', 'unknown', 'not-requested'].includes(
          String(entry.deliveryStatus),
        )) ||
      (entry.runId !== undefined && (typeof entry.runId !== 'string' || !entry.runId.trim())) ||
      (options.runId !== undefined && entry.runId !== options.runId)
    )
      throw new AutomationError('automation-native-response-invalid');
    return {
      ts: Number(entry.ts),
      ...(typeof entry.runId === 'string' ? { runId: entry.runId } : {}),
      execution: entry.status ?? 'unavailable',
      delivery: entry.deliveryStatus ?? 'unavailable',
    };
  });
  const offset = Number(value.offset);
  if (
    value.hasMore !== offset + entries.length < Number(value.total) ||
    (value.hasMore
      ? value.nextOffset !== offset + entries.length || entries.length !== options.limit
      : value.nextOffset !== null)
  )
    throw new AutomationError('automation-native-response-invalid');
  return {
    entries,
    total: Number(value.total),
    offset,
    limit: options.limit,
    hasMore: value.hasMore,
    nextOffset: value.hasMore ? Number(value.nextOffset) : null,
  };
}

export type AutomationGatewayCaller = typeof callGatewayFromCli;

const operatorGateways = new WeakSet<AutomationGateway>();

/** operator origin alone does not prove completeness; also compare native aggregate counts. */
export function isOperatorAutomationGateway(request: AutomationGateway): boolean {
  return operatorGateways.has(request);
}

/** operator transport; only the admitted cli composition supplies this dependency. */
export function createAutomationGateway(
  call: AutomationGatewayCaller,
  sleep: (ms: number, signal?: AbortSignal) => Promise<unknown> = (ms, signal) =>
    setTimeout(ms, undefined, { signal }),
  waitForReady?: (method: Parameters<AutomationGateway>[0]) => Promise<void>,
  now: () => number = () => performance.now(),
): AutomationGateway {
  const request: AutomationGateway = async (method, params) => {
    assertPrivateStateLocksHeld();
    const setupWrite = ['cron.add', 'cron.update', 'sessions.create', 'sessions.patch'].includes(
      method,
    );
    const readOnly = !setupWrite && method !== 'cron.run';
    // Install can reach a scheduler write while hot reload is replacing the agent harness.
    // Wait before sending it. An already-dispatched write still follows its original receipt.
    if (setupWrite || method === 'models.list' || isSessionRead(method)) {
      await waitForReady?.(method);
      assertPrivateStateLocksHeld();
      privateStateLockSignal()?.throwIfAborted();
    }
    const signal = method === 'sessions.create' ? privateStateLockSignal() : undefined;
    const invoke = (requestParams = params, timeoutMs?: number, retrySignal?: AbortSignal) =>
      call(
        method,
        timeoutMs !== undefined
          ? { timeout: String(timeoutMs) }
          : method === 'sessions.create'
            ? { timeout: String(openclawSessionCreateTimeoutMs) }
            : {},
        requestParams,
        {
          progress: false,
          ...(retrySignal || signal ? { signal: retrySignal ?? signal } : {}),
          // session-only authority prevents native sticky model policy from changing config.
          scopes: [
            readOnly
              ? 'operator.read'
              : method.startsWith('sessions.')
                ? 'operator.write'
                : 'operator.admin',
          ],
          ...(readOnly ? { sharedStateMode: 'read-only' as const } : {}),
        },
      );
    // Bound the complete read/recovery window, not a fixed delay before proceeding.
    const resolutionDeadline = now() + openclawSessionCreateTimeoutMs;
    async function readCatalog(requestParams = params) {
      const mode = requestParams.refresh === true ? 'refresh' : 'prepared';
      try {
        const result = await invoke(requestParams);
        automationCompatibilityDiagnostic('automation-catalog-read', { mode, outcome: 'ok' });
        return result;
      } catch (error) {
        const { ErrorCodes, isGatewayClientRequestError } =
          await import('openclaw/plugin-sdk/gateway-runtime');
        const gatewayError = isGatewayClientRequestError(error) ? error : undefined;
        automationCompatibilityDiagnostic('automation-catalog-read', {
          mode,
          outcome: 'failed',
          unavailable: gatewayError?.gatewayCode === ErrorCodes.UNAVAILABLE,
          retryable: gatewayError?.retryable === true,
        });
        throw error;
      }
    }
    try {
      try {
        return await (method === 'models.list' ? readCatalog() : invoke());
      } catch (error) {
        const { ErrorCodes, isGatewayClientRequestError } =
          await import('openclaw/plugin-sdk/gateway-runtime');
        const { default: automationGatewayUnavailable } =
          await import('./automation-gateway-unavailable.ts');
        const isStale = (error: unknown) =>
          isGatewayClientRequestError(error) &&
          staleSessionRead(method, error.gatewayCode, error.message);
        const stalePlugin = (failure: unknown) =>
          isGatewayClientRequestError(failure) &&
          failure.gatewayCode === ErrorCodes.UNAVAILABLE &&
          failure.message ===
            'PluginInstanceUnavailableError: Plugin agent-system was reloaded or disabled; use its current tools.';
        const activation =
          method === 'cron.update' &&
          typeof params.id === 'string' &&
          params.id.length > 0 &&
          typeof params.expectedConfigRevision === 'string' &&
          params.expectedConfigRevision.length > 0 &&
          nativeObject(params.patch) &&
          params.patch.enabled === true &&
          Object.keys(params.patch).length === 1 &&
          stalePlugin(error);
        const creation =
          method === 'cron.add' &&
          params.enabled === false &&
          typeof params.declarationKey === 'string' &&
          params.declarationKey.startsWith('agent-system:') &&
          typeof params.agentId === 'string' &&
          (stalePlugin(error) ||
            (isGatewayClientRequestError(error) &&
              error.gatewayCode === ErrorCodes.INVALID_REQUEST &&
              error.message ===
                'invalid cron.add params: Requested agent harness "codex" is not registered.'));
        if (creation || activation) {
          const lease = privateStateLockSignal();
          const remaining = () => {
            assertPrivateStateLocksHeld();
            lease?.throwIfAborted();
            const ms = Math.floor(resolutionDeadline - now());
            if (ms <= 0) throw error;
            return ms;
          };
          // Reload can interrupt creation or activation. Reconcile before every send.
          // The service verifies the full configuration after either operation.
          for (let delay = 250; ; delay = Math.min(delay * 2, 5_000)) {
            await sleep(Math.min(delay, remaining()), lease);
            remaining();
            await waitForReady?.(method);
            remaining();
            if (activation) {
              const job = nativeAutomation(await request('cron.get', { id: params.id }));
              if (job.id !== params.id || !job.declarationKey?.startsWith('agent-system:'))
                throw new AutomationError('automation-ownership-conflict');
              if (job.state.autoDisabled)
                throw new AutomationError('automation-native-safety-disabled');
              if (job.enabled) return job;
              if (job.configRevision !== params.expectedConfigRevision)
                throw new AutomationError('automation-native-snapshot-diverged');
            } else {
              const jobs = await listNativeAutomations(request, { requireComplete: true });
              const matches = jobs.filter((job) => job.declarationKey === params.declarationKey);
              if (matches.length > 1 || (matches[0] && matches[0].agentId !== params.agentId))
                throw new AutomationError('automation-ownership-conflict');
              if (matches[0]) return matches[0];
            }
            try {
              return await invoke(params, remaining(), lease);
            } catch (next) {
              // Keep the single recovery attempt for a missing Codex harness.
              if (!stalePlugin(error) || !stalePlugin(next)) throw next;
            }
          }
        }
        if (isStale(error)) {
          return await retrySessionRead(
            error,
            (timeoutMs, signal) => invoke(params, timeoutMs, signal),
            {
              sleep,
              now,
              deadline: resolutionDeadline,
              signal: privateStateLockSignal(),
              isStale,
              assertCurrent: assertPrivateStateLocksHeld,
              onRecovery: (evidence) =>
                automationCompatibilityDiagnostic('automation-session-recovery', evidence),
            },
          );
        }
        // Native catalog publication can supersede a read during reload/acquisition.
        // Follow its explicit retry hint once; never replay scheduler/session writes.
        const retryable =
          isGatewayClientRequestError(error) &&
          error.gatewayCode === ErrorCodes.UNAVAILABLE &&
          error.retryable === true;
        if (!readOnly || (!retryable && !automationGatewayUnavailable(error))) throw error;
        if (retryable) await sleep(error.retryAfterMs ?? 0, privateStateLockSignal());
        assertPrivateStateLocksHeld();
        if (retryable && method === 'models.list') {
          // Acquisition may have published before the response was invalidated. Read
          // the current evidence rather than initiating another catalog replacement.
          const readParams = { ...params };
          delete readParams.refresh;
          const prepared = params.refresh === true ? { ...readParams, preparedOnly: true } : params;
          try {
            return await readCatalog(prepared);
          } catch (next) {
            // Metadata can change again during the first retry. Bound read-only recovery
            // by the same deadline as session reads; never request another refresh.
            return await retrySessionRead(
              next,
              (timeout, signal) => invoke(prepared, timeout, signal),
              {
                sleep,
                now,
                deadline: resolutionDeadline,
                signal: privateStateLockSignal(),
                assertCurrent: assertPrivateStateLocksHeld,
                isStale: (failure) =>
                  isGatewayClientRequestError(failure) &&
                  failure.gatewayCode === ErrorCodes.UNAVAILABLE &&
                  failure.retryable === true &&
                  !failure.retryAfterMs &&
                  failure.message ===
                    'Chat metadata access changed while preparing its metadata. Retry the request.',
              },
            );
          }
        }
        return await (method === 'models.list' ? readCatalog() : invoke());
      }
    } catch (error) {
      assertPrivateStateLocksHeld();
      if (error instanceof AutomationError) throw error;
      const { default: automationGatewayDiagnostic } =
        await import('./automation-gateway-diagnostic.ts');
      const { default: automationGatewayUnavailable } =
        await import('./automation-gateway-unavailable.ts');
      const diagnostic = automationGatewayDiagnostic(
        method,
        error,
        process.env.CI === 'true' && process.env.OPENCLAW_DEBUG === '1'
          ? {
              secrets: [
                ...Object.entries(process.env)
                  .filter(([key]) =>
                    /token|secret|password|credential|authorization|api_?key/i.test(key),
                  )
                  .map(([, value]) => value!)
                  .filter(Boolean),
                JSON.stringify(params),
                ...Object.values(params).filter(
                  (value): value is string => typeof value === 'string' && value.length >= 4,
                ),
              ],
            }
          : undefined,
      );
      throw new AutomationError(
        automationGatewayUnavailable(error)
          ? 'automation-gateway-unavailable'
          : diagnostic.category === 'rejected'
            ? 'automation-gateway-rejected'
            : 'automation-gateway-failed',
        diagnostic,
      );
    }
  };
  operatorGateways.add(request);
  return request;
}

export const requestAutomationGateway: AutomationGateway = async (method, params) => {
  const { callGatewayFromCli } = await import('openclaw/plugin-sdk/gateway-runtime');
  return createAutomationGateway(callGatewayFromCli, undefined, async () => {
    const { default: waitForAutomationGateway } = await import('./automation-gateway-readiness.ts');
    await waitForAutomationGateway();
  })(method, params);
};
operatorGateways.add(requestAutomationGateway);

export interface ObservedAutomation extends Record<string, unknown> {
  id: string;
  declarationKey: string;
  agentId: string;
  enabled: boolean;
  schedule: Record<string, unknown>;
  payload: Record<string, unknown>;
  state: Record<string, unknown>;
}

export interface NativeAutomation extends ObservedAutomation {
  configRevision: string;
}

export function observedAutomation(value: unknown): ObservedAutomation {
  const job = value as ObservedAutomation | undefined;
  if (
    !job ||
    !nativeObject(value) ||
    typeof job.id !== 'string' ||
    !job.id ||
    typeof job.enabled !== 'boolean' ||
    !nativeObject(job.schedule) ||
    !nativeObject(job.payload) ||
    !nativeObject(job.state)
  ) {
    throw new AutomationError('automation-native-response-invalid');
  }
  return job;
}

export function nativeAutomation(value: unknown): NativeAutomation {
  const job = observedAutomation(value) as NativeAutomation;
  if (typeof job.configRevision !== 'string' || !job.configRevision)
    throw new AutomationError('automation-native-response-invalid');
  return job;
}

/** bounded pagination includes retained disabled jobs; never interpret a bad response as empty. */
export async function listNativeAutomations(
  request: AutomationGateway,
  options: { requireComplete?: boolean } = {},
): Promise<NativeAutomation[]> {
  if (options.requireComplete && !isOperatorAutomationGateway(request))
    throw new AutomationError('automation-inspection-incomplete');
  const before = options.requireComplete ? await request('cron.status', {}) : undefined;
  const jobs: NativeAutomation[] = [];
  let total: number | undefined;
  for (let offset = 0; offset < 10_000; offset += 200) {
    const page = await request('cron.list', {
      includeDisabled: true,
      limit: 200,
      offset,
      includeDeliveryPreviews: false,
    });
    if (
      !nativeObject(page) ||
      !Array.isArray(page.jobs) ||
      page.jobs.length > 200 ||
      typeof page.hasMore !== 'boolean'
    ) {
      throw new AutomationError('automation-native-response-invalid');
    }
    if (
      (page.offset !== undefined && page.offset !== offset) ||
      (page.limit !== undefined && page.limit !== 200) ||
      (page.total !== undefined &&
        (!Number.isSafeInteger(page.total) ||
          Number(page.total) < 0 ||
          (total !== undefined && page.total !== total))) ||
      (page.nextOffset !== undefined &&
        page.nextOffset !== (page.hasMore ? offset + page.jobs.length : null))
    )
      throw new AutomationError('automation-native-snapshot-diverged');
    if (page.total !== undefined) total = Number(page.total);
    jobs.push(...page.jobs.map(nativeAutomation));
    if (total !== undefined && (page.hasMore ? jobs.length >= total : jobs.length !== total))
      throw new AutomationError('automation-native-snapshot-diverged');
    if (!page.hasMore) {
      if (new Set(jobs.map(({ id }) => id)).size !== jobs.length) {
        throw new AutomationError('automation-native-snapshot-diverged');
      }
      if (options.requireComplete) {
        // native status counts all retained jobs, independently of list visibility filters.
        const after = await request('cron.status', {});
        if (
          !Number.isSafeInteger(before?.jobs) ||
          before?.jobs !== jobs.length ||
          after.jobs !== before.jobs
        )
          throw new AutomationError('automation-inspection-incomplete');
      }
      return jobs;
    }
    if (page.jobs.length !== 200) throw new AutomationError('automation-native-snapshot-diverged');
  }
  throw new AutomationError('automation-native-list-limit');
}
