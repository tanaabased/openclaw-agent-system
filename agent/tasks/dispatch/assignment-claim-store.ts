import { isDeepStrictEqual } from 'node:util';
import withWorkflowLock from '../../storage/workflow-lock.ts';
import { randomInt, randomUUID } from 'node:crypto';

import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';

import {
  instanceIdPattern,
  instanceNamePattern,
  normalizeInstanceName,
} from '../../../channels/github/provider/assignment-claim.ts';

const maximumBytes = 4 * 1024 * 1024;
const words = [
  [
    'amber',
    'brisk',
    'calm',
    'cedar',
    'cobalt',
    'copper',
    'coral',
    'crimson',
    'dapper',
    'dusk',
    'fern',
    'gentle',
    'golden',
    'granite',
    'indigo',
    'jade',
    'jolly',
    'lunar',
    'maple',
    'mellow',
    'moss',
    'nimble',
    'ochre',
    'olive',
    'quiet',
    'ruby',
    'silver',
    'solar',
    'spruce',
    'steady',
    'swift',
    'velvet',
  ],
  [
    'badger',
    'beaver',
    'bison',
    'bobcat',
    'crane',
    'dolphin',
    'falcon',
    'finch',
    'fox',
    'gecko',
    'heron',
    'ibis',
    'jay',
    'koala',
    'lemur',
    'lynx',
    'marten',
    'mink',
    'newt',
    'otter',
    'owl',
    'panda',
    'puffin',
    'quail',
    'raven',
    'robin',
    'seal',
    'sparrow',
    'tern',
    'tiger',
    'whale',
    'wren',
  ],
];
const id = Type.String({ pattern: instanceIdPattern.source });
const text = Type.String({ minLength: 1, maxLength: 4096 });
const commentId = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
export const assignmentClaimSchema = Type.Object(
  {
    instanceId: id,
    firstPass: text,
    attempted: Type.Boolean(),
    commentId: Type.Optional(commentId),
    winnerId: Type.Optional(commentId),
    cleanupPending: Type.Optional(Type.Boolean()),
    cleaned: Type.Optional(Type.Boolean()),
    nativeReceipt: Type.Optional(text),
    automaticPostPending: Type.Optional(Type.Literal(true)),
    cleanupRunning: Type.Optional(Type.Literal(true)),
    manualPostPending: Type.Optional(Type.Literal(true)),
    acceptanceEditPending: Type.Optional(Type.Literal(true)),
    recovery: Type.Optional(
      Type.Object(
        { id: text, predecessorReceipt: text, successorReceipt: Type.Optional(text) },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
const schema = Type.Object(
  {
    version: Type.Literal(1),
    instanceId: id,
    displayName: Type.String({ pattern: instanceNamePattern.source, maxLength: 48 }),
    retiredInstanceIds: Type.Array(id, { uniqueItems: true }),
    claims: Type.Record(Type.String({ pattern: '^[a-f0-9]{64}$' }), assignmentClaimSchema),
  },
  { additionalProperties: false },
);

export type AssignmentClaimState = Static<typeof schema>;
export type AssignmentClaimRecord = Static<typeof assignmentClaimSchema>;

/** callers supply the runtime-owned private installation directory, never a manifest path. */
export default class AssignmentClaimStore {
  constructor(
    private readonly persistence: {
      lockPath: string;
      read(): Promise<AssignmentClaimState | undefined>;
      save(state: AssignmentClaimState, previous?: AssignmentClaimState): Promise<void>;
    },
  ) {}

  async exclusive<T>(
    operation: (
      state: AssignmentClaimState,
      save: () => Promise<void>,
      signal: AbortSignal,
    ) => Promise<T>,
    initialize = true,
  ): Promise<T> {
    return withWorkflowLock(this.persistence.lockPath, 'assignment claims', async (lock) => {
      const previous = await this.read();
      if (!previous && !initialize) throw new Error('instance-install-required');
      const state: AssignmentClaimState = previous ?? {
        version: 1,
        instanceId: randomUUID(),
        displayName: words.map((list) => list[randomInt(list.length)]).join('-'),
        retiredInstanceIds: [],
        claims: {},
      };
      let saved = previous ? structuredClone(previous) : undefined;
      const save = async () => {
        lock.assertHeld();
        if (!Value.Check(schema, state) || state.retiredInstanceIds.includes(state.instanceId))
          throw new Error('assignment-claim-state-invalid');
        if (Buffer.byteLength(JSON.stringify(state)) > maximumBytes)
          throw new Error('assignment claims exceed their size limit');
        await this.persistence.save(state, saved);
        saved = structuredClone(state);
      };
      if (!previous) await save();
      return operation(state, save, lock.signal);
    });
  }

  async assertClaimCurrent(expected: AssignmentClaimState, key: string) {
    const current = await this.read();
    if (!current || current.instanceId !== expected.instanceId || current.displayName !== expected.displayName ||
        !isDeepStrictEqual(current.claims[key], expected.claims[key]))
      throw new Error('claim-checkpoint-conflict');
  }

  /** SQLite compares the installation identity and each changed claim on every save. */
  async checkpoint<T>(run: (state: AssignmentClaimState, save: () => Promise<void>) => Promise<T>) {
    const state = await this.read();
    if (!state) throw new Error('claim-owner-required');
    let previous = structuredClone(state);
    return run(state, async () => {
      if (!Value.Check(schema, state) || Buffer.byteLength(JSON.stringify(state)) > maximumBytes)
        throw new Error('assignment-claim-state-invalid');
      await this.persistence.save(state, previous);
      previous = structuredClone(state);
    });
  }

  async identity() {
    const existing = await this.inspect();
    if (existing) return existing;
    return this.exclusive(async (state) => ({
      instanceId: state.instanceId,
      displayName: state.displayName,
    }));
  }

  /** inspection must never create an identity or repair private state. */
  async read() {
    const state = await this.persistence.read();
    if (state === undefined) return;
    if (!Value.Check(schema, state) || state.retiredInstanceIds.includes(state.instanceId))
      throw new Error('assignment-claim-state-invalid');
    return state;
  }

  async inspect() {
    const state = await this.read();
    return state && { instanceId: state.instanceId, displayName: state.displayName };
  }

  /** local dispatch must inspect existing claims without creating or mutating them. */
  async assertUnclaimed(key: string) {
    if (await this.hasClaim(key)) throw new Error('claim-disabled-pending');
  }

  async hasClaim(key: string) {
    return Boolean((await this.read())?.claims[key]);
  }

  rename(name: string) {
    const displayName = normalizeInstanceName(name);
    return this.exclusive(async (state, save) => {
      state.displayName = displayName;
      await save();
      return { instanceId: state.instanceId, displayName };
    }, false);
  }

  /** explicit rotation detaches old work; it never rewrites a claim or adopts copied receipts. */
  rotate(expectedInstanceId: string) {
    return this.exclusive(async (state, save) => {
      if (state.instanceId !== expectedInstanceId) throw new Error('instance-rotation-stale');
      state.retiredInstanceIds.push(state.instanceId);
      state.instanceId = randomUUID();
      await save();
      return { instanceId: state.instanceId, displayName: state.displayName };
    }, false);
  }
}
