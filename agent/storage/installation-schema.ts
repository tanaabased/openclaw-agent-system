import type { Ledger } from '../automations/codex-automation-snapshot.ts';
import { primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';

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
    value: text({ mode: 'json' }).$type<AssignmentClaimRecord>().notNull(),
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
