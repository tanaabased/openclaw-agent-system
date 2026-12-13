import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';

import type { AutomationReportRecord } from '../automations/automation-report-store.ts';
import type { RegistrationPayload } from './automation-rows.ts';
import type { ThreadRecord } from '../automations/automation-threads.ts';
import type { Ledger as CodexAutomationLedger } from '../automations/codex-automation-snapshot.ts';
import type { PickupEnrollment } from '../issue-pickup-enrollment.ts';
import type {
  NotificationResetRecord,
  NotificationResetResource,
} from '../notification-reset-state.ts';
import type { ImplementationEntry } from '../tasks/implementation/implementation-entry-state.ts';
import type { NativeRetirementEntry } from '../tasks/retirement/native-retirement.ts';
import type { StoredPathProjection } from '../../paths/projection-store.ts';
import type { ReplyDraft } from '../tasks/feedback/reply-store.ts';

/** Keep each workflow's existing scope, logical id and validated record value. */
function recordColumns<Value>(id = 'id') {
  return {
    scope: text().notNull(),
    id: text(id).notNull(),
    data: text({ mode: 'json' }).$type<Value>().notNull(),
  };
}

// Checkout custody outlives notification resets; only the initiating operation releases it.
export const checkoutClaims = sqliteTable(
  'checkout_claims',
  {
    path: text('checkout_path').notNull(),
    owner: text('owner_key').notNull(),
    kind: text('operation_kind', { enum: ['prepare', 'remove'] }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.path] }),
    check('ck_checkout_claims_kind', sql`${t.kind} in ('prepare','remove')`),
  ],
);

export const replyDrafts = sqliteTable(
  'reply_drafts',
  {
    scope: text().notNull(),
    id: text().notNull(),
    turnId: text('turn_id').notNull(),
    inputId: text('input_id').notNull(),
    authorLogin: text('author_login').notNull(),
    authorNodeId: text('author_node_id').notNull(),
    ownerId: text('owner_id'),
    publication: text(),
    attempted: integer({ mode: 'boolean' }),
    receiptNodeId: text('receipt_node_id'),
    receiptDatabaseId: integer('receipt_database_id'),
    data: text({ mode: 'json' })
      .$type<
        Omit<
          ReplyDraft,
          | 'id'
          | 'turnId'
          | 'inputId'
          | 'authorLogin'
          | 'authorNodeId'
          | 'ownerId'
          | 'publication'
          | 'attempted'
          | 'receipt'
        >
      >()
      .notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.scope, table.id] }),
    index('idx_reply_drafts_input').on(table.scope, table.turnId, table.inputId),
    check(
      'ck_reply_drafts_receipt',
      sql`(${table.receiptNodeId} is null) = (${table.receiptDatabaseId} is null)`,
    ),
    check('ck_reply_drafts_attempted', sql`${table.attempted} in (0,1)`),
  ],
);

function scopedState<Value>(name: string) {
  return sqliteTable(
    name,
    {
      scope: text().notNull(),
      data: text({ mode: 'json' }).$type<Value>().notNull(),
    },
    (table) => [primaryKey({ columns: [table.scope] })],
  );
}

