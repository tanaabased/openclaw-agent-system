import { primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';

import type {
  AssignmentClaimRecord,
  AssignmentClaimState,
} from '../tasks/dispatch/assignment-claim-store.ts';
import type { SidebarState } from '../codex-sidebar-journal.ts';
import type { GoogleActivationReceipt } from '../../tools/google/store.ts';
import type { RepositoryRecord } from '../../tools/git/repository-service.ts';

export const instances = sqliteTable(
  'instances',
  {
    id: text().notNull(),
    value: text({ mode: 'json' }).$type<Omit<AssignmentClaimState, 'claims'>>().notNull(),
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
    value: text({ mode: 'json' }).$type<SidebarState>().notNull(),
  },
  (table) => [primaryKey({ columns: [table.scope] })],
);
export const managedRepositories = sqliteTable(
  'managed_repositories',
  {
    root: text().notNull(),
    id: text().notNull(),
    value: text({ mode: 'json' }).$type<RepositoryRecord>().notNull(),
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

// A GoG home can have only one active agent within an installation.
export const googleActivations = sqliteTable('google_activations', {
  home: text().primaryKey(),
  value: text({ mode: 'json' }).$type<GoogleActivationReceipt>().notNull(),
});

// Codex schedules belong to the installation that manages their native definitions.
export { automationRegistrations, automationState } from './schema.ts';
