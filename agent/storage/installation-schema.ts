import { sql } from 'drizzle-orm';
import {
  check,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';

import type {
  AssignmentClaimRecord,
  AssignmentClaimState,
} from '../tasks/dispatch/assignment-claim-store.ts';
import type { SidebarState } from '../codex-sidebar-journal.ts';
import type { GoogleActivationReceipt } from '../../tools/google/store.ts';

export const instances = sqliteTable(
  'installation_identity',
  {
    id: text('instance_id').notNull(),
    displayName: text('display_name').notNull(),
    data: text({ mode: 'json' })
      .$type<Omit<AssignmentClaimState, 'claims' | 'instanceId' | 'displayName'>>()
      .notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.id] }),
    uniqueIndex('uq_installation_identity_singleton').on(sql`(1)`),
  ],
);
export const assignmentClaims = sqliteTable(
  'assignment_claims',
  {
    id: text('claim_key').notNull(),
    instanceId: text('instance_id').notNull(),
    firstPass: text('first_pass_id').notNull(),
    attempted: integer({ mode: 'boolean' }).notNull(),
    commentId: integer('comment_database_id'),
    winnerId: integer('winner_comment_database_id'),
    cleanupPending: integer('cleanup_pending', { mode: 'boolean' }),
    cleaned: integer('is_cleaned', { mode: 'boolean' }),
    data: text({ mode: 'json' })
      .$type<
        Pick<
          AssignmentClaimRecord,
          | 'nativeReceipt'
          | 'recovery'
          | 'acceptanceEditPending'
          | 'manualPostPending'
          | 'automaticPostPending'
          | 'cleanupRunning'
        >
      >()
      .notNull(),
  },
  (table) => [primaryKey({ columns: [table.id] })],
);
export const sidebarPlacements = sqliteTable(
  'codex_sidebar_placements',
  {
    scope: text().notNull(),
    name: text('section_name').notNull(),
    sectionId: text('section_id'),
    data: text({ mode: 'json' }).$type<Omit<SidebarState, 'sectionId' | 'name'>>().notNull(),
  },
  (table) => [primaryKey({ columns: [table.scope] })],
);
export const managedRepositories = sqliteTable(
  'managed_repositories',
  {
    root: text('repository_root').notNull(),
    id: text('repository_id').notNull(),
    source: text('remote_source').notNull(),
    path: text('repository_path').notNull(),
    temporaryPath: text('temporary_path'),
  },
  (t) => [primaryKey({ columns: [t.root, t.id] })],
);

// A checkout path can be shared by several agents in one installation.
export const checkoutCustody = sqliteTable(
  'checkout_owners',
  {
    path: text('checkout_path').notNull(),
    agent: text('agent_id').notNull(),
    owner: text('owner_key').notNull(),
    kind: text('operation_kind').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.path] }),
    check('ck_checkout_owners_kind', sql`${t.kind} in ('prepare','remove')`),
  ],
);

export const codexLaunchers = sqliteTable(
  'codex_launchers',
  {
    id: text().notNull(),
    path: text('launcher_path').notNull(),
    sha256: text().notNull(),
  },
  (t) => [primaryKey({ columns: [t.id] })],
);

// One logical GitHub comment for this publishing account, across all local agents.
export const replyPublications = sqliteTable(
  'reply_publication_claims',
  {
    publisher: text('publisher_node_id').notNull(),
    target: text('target_key').notNull(),
  },
  (table) => [primaryKey({ columns: [table.publisher, table.target] })],
);

// Each GoG home can have only one active agent within an installation.
export const googleActivations = sqliteTable(
  'google_activations',
  {
    home: text('gog_home').notNull(),
    value: text('receipt', { mode: 'json' }).$type<GoogleActivationReceipt>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.home] })],
);

// Standalone Codex reconciles one agent's schedules per native profile.
export const codexScheduleOwners = sqliteTable(
  'codex_schedule_owners',
  {
    scope: text().notNull(),
    agentId: text('agent_id'),
    revision: integer().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.scope] }),
    check(
      'ck_codex_schedule_owners_revision',
      sql`typeof(${t.revision}) = 'integer' and ${t.revision} >= 0`,
    ),
  ],
);
