import { integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';

import type {
  AssignmentClaimRecord,
  AssignmentClaimState,
} from '../tasks/dispatch/assignment-claim-store.ts';
import type { SidebarState } from '../codex-sidebar-journal.ts';
import type { GoogleActivationReceipt } from '../../tools/google/store.ts';

export const instances = sqliteTable(
  'instances',
  {
    id: text().notNull(),
    displayName: text('display_name').notNull(),
    data: text({ mode: 'json' })
      .$type<Omit<AssignmentClaimState, 'claims' | 'instanceId' | 'displayName'>>()
      .notNull(),
  },
  (table) => [primaryKey({ columns: [table.id] })],
);
export const assignmentClaims = sqliteTable(
  'assignment_claims',
  {
    id: text().notNull(),
    instanceId: text('instance_id').notNull(),
    firstPass: text('first_pass').notNull(),
    attempted: integer({ mode: 'boolean' }).notNull(),
    commentId: integer('comment_id'),
    winnerId: integer('winner_id'),
    cleanupPending: integer('cleanup_pending', { mode: 'boolean' }),
    cleaned: integer({ mode: 'boolean' }),
    data: text({ mode: 'json' })
      .$type<Pick<AssignmentClaimRecord, 'nativeReceipt' | 'recovery' | 'acceptanceEditPending' | 'manualPostPending' | 'automaticPostPending' | 'cleanupRunning'>>()
      .notNull(),
  },
  (table) => [primaryKey({ columns: [table.id] })],
);
export const sidebarPlacements = sqliteTable(
  'sidebar_placements',
  {
    scope: text().notNull(),
    name: text().notNull(),
    sectionId: text('section_id'),
    data: text({ mode: 'json' }).$type<Omit<SidebarState, 'sectionId' | 'name'>>().notNull(),
  },
  (table) => [primaryKey({ columns: [table.scope] })],
);
export const managedRepositories = sqliteTable(
  'managed_repositories',
  {
    root: text().notNull(),
    id: text().notNull(),
    source: text().notNull(),
    path: text().notNull(),
    temporaryPath: text('temporary_path'),
  },
  (t) => [primaryKey({ columns: [t.root, t.id] })],
);

// A checkout path can be shared by several agents in one installation.
export const checkoutCustody = sqliteTable('checkout_custody', {
  path: text().primaryKey(),
  agent: text().notNull(),
  owner: text().notNull(),
  kind: text().notNull(),
});

export const codexLaunchers = sqliteTable('codex_launchers', {
  id: text().primaryKey(),
  path: text().notNull(),
  sha256: text().notNull(),
});

// One logical GitHub comment for this publishing account, across all local agents.
export const replyPublications = sqliteTable(
  'reply_publications',
  {
    publisher: text().notNull(),
    target: text().notNull(),
  },
  (table) => [primaryKey({ columns: [table.publisher, table.target] })],
);

// Each GoG home can have only one active agent within an installation.
export const repositoryPreparations = sqliteTable('repository_preparations', {
  path: text().primaryKey(),
  owner: text().notNull(),
});

export const googleActivations = sqliteTable('google_activations', {
  home: text().primaryKey(),
  value: text({ mode: 'json' }).$type<GoogleActivationReceipt>().notNull(),
});

// Standalone Codex reconciles one agent's schedules per native profile.
export const codexScheduleOwners = sqliteTable('codex_schedule_owners', {
  scope: text().primaryKey(),
  agentId: text('agent_id'),
  revision: integer().notNull(),
});
