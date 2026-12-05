import codexIssueNotice from './codex-issue-notice.ts';
import issuePickupReport from './issue-pickup-report.ts';
import workflowFailure from './tasks/workflow-failure.ts';

/** preserve a thrown failure and format it without reading tracking state again. */
export default class IssuePickupFailure extends Error {
  readonly code: string;
  readonly failure;
  readonly automationId?: string;

  constructor(
    error: unknown,
    context: { debug?: boolean; automationId?: string; scan?: boolean } = {},
  ) {
    const failure = workflowFailure(error, 'issue-pickup-observation-unavailable');
    super(error instanceof Error ? error.message : failure.code, { cause: error });
    this.code =
      error &&
      typeof error === 'object' &&
      'code' in error &&
      (error.code === 'EPERM' || error.code === 'EACCES')
        ? error.code
        : failure.code;
    this.automationId = context.automationId;
    this.failure = {
      status: 'error' as const,
      ...failure,
      ...(context.scan
        ? {
            response: codexIssueNotice({
              event: 'failure',
              scan: 'Issue pickup',
              changed: true,
              ...failure,
            }).message,
            notify: true,
          }
        : issuePickupReport({
            outcome: { status: 'failed', ...failure },
            debug: context.debug,
          })),
      instructions:
        'Reproduce response unchanged as the failure report. Preserve the original error and pending work; reconcile any existing assignment attempt instead of repeating its write.',
    };
  }
}
