import type { Ledger } from '../automations/codex-automation-snapshot.ts';
import { integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';

import type {
  AssignmentClaimRecord,
  AssignmentClaimState,
} from '../tasks/dispatch/assignment-claim-store.ts';
import type { SidebarState } from '../codex-sidebar-journal.ts';

export const instances = sqliteTable(
  'instances',
  {
    id: text().notNull(),
    displayName: text('display_name').notNull(),
    value: text({ mode: 'json' })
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
    value: text({ mode: 'json' })
      .$type<Pick<AssignmentClaimRecord, 'nativeReceipt' | 'recovery'>>()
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
    value: text({ mode: 'json' }).$type<Omit<SidebarState, 'sectionId' | 'name'>>().notNull(),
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

// One logical GitHub comment for this publishing account, across all local agents.
export const replyPublications = sqliteTable(
  'reply_publications',
  {
    publisher: text().notNull(),
    target: text().notNull(),
  },
  (table) => [primaryKey({ columns: [table.publisher, table.target] })],
);

// Codex schedules belong to the installation that manages their native definitions.
export { automationRegistrations } from './schema.ts';

export const automationState = sqliteTable('automation_state', {
  scope: text().primaryKey().notNull(),
  codexHome: text('codex_home'),
  workspace: text(),
  agentId: text('agent_id'),
  value: text({ mode: 'json' }).$type<Omit<Ledger, 'records' | 'binding'>>().notNull(),
});
