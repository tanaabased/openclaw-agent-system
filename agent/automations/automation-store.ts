import { reviewBaselineSchema } from './review-baseline.ts';
import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';

import { automationHash } from '../automation-hash.ts';
import { AutomationError } from './automation-errors.ts';
import automationLedgerStorage, { withRegistrationThread } from '../storage/automation-backend.ts';
import type { BoundStorage } from '../storage/storage-lifecycle.ts';

export { automationHash } from '../automation-hash.ts';

const hashSchema = Type.String({ pattern: '^[a-f0-9]{64}$' });
const installedCommand = Type.Object({
  hash: hashSchema,
  reportSessionKey: Type.Optional(Type.String({ minLength: 1 })),
  timeoutSeconds: Type.Integer({ minimum: 1 }),
  run: Type.Union([
    Type.Object({
      kind: Type.Literal('exec'),
      executable: Type.String(),
      args: Type.Array(Type.String()),
    }),
    Type.Object({
      kind: Type.Literal('shell'),
      shell: Type.Union([Type.Literal('sh'), Type.Literal('bash'), Type.Literal('zsh')]),
      script: Type.String(),
    }),
  ]),
});
const recordSchema = Type.Object(
  {
    id: Type.String({ pattern: '^[a-z0-9]+(?:-[a-z0-9]+)*$' }),
    marker: Type.String(),
    nativeId: Type.Optional(Type.String()),
    hash: hashSchema,
    installedCommand: Type.Optional(installedCommand),
    installedPrompt: Type.Optional(Type.Object({ hash: hashSchema, text: Type.String() })),
    nativeHash: Type.Optional(hashSchema),
    projectionTimezone: Type.Optional(Type.String({ minLength: 1 })),
    triggerHash: hashSchema,
    generation: Type.Integer({ minimum: 1 }),
    anchorMs: Type.Number(),
    removed: Type.Boolean(),
    reviewBaseline: Type.Optional(reviewBaselineSchema),
    retired: Type.Optional(
      Type.Object(
        {
          atMs: Type.Integer({ minimum: 0, maximum: 8.64e15 }),
          reason: Type.Literal('native-job-absent'),
        },
        { additionalProperties: false },
      ),
    ),
    completion: Type.Optional(Type.String()),
    pending: Type.Optional(
      Type.Object(
        {
          kind: Type.Union([Type.Literal('create'), Type.Literal('update')]),
          nativeHash: hashSchema,
          outputLimitOnly: Type.Optional(Type.Literal(true)),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
const ledgerSchema = Type.Object(
  {
    version: Type.Literal(1),
    scope: hashSchema,
    records: Type.Array(recordSchema),
  },
  { additionalProperties: false },
);
export function isOpenClawLedger(value: unknown): value is AutomationLedger {
  return Value.Check(ledgerSchema, value);
}

export type AutomationRecord = Static<typeof recordSchema>;
export type AutomationLedger = Static<typeof ledgerSchema>;

/** non-secret ownership state, separate from native scheduler storage and repository content. */
export default class AutomationStore {
  private readonly snapshots = new WeakMap<AutomationLedger, AutomationLedger>();
  readonly scope: string;
  readonly storage: ReturnType<typeof automationLedgerStorage>;
  constructor(
    options: { profile: string; agentId: string; workspaceDir: string },
    readonly agentStorage: BoundStorage['agent'],
  ) {
    this.scope = automationHash({
      runtime: 'openclaw',
      profile: options.profile,
      agentId: options.agentId,
      workspaceDir: options.workspaceDir,
    });
    this.storage = automationLedgerStorage('openclaw', this.scope, agentStorage);
  }
  marker(id: string): string {
    return `agent-system:${this.scope}:${id}`;
  }
  async read(): Promise<AutomationLedger> {
    const ledger = await this.readSelected();
    this.snapshots.set(ledger, structuredClone(ledger));
    return ledger;
  }
  async recordsForNativeId(id: string) {
    return (await this.readSelected(id)).records;
  }
  async updateReviewBaseline(
    expected: AutomationRecord,
    baseline: NonNullable<AutomationRecord['reviewBaseline']>,
  ) {
    const before: AutomationLedger = { version: 1, scope: this.scope, records: [expected] };
    const next = { ...before, records: [{ ...expected, reviewBaseline: baseline }] };
    if (!Value.Check(ledgerSchema, next)) throw new AutomationError('automation-ownership-invalid');
    await this.storage.write(next, before);
  }
  async record(id: string) {
    return (await this.readSelected({ id })).records[0];
  }
  private async readSelected(selector?: string | { id: string }): Promise<AutomationLedger> {
    try {
      const stored = await this.storage.read(selector);
      const parsed = stored === undefined ? { version: 1, scope: this.scope, records: [] } : stored;
      if (
        !Value.Check(ledgerSchema, parsed) ||
        parsed.scope !== this.scope ||
        new Set(parsed.records.map(({ id }) => id)).size !== parsed.records.length ||
        parsed.records.some(
          (record) =>
            record.marker !== this.marker(record.id) ||
            (record.retired && (!record.removed || record.pending || !record.nativeId)),
        )
      ) {
        throw new Error('invalid ledger');
      }
      return parsed;
    } catch {
      throw new AutomationError('automation-ownership-invalid');
    }
  }
  async write(ledger: AutomationLedger): Promise<void> {
    if (
      !Value.Check(ledgerSchema, ledger) ||
      ledger.scope !== this.scope ||
      ledger.records.some(
        (record) => record.retired && (!record.removed || record.pending || !record.nativeId),
      )
    ) {
      throw new AutomationError('automation-ownership-invalid');
    }
    const expected = this.snapshots.get(ledger) ?? { version: 1, scope: this.scope, records: [] };
    await this.storage.write(ledger, expected);
    this.snapshots.set(ledger, JSON.parse(JSON.stringify(ledger)));
  }
  async withLock<T>(keys: string[], run: () => Promise<T>): Promise<T> {
    return keys.length ? withRegistrationThread(this.agentStorage, this.scope, run, keys) : run();
  }
}
