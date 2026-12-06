import type { GitHubCanonicalWorkItem } from '../../../channels/github/provider/work-item.ts';

// Only unfinished discovery reads survive a poll. Effect owners still revalidate live.
type DiscoveryContext = { credential: object; baseline: number; generation?: string };
type Position = {
  page: number;
  offsets: Map<string, number>;
  partialItems: Map<number, Map<string, GitHubCanonicalWorkItem>>;
  context?: DiscoveryContext;
};
const positions = new WeakMap<object, Map<string, Position>>();

export function reviewReadOrder(
  owner: object,
  scope: string,
  lane: 'check' | 'scan' | 'next',
  context?: DiscoveryContext,
) {
  let scopes = positions.get(owner);
  if (!scopes) positions.set(owner, (scopes = new Map()));
  const key = JSON.stringify([scope, lane]);
  let position = scopes.get(key);
  if (
    !position ||
    position.context?.credential !== context?.credential ||
    position.context?.baseline !== context?.baseline ||
    position.context?.generation !== context?.generation
  ) {
    position = { page: 1, offsets: new Map(), partialItems: new Map(), context };
    scopes.set(key, position);
  }
  return position;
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
