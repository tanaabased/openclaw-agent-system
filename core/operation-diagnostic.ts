/** Portable origin evidence. Producers use fixed labels, never exception messages or paths. */
export interface OperationDiagnostic<Source extends string, Reason extends string> {
  readonly source: Source;
  readonly reason: Reason;
  readonly elapsedMs: number;
  readonly budgetMs?: number;
}
