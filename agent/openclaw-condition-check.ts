import DiscoveryBudget, { DiscoveryPaused } from './discovery-budget.ts';
import workflowNotice from './workflow-notice.ts';
import workflowFailure from './tasks/workflow-failure.ts';

/** reserve ten seconds of the host's thirty-second gate for preparation and final commits. */
export default async function openClawConditionCheck<T>(
  check: (budget: DiscoveryBudget) => Promise<T>,
  signal?: AbortSignal,
  budget = new DiscoveryBudget(20_000, signal),
  scan: 'Issue assignments' | 'Review requests' = 'Issue assignments',
  logFailure?: (diagnostic: {
    phase: string;
    reason: string;
    elapsedMs: number;
    code: string;
  }) => void,
) {
  const started = budget.clock();
  try {
    return await check(budget);
  } catch (error) {
    const failure = workflowFailure(error, 'dispatch-check-unexpected-error');
    const reason = signal?.aborted
      ? 'caller-aborted'
      : error instanceof DiscoveryPaused
        ? 'discovery-budget-exhausted'
        : error instanceof Error && error.name === 'TimeoutError'
          ? 'operation-timeout'
          : error instanceof Error && error.name === 'TypeError'
            ? 'type-error'
            : error instanceof Error && error.name === 'SyntaxError'
              ? 'syntax-error'
              : failure.code;
    const code =
      reason === 'discovery-budget-exhausted' ? 'dispatch-check-budget-exhausted' : failure.code;
    const phase = /^[a-z][a-z0-9-]{0,79}$/.test(budget.operation) ? budget.operation : 'unknown';
    const elapsedMs = Math.max(0, budget.clock() - started);
    logFailure?.({ phase, reason, elapsedMs, code });
    return {
      ...(!signal?.aborted && {
        notice: workflowNotice({
          event: 'failure',
          scan,
          changed: true,
          code,
          providerDiagnostic: failure.providerDiagnostic,
          origin: failure.origin,
          contention: failure.contention,
          facts: [
            { label: 'Scan diagnostic', value: `${phase} · ${reason} · ${elapsedMs} ms elapsed` },
          ],
        }),
      }),
      status: 'ready' as const,
      outcome: 'failed' as const,
      changed: true,
      more: true,
      code,
      diagnostic: {
        phase,
        elapsedMs,
        reason,
        ...(failure.origin && { origin: failure.origin }),
        ...(failure.contention && { contention: failure.contention }),
        ...(failure.providerDiagnostic ? { providerDiagnostic: failure.providerDiagnostic } : {}),
      },
    };
  }
}
