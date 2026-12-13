import { resetValue, resourceValue } from './storage/recovery-rows.ts';
import withWorkflowLock from './storage/workflow-lock.ts';
import { AsyncLocalStorage } from 'node:async_hooks';

import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';

import type { BoundStorage } from './storage/storage-lifecycle.ts';
import nodeErrorCode from '../utils/node-error-code.ts';

const maximumBytes = 32 * 1024 * 1024;
const text = Type.String({ minLength: 1, maxLength: 4096 });
const resource = Type.Object({
  id: text,
  kind: Type.Union([
    Type.Literal('chat'),
    Type.Literal('coordinator'),
    Type.Literal('pull-request'),
    Type.Literal('worktree'),
  ]),
  description: text,
  identity: Type.String({ minLength: 1, maxLength: 65536 }),
  custody: Type.Optional(Type.String({ minLength: 1, maxLength: 65536 })),
  details: Type.Array(Type.String({ maxLength: 16000 }), { maxItems: 1000 }),
  state: Type.Union([
    Type.Literal('pending'),
    Type.Literal('attempted'),
    Type.Literal('done'),
    Type.Literal('preserved'),
  ]),
});
export const notificationResetSchema = Type.Object(
  {
    version: Type.Literal(1),
    id: text,
    runtime: Type.Union([Type.Literal('codex'), Type.Literal('openclaw')]),
    agentId: text,
    workspace: text,
    scope: text,
    purge: Type.Boolean(),
    fresh: Type.Optional(Type.Boolean()),
    warnings: Type.Optional(Type.Array(text)),
    createdAt: Type.Integer({ minimum: 0 }),
    phase: Type.Union([
      Type.Literal('pause'),
      Type.Literal('drain'),
      Type.Literal('clear'),
      Type.Literal('purge'),
      Type.Literal('baseline'),
      Type.Literal('restore'),
      Type.Literal('coordinator'),
    ]),
    automation: Type.String({ minLength: 1, maxLength: 128000 }),
    coordinatorReplaced: Type.Optional(Type.Boolean()),
    pickup: Type.Optional(
      Type.Object(
        {
          automation: Type.String({ minLength: 1, maxLength: 128000 }),
          pauseAttempted: Type.Optional(Type.Boolean()),
          coordinatorArchiveAttempted: Type.Optional(Type.Boolean()),
          coordinatorUpdateAttempted: Type.Optional(Type.Boolean()),
          coordinatorReplaced: Type.Optional(Type.Boolean()),
        },
        { additionalProperties: false },
      ),
    ),
    inventory: Type.String({ minLength: 1, maxLength: 12 * 1024 * 1024 }),
    resources: Type.Array(resource, { maxItems: 3000 }),
    coordinatorArchiveAttempted: Type.Optional(Type.Boolean()),
    coordinatorUpdateAttempted: Type.Optional(Type.Boolean()),
    baselineAt: Type.Optional(Type.Integer({ minimum: 0 })),
    pauseAttempted: Type.Optional(Type.Boolean()),
    nativeRequest: Type.Optional(Type.String({ maxLength: 128000 })),
  },
  { additionalProperties: false },
);
export type NotificationResetRecord = Static<typeof notificationResetSchema>;
export type NotificationResetResource = Static<typeof resource>;

const access = new AsyncLocalStorage<string>();

export function ownsNotificationReset(scope: string, storage: BoundStorage['agent']) {
  return access.getStore() === storage.workflowLockPath('notification-reset', scope);
}

/** only the reset owner may write managed state while its recovery record exists. */
export async function assertNotificationManagement(
  scope: string,
  storage: BoundStorage['agent'],
): Promise<void> {
  const store = new NotificationResetStore(scope, storage);
  if (!ownsNotificationReset(scope, storage) && (await store.read()))
    throw Object.assign(new Error('notification-reset-in-progress'), {
      code: 'notification-reset-in-progress',
    });
}

export default class NotificationResetStore {
  constructor(
    readonly scope: string,
    private readonly storage: BoundStorage['agent'],
  ) {}
  private async readSaved(): Promise<unknown> {
    const rows = await this.storage
      .read({
        notificationResets: { scope: this.scope },
        notificationResetResources: { scope: this.scope },
      })
      .catch((error: unknown) => {
        if (nodeErrorCode(error) !== 'ENOENT') throw error;
        return { notificationResets: [], notificationResetResources: [] };
      });
    const [header] = rows.notificationResets;
    return header && resetValue(header, rows.notificationResetResources.map(resourceValue));
  }
  async read(): Promise<NotificationResetRecord | undefined> {
    const record = await this.readSaved();
    if (record === undefined) return;
    if (!Value.Check(notificationResetSchema, record) || record.scope !== this.scope)
      throw new Error('notification-reset-state-invalid');
    return record;
  }
  // Applying the preview verifies its fingerprint again under the reset and dispatch locks.
  async inspect<T>(run: (record?: NotificationResetRecord) => Promise<T>) {
    return run(await this.read());
  }
  async inventoryCheckpoint() {
    const [intake, dispatch] = await Promise.all([
      this.storage.readIntake(this.scope),
      this.storage.readDispatch(this.scope),
    ]);
    return { intake, records: dispatch?.records ?? [] };
  }
  async exclusive<T>(
    run: (
      record: NotificationResetRecord | undefined,
      save: (
        record: NotificationResetRecord,
        checkpoint?: Awaited<ReturnType<NotificationResetStore['inventoryCheckpoint']>>,
      ) => Promise<void>,
      remove: () => Promise<void>,
    ) => Promise<T>,
  ): Promise<T> {
    const path = this.storage.workflowLockPath('notification-reset', this.scope);
    return withWorkflowLock(path, 'notification reset', (lock) =>
      access.run(path, async () =>
        run(
          await this.read(),
          async (record, checkpoint) => {
            lock.assertHeld();
            if (!Value.Check(notificationResetSchema, record) || record.scope !== this.scope)
              throw new Error('notification-reset-state-invalid');
            const contents = JSON.stringify(record);
            if (Buffer.byteLength(contents) > maximumBytes)
              throw new Error('The notification reset exceeds its size limit.');
            if (checkpoint) return this.storage.beginNotificationReset(record, checkpoint);
            await this.storage.saveNotificationReset(record);
          },
          async () => {
            lock.assertHeld();
            await this.storage.write([
              { table: 'notificationResets', action: 'remove', key: { scope: this.scope } },
            ]);
          },
        ),
      ),
    );
  }
}
