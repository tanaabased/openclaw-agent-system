import { sql } from 'drizzle-orm';
import { index, integer, primaryKey, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';

import type { AutomationReportRecord } from '../automations/automation-report-store.ts';
import type { RegistrationPayload } from './automation-rows.ts';
import type { ThreadRecord } from '../automations/automation-threads.ts';
import type { Ledger as CodexAutomationLedger } from '../automations/codex-automation-snapshot.ts';
import type { PickupEnrollment } from '../issue-pickup-enrollment.ts';
import type { NotificationResetRecord } from '../notification-reset-state.ts';
import type { ImplementationEntry } from '../tasks/implementation/implementation-entry-state.ts';
import type { NativeRetirementEntry } from '../tasks/retirement/native-retirement.ts';
import type { StoredPathProjection } from '../../paths/projection-store.ts';
import type { IntakeRecord, IntakeState } from '../../channels/github/intake/record-store.ts';
import type { OpenClawDispatchRecord } from '../tasks/dispatch/openclaw-dispatch-state.ts';
import type { DispatchRecord, DispatchState } from '../tasks/dispatch/codex-dispatch-state.ts';
import type { ReplyDraft } from '../tasks/feedback/reply-store.ts';

/** Keep each workflow's existing scope, logical id and validated record value. */
function recordColumns<Value>() {
  return {
    scope: text().notNull(),
    id: text().notNull(),
    value: text({ mode: 'json' }).$type<Value>().notNull(),
  };
}

export const intakeRecords = sqliteTable(
  'intake_records',
  recordColumns<IntakeRecord>(),
  (table) => [primaryKey({ columns: [table.scope, table.id] })],
);
export const dispatchRecords = sqliteTable(
  'dispatch_records',
  recordColumns<DispatchRecord | OpenClawDispatchRecord>(),
  (table) => [primaryKey({ columns: [table.scope, table.id] })],
);
export const replyDrafts = sqliteTable('reply_drafts', recordColumns<ReplyDraft>(), (table) => [
  primaryKey({ columns: [table.scope, table.id] }),
]);

function scopedState<Value>(name: string) {
  return sqliteTable(
    name,
    {
      scope: text().notNull(),
      value: text({ mode: 'json' }).$type<Value>().notNull(),
    },
    (table) => [primaryKey({ columns: [table.scope] })],
  );
}

export const intakeState = scopedState<Omit<IntakeState, 'records'>>('intake_state');
export const dispatchState =
  scopedState<Omit<DispatchState, 'records' | 'isolatedRecords'>>('dispatch_state');
export const notificationResets = scopedState<NotificationResetRecord>('notification_resets');
export const githubIdentityPins = sqliteTable(
  'github_identity_pins',
  {
    scope: text().notNull(),
    id: text().notNull(),
    nodeId: text('node_id').notNull(),
    login: text().notNull(),
    type: text().notNull(),
  },
  (t) => [primaryKey({ columns: [t.scope, t.id] })],
);
export const directEntries = sqliteTable(
  'direct_entries',
  {
    ...recordColumns<ImplementationEntry | NativeRetirementEntry>(),
    kind: text({ enum: ['implementation', 'native-retirement'] }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.scope, t.kind, t.id] })],
);
export const pickupEnrollments = sqliteTable(
  'pickup_enrollments',
  {
    runtime: text({ enum: ['openclaw', 'codex'] }).notNull(),
    scope: text().notNull(),
    value: text({ mode: 'json' }).$type<PickupEnrollment>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.runtime, t.scope] })],
);
export const automationRegistrations = sqliteTable(
  'automation_registrations',
  {
    ...recordColumns<RegistrationPayload>(),
    nativeId: text('native_id'),
    removed: integer({ mode: 'boolean' }).notNull(),
    retiredAtMs: integer('retired_at_ms'),
    generation: integer(),
    anchorMs: real('anchor_ms'),
    pendingKind: text('pending_kind', { enum: ['create', 'update'] }),
  },
  (t) => [
    primaryKey({ columns: [t.scope, t.id] }),
    index('automation_registrations_native').on(t.scope, t.nativeId),
  ],
);
export const automationState =
  scopedState<Omit<CodexAutomationLedger, 'records'>>('automation_state');
export const automationThreads = sqliteTable(
  'automation_threads',
  {
    ...recordColumns<Pick<ThreadRecord, 'settingsUpdate'>>(),
    nativeId: text('native_id'),
    generation: text(),
    retiredId: text('retired_id'),
    phase: text().$type<ThreadRecord['phase']>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.scope, t.id] })],
);
export const automationReports = sqliteTable(
  'automation_reports',
  {
    executionId: text('execution_id').notNull(),
    state: text().$type<AutomationReportRecord['state']>().notNull(),
    completedAt: text('completed_at'),
    automationId: text('automation_id').notNull(),
    startedAt: text('started_at').notNull(),
    outcome: text().$type<AutomationReportRecord['input']['outcome']>().notNull(),
    value: text({ mode: 'json' })
      .$type<
        Omit<AutomationReportRecord, 'state' | 'completedAt' | 'input'> & {
          input: Omit<AutomationReportRecord['input'], 'id' | 'startedAt' | 'outcome'>;
        }
      >()
      .notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.executionId] }),
    index('automation_reports_recovery')
      .on(table.executionId)
      .where(sql`not (${table.state} in ('delivered', 'failed')) or ${table.completedAt} is null`),
    index('automation_reports_expiry')
      .on(sql`coalesce(julianday(${table.completedAt}), 0)`)
      .where(sql`${table.state} in ('delivered', 'failed')`),
  ],
);
export const pathProjections = scopedState<StoredPathProjection>('path_projections');
