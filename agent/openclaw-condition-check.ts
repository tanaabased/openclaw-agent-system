import DiscoveryBudget, { DiscoveryPaused } from './discovery-budget.ts';
import workflowNotice from './workflow-notice.ts';
import workflowFailure from './tasks/workflow-failure.ts';

/** reserve ten seconds of the host's thirty-second gate for preparation and final commits. */
export default async function openClawConditionCheck<T>(
  check: (budget: DiscoveryBudget) => Promise<T>,
  signal?: AbortSignal,
  budget = new DiscoveryBudget(20_000, signal),
  scan: 'Issue assignments' | 'Review requests' = 'Issue assignments',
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
    return {
      ...(!signal?.aborted && {
        notice: workflowNotice({
          event: 'failure',
          scan,
          changed: true,
          code,
          providerDiagnostic: failure.providerDiagnostic,
          ...(failure.origin && {
            facts: [
              {
                label: 'Lock diagnostic',
                value: [
                  failure.contention?.operation,
                  failure.origin.reason,
                  `${failure.origin.elapsedMs} ms elapsed`,
                  failure.origin.budgetMs !== undefined && `${failure.origin.budgetMs} ms budget`,
                  `holder: ${failure.contention?.holderOperation ?? 'unknown'}`,
                ]
                  .filter(Boolean)
                  .join(' · '),
              },
            ],
          }),
        }),
      }),
      status: 'ready' as const,
      outcome: 'failed' as const,
      changed: true,
      more: true,
      code,
      diagnostic: {
        phase: budget.operation,
        elapsedMs: Math.max(0, budget.clock() - started),
        reason,
        ...(failure.origin && { origin: failure.origin }),
        ...(failure.contention && { contention: failure.contention }),
        ...(failure.providerDiagnostic ? { providerDiagnostic: failure.providerDiagnostic } : {}),
      },
    };
  }
}
