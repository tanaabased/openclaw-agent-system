import type { GitHubCanonicalWorkItem } from '../../../channels/github/provider/work-item.ts';
import type { ReviewCI } from '../../../channels/github/provider/review-ci.ts';
import type { ConnectedGitHubAccountClient } from '../../../core/github-account-client.ts';
import { openClawCoordinatorDiscoveryMs } from '../../discovery-budget.ts';

// Keep discovery progress and recent CI evidence in memory. Effect owners revalidate live.
type DiscoveryContext = {
  credential: object;
  fingerprint?: string;
  baseline?: number;
  generation?: string;
};
type Position = {
  page: number;
  offsets: Map<string, number>;
  partialItems: Map<number, Map<string, GitHubCanonicalWorkItem>>;
  context?: DiscoveryContext;
  work?: ReviewWorkReads;
};
const positions = new WeakMap<object, Map<string, Position>>();

export function reviewReadOrder(
  owner: object,
  scope: string,
  lane: 'check' | 'scan' | 'next' | 'work',
  context?: DiscoveryContext,
) {
  let scopes = positions.get(owner);
  if (!scopes) positions.set(owner, (scopes = new Map()));
  const key = JSON.stringify([scope, lane]);
  let position = scopes.get(key);
  if (
    !position ||
    position.context?.credential !== context?.credential ||
    position.context?.fingerprint !== context?.fingerprint ||
    position.context?.baseline !== context?.baseline ||
    position.context?.generation !== context?.generation
  ) {
    position = {
      page: 1,
      offsets: new Map(),
      partialItems: new Map(),
      context,
    };
    scopes.set(key, position);
  }
  return position;
}

export function reviewWorkReads(
  owner: object,
  scope: string,
  account: ConnectedGitHubAccountClient,
  generation?: string,
) {
  const position = reviewReadOrder(owner, scope, 'work', {
    credential: account.observationScope ?? account,
    fingerprint: account.credentialFingerprint,
    generation,
  });
  return (position.work ??= new ReviewWorkReads());
}

class ReviewWorkReads {
  readonly #deferred = new Map<string, { operation: string; woke: boolean }>();
  readonly #ci = new Map<string, { key: string; at: number; value?: ReviewCI }>();

  *prioritize<T>(
    values: readonly T[],
    id: (value: T) => string,
    budget: { remaining: number },
    order: Position,
  ) {
    const byId = new Map(values.map((value) => [id(value), value]));
    for (const key of [...this.#deferred.keys()]) {
      if (budget.remaining <= 500) return;
      const value = byId.get(key);
      if (value !== undefined) yield value;
      byId.delete(key);
    }
    yield* rotateReviewReads([...byId.values()], budget, order, 'ci');
  }

  defer(id: string, operation: string, attempted: boolean): boolean {
    const prior = this.#deferred.get(id);
    // an unvisited PR has not supplied any new evidence about its unfinished operation.
    const same = prior && (!attempted || prior.operation === operation);
    const wake = !!same && !prior.woke;
    if (attempted) this.#deferred.delete(id);
    this.#deferred.set(id, {
      operation: same ? prior.operation : operation,
      woke: wake || !!(same && prior.woke),
    });
    return wake;
  }

  complete(id: string, operation?: string) {
    if (!operation || this.#deferred.get(id)?.operation === operation) this.#deferred.delete(id);
  }

  prune(ids: ReadonlySet<string>) {
    for (const id of this.#deferred.keys()) if (!ids.has(id)) this.#deferred.delete(id);
    for (const id of this.#ci.keys()) if (!ids.has(id)) this.#ci.delete(id);
  }

  readCI(id: string, reuse: boolean, now = Date.now) {
    return async (key: string, read: () => Promise<ReviewCI>) => {
      const saved = this.#ci.get(id);
      const at = now();
      if (
        reuse &&
        saved?.value &&
        saved.key === key &&
        at >= saved.at &&
        at - saved.at < openClawCoordinatorDiscoveryMs
      )
        return saved.value;
      const observation: { key: string; at: number; value?: ReviewCI } = { key, at };
      this.#ci.set(id, observation);
      const value = await read();
      // a concurrent read has its own slot and cannot be overwritten by this completion.
      observation.at = now();
      observation.value = structuredClone(value);
      return value;
    };
  }
}

export function* rotateReviewReads<T>(
  values: readonly T[],
  budget: { remaining: number } | undefined,
  position: Position | undefined,
  queue: string,
) {
  const origin = (position?.offsets.get(queue) ?? 0) % (values.length || 1);
  for (let offset = 0; offset < values.length; offset++) {
    // a half-budget slice needs more than 250 ms to start a read.
    if (budget && budget.remaining <= 500) break;
    const index = (origin + offset) % values.length;
    position?.offsets.set(queue, (index + 1) % values.length);
    yield values[index]!;
  }
}