export const intakeRecords = sqliteTable(
  'intake_records',
  {
    scope: text().notNull(),
    id: text().notNull(),
    position: integer().notNull().default(0),
    data: text({ mode: 'json' }).$type<Record<string, unknown>>().notNull(),
    agentId: text('agent_id'),
    repositoryNodeId: text('repository_node_id'),
    issueNodeId: text('issue_node_id'),
    issueNumber: integer('issue_number'),
    assignmentNodeId: text('assignment_node_id'),
    observedAt: integer('observed_at'),
    admittedAt: integer('admitted_at'),
    status: text('status'),
  },
  (t) => [
    primaryKey({ columns: [t.scope, t.id] }),
    uniqueIndex('uq_intake_records_position').on(t.scope, t.position),
  ],
);
export const intakeState = sqliteTable(
  'intake_state',
  {
    scope: text().notNull(),
    data: text({ mode: 'json' }).$type<Record<string, unknown>>().notNull(),
    agentId: text('agent_id'),
    workspaceDir: text('workspace_dir'),
    baselineAt: integer('baseline_at'),
    checkpoint: integer('checkpoint_at'),
    lastAttemptAt: integer('last_attempt_at'),
    resetGeneration: text('reset_generation'),
  },
  (t) => [primaryKey({ columns: [t.scope] })],
);
export const dispatchRecords = sqliteTable(
  'dispatch_records',
  {
    writers: text({ mode: 'json' }).$type<Record<string, string>>(),
    scope: text().notNull(),
    id: text().notNull(),
    position: integer().notNull().default(0),
    data: text({ mode: 'json' }).$type<Record<string, unknown>>().notNull(),
    issueKey: text('issue_key'),
    worktree: text('worktree_path'),
    requestKey: text('request_key'),
    receiptThreadId: text('receipt_thread_id'),
    intakeId: text('intake_id'),
    sourceThreadId: text('source_thread_id'),
    threadId: text('thread_id'),
    createdAt: integer('created_at'),
    dispatchedAt: integer('dispatched_at'),
    lifecycleCheckedAt: integer('lifecycle_checked_at'),
    retryAfter: integer('retry_at'),
    retirementReason: text('retirement_reason'),
    retirementAt: integer('retirement_at'),
    retirementEligibleAt: integer('retirement_eligible_at'),
  },
  (t) => [
    primaryKey({ columns: [t.scope, t.id] }),
    uniqueIndex('uq_dispatch_records_position').on(t.scope, t.position),
    index('idx_dispatch_records_thread').on(t.scope, t.threadId),
    index('idx_dispatch_records_issue').on(t.scope, t.issueKey),
    index('idx_dispatch_records_worktree').on(t.scope, t.worktree),
    index('idx_dispatch_records_request').on(t.scope, t.requestKey),
    index('idx_dispatch_records_receipt').on(t.scope, t.receiptThreadId),
  ],
);
export const publicationDestinations = sqliteTable(
  'publication_claims',
  {
    destination: text('destination_key').notNull(),
    attempt: text('attempt_id').notNull(),
    owner: text('owner_key').notNull(),
  },
  (t) => [primaryKey({ columns: [t.destination] })],
);

