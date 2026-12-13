export const openClawCoordinatorDiscoveryMs = 60_000;

/** one occurrence owns its deadline; completed checkpoints outlive the request signal. */
export default class DiscoveryBudget {
  get operation() {
    return this.progress.operation;
  }
  set operation(value: string) {
    this.progress.operation = value;
  }
  completed = 0;
  readonly signal: AbortSignal;
  readonly deadline: number;
  constructor(
    readonly milliseconds = 20000,
    parent?: AbortSignal,
    readonly clock = Date.now,
    private readonly progress = { operation: 'discovery' },
  ) {
    this.deadline = clock() + milliseconds;
    this.signal = AbortSignal.any([AbortSignal.timeout(milliseconds), ...(parent ? [parent] : [])]);
  }
  get exhausted() {
    return this.signal.aborted || this.clock() >= this.deadline - 250;
  }
  get remaining() {
    return Math.max(0, this.deadline - this.clock());
  }
  itemAllowance(count: number) {
    // A stalled item should leave another a turn; don't shrink every successive read.
    return count > 1 ? this.remaining / 2 : this.remaining;
  }
  discovery(followUpDue: boolean) {
    // Even an idle scan must checkpoint and assemble its result before the parent expires.
    const reserve = followUpDue ? this.milliseconds / 4 : Math.min(1000, this.milliseconds / 20);
    return this.fork(this.remaining - reserve);
  }
  fork(milliseconds: number) {
    return new DiscoveryBudget(
      Math.max(0, Math.floor(Math.min(milliseconds, this.remaining))),
      this.signal,
      this.clock,
      this.progress,
    );
  }
  check() {
    if (this.exhausted) throw new DiscoveryPaused();
  }
  async read<T>(operation: string, read: () => Promise<T>) {
    this.operation = operation;
    const remainingMs = this.remaining;
    let started = false;
    const paused = () => new DiscoveryPaused({ operation, remainingMs, started });
    if (this.exhausted) throw paused();
    // race reads only: checkpoint/effect commits must stay awaited by their owner.
    return new Promise<T>((resolve, reject) => {
      const abort = () => reject(paused());
      this.signal.addEventListener('abort', abort, { once: true });
      Promise.resolve()
        .then(() => {
          if (this.exhausted) throw paused();
          started = true;
          return read();
        })
        .then(resolve, reject)
        .finally(() => this.signal.removeEventListener('abort', abort));
    });
  }
}

export class DiscoveryPaused extends Error {
  constructor(readonly read?: { operation: string; remainingMs: number; started: boolean }) {
    super('discovery-budget-exhausted');
  }
}
