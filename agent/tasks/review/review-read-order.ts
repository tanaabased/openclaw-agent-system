// scheduling hints only: no task authority or retained provider facts live here.
type Position = { page: number; offsets: Map<string, number> };
const positions = new WeakMap<object, Map<string, Position>>();

export function reviewReadOrder(owner: object, scope: string, lane: 'check' | 'scan' | 'next') {
  let scopes = positions.get(owner);
  if (!scopes) positions.set(owner, (scopes = new Map()));
  const key = JSON.stringify([scope, lane]);
  let position = scopes.get(key);
  if (!position) scopes.set(key, (position = { page: 1, offsets: new Map() }));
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