export const dispatchState = sqliteTable(
  'dispatch_state',
  {
    writers: text({ mode: 'json' }).$type<Record<string, string>>(),
    scope: text().notNull(),
    data: text({ mode: 'json' }).$type<Record<string, unknown>>().notNull(),
    resetGeneration: text('reset_generation'),
    discoveryCycleAt: integer('discovery_cycle_at'),
    discoveryCheckedAt: integer('discovery_checked_at'),
    intakeHealth: text('intake_health'),
  },
  (t) => [primaryKey({ columns: [t.scope] })],
);
export const notificationResets = sqliteTable(
  'notification_resets',
  {
    scope: text().notNull(),
    resetId: text('reset_id').notNull(),
    runtime: text({ enum: ['codex', 'openclaw'] }).notNull(),
    agentId: text('agent_id').notNull(),
    workspace: text('workspace_dir').notNull(),
    phase: text().$type<NotificationResetRecord['phase']>().notNull(),
    purge: integer({ mode: 'boolean' }).notNull(),
    fresh: integer({ mode: 'boolean' }),
    createdAt: integer('created_at').notNull(),
    baselineAt: integer('baseline_at'),
    data: text({ mode: 'json' })
      .$type<
        Omit<
          NotificationResetRecord,
          | 'scope'
          | 'id'
          | 'runtime'
          | 'agentId'
          | 'workspace'
          | 'phase'
          | 'purge'
          | 'fresh'
          | 'createdAt'
          | 'baselineAt'
          | 'resources'
        >
      >()
      .notNull(),
  },
  (t) => [primaryKey({ columns: [t.scope] })],
);
export const notificationResetResources = sqliteTable(
  'notification_reset_resources',
  {
    scope: text()
      .notNull()
      .references(() => notificationResets.scope, { onDelete: 'cascade' }),
    position: integer().notNull(),
    resourceId: text('resource_id').notNull(),
    kind: text().$type<NotificationResetResource['kind']>().notNull(),
    state: text().$type<NotificationResetResource['state']>().notNull(),
    identity: text().notNull(),
    data: text({ mode: 'json' })
      .$type<Omit<NotificationResetResource, 'id' | 'kind' | 'state' | 'identity'>>()
      .notNull(),
  },
  (t) => [primaryKey({ columns: [t.scope, t.position] })],
);
export const githubIdentityPins = sqliteTable(
  'github_identity_pins',
  {
    scope: text().notNull(),
    id: text('identity_key').notNull(),
    nodeId: text('node_id').notNull(),
    login: text().notNull(),
    type: text('identity_type').notNull(),
  },
  (t) => [primaryKey({ columns: [t.scope, t.id] })],
);
export const directEntries = sqliteTable(
  'direct_operations',
  {
    ...recordColumns<
      | Omit<ImplementationEntry, 'id' | 'target' | 'repositoryId' | 'subjectId'>
      | Omit<NativeRetirementEntry, 'digest' | 'at' | 'archived'>
    >(),
    implementationTarget: text('implementation_target_url'),
    repositoryId: text('repository_node_id'),
    subjectId: text('subject_node_id'),
    attemptedAt: real('attempted_at'),
    archived: integer('is_archived', { mode: 'boolean' }),
    kind: text({ enum: ['implementation', 'native-retirement'] }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.scope, t.kind, t.id] }),
    check(
      'ck_direct_operations_variant',
      sql`(${t.kind} = 'implementation' and ${t.implementationTarget} is not null and ${t.repositoryId} is not null and ${t.subjectId} is not null and ${t.attemptedAt} is null and ${t.archived} is null)
or (${t.kind} = 'native-retirement' and ${t.implementationTarget} is null and ${t.repositoryId} is null and ${t.subjectId} is null and ${t.attemptedAt} is not null and (${t.archived} is null or ${t.archived} = 1))`,
    ),
  ],
);
export const pickupEnrollments = sqliteTable(
  'issue_pickup_enrollments',
  {
    runtime: text({ enum: ['openclaw', 'codex'] }).notNull(),
    scope: text().notNull(),
    enrollmentId: text('enrollment_id').notNull(),
    instanceId: text('instance_id').notNull(),
    nativeId: text('native_job_id'),
    timezone: text().notNull(),
    startedAt: integer('started_at').notNull(),
    data: text({ mode: 'json' })
      .$type<{
        enrollment: Omit<PickupEnrollment['enrollment'], 'id' | 'scope' | 'runtime' | 'startedAt'>;
      }>()
      .notNull(),
  },
  (t) => [primaryKey({ columns: [t.runtime, t.scope] })],
);
export const automationRegistrations = sqliteTable(
  'automation_registrations',
  {
    ...recordColumns<RegistrationPayload>(),
    position: integer().notNull().default(0),
    nativeId: text('native_job_id'),
    removed: integer('is_removed', { mode: 'boolean' }).notNull(),
    retiredAtMs: integer('retired_at'),
    generation: integer(),
    anchorMs: real('anchor_at'),
    pendingKind: text('pending_kind', { enum: ['create', 'update'] }),
  },
  (t) => [
    primaryKey({ columns: [t.scope, t.id] }),
    uniqueIndex('uq_automation_registrations_position').on(t.scope, t.position),
    index('idx_automation_registrations_native').on(t.scope, t.nativeId),
  ],
);
export const automationState = sqliteTable(
  'automation_state',
  {
    scope: text().notNull(),
    codexHome: text('codex_home'),
    workspace: text('workspace_dir'),
    agentId: text('agent_id'),
    data: text({ mode: 'json' })
      .$type<Omit<CodexAutomationLedger, 'records' | 'binding'>>()
      .notNull(),
  },
  (t) => [primaryKey({ columns: [t.scope] })],
);

export const automationThreads = sqliteTable(
  'automation_threads',
  {
    ...recordColumns<Pick<ThreadRecord, 'settingsUpdate'>>('thread_key'),
    nativeId: text('native_thread_id'),
    generation: text('generation_id'),
    retiredId: text('retired_thread_id'),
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
    data: text({ mode: 'json' })
      .$type<
        Omit<AutomationReportRecord, 'state' | 'completedAt' | 'input'> & {
          input: Omit<AutomationReportRecord['input'], 'id' | 'startedAt' | 'outcome'>;
        }
      >()
      .notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.executionId] }),
    index('idx_automation_reports_recovery')
      .on(table.executionId)
      .where(sql`not (${table.state} in ('delivered', 'failed')) or ${table.completedAt} is null`),
    index('idx_automation_reports_expiry')
      .on(sql`coalesce(julianday(${table.completedAt}), 0)`)
      .where(sql`${table.state} in ('delivered', 'failed')`),
  ],
);
export const pathProjections = scopedState<StoredPathProjection>('path_projections');
