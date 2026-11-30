CREATE TABLE "automation_registrations" (
  scope text NOT NULL, id text NOT NULL, "data" text NOT NULL,
  native_id text, removed integer NOT NULL, retired_at_ms integer,
  generation integer, anchor_ms real, pending_kind text, position integer NOT NULL DEFAULT 0,
  CONSTRAINT automation_registrations_pk PRIMARY KEY (scope, id)
);
--> statement-breakpoint
CREATE TABLE "automation_reports" (
  execution_id text PRIMARY KEY NOT NULL, state text NOT NULL, completed_at text, automation_id text NOT NULL,
  started_at text NOT NULL, outcome text NOT NULL, "data" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `automation_state` (
	`scope` text PRIMARY KEY NOT NULL,
	"data" text NOT NULL
, codex_home text, workspace text, agent_id text);
--> statement-breakpoint
CREATE TABLE "automation_threads" (
  scope text NOT NULL, id text NOT NULL, "data" text NOT NULL, native_id text, generation text, retired_id text,
  phase text NOT NULL, CONSTRAINT automation_threads_pk PRIMARY KEY(scope, id)
);
--> statement-breakpoint
CREATE TABLE "direct_entries" (
  scope text NOT NULL,
  kind text NOT NULL,
  id text NOT NULL,
  implementation_target text,
  repository_id text,
  subject_id text,
  attempted_at real,
  archived integer,
  "data" text NOT NULL,
  PRIMARY KEY (scope, kind, id)
);
--> statement-breakpoint
CREATE TABLE `dispatch_records` (
	`scope` text NOT NULL,
	`id` text NOT NULL,
	"data" text NOT NULL, position integer NOT NULL DEFAULT 0, issue_key text, intake_id text, source_thread_id text, thread_id text, created_at integer, dispatched_at integer, lifecycle_checked_at integer, retry_after integer, retirement_reason text, retirement_at integer, retirement_eligible_at integer,
	CONSTRAINT `dispatch_records_pk` PRIMARY KEY(`scope`, `id`)
);
--> statement-breakpoint
CREATE TABLE `dispatch_state` (
	`scope` text PRIMARY KEY NOT NULL,
	"data" text NOT NULL
, reset_generation text, discovery_cycle_at integer, discovery_checked_at integer, intake_health text);
--> statement-breakpoint
CREATE TABLE "github_identity_pins" (
  scope text NOT NULL,
  id text NOT NULL,
  node_id text NOT NULL,
  login text NOT NULL,
  type text NOT NULL,
  CONSTRAINT github_identity_pins_pk PRIMARY KEY (scope, id)
);
--> statement-breakpoint
CREATE TABLE `intake_records` (
	`scope` text NOT NULL,
	`id` text NOT NULL,
	"data" text NOT NULL, position integer NOT NULL DEFAULT 0, agent_id text, repository_node_id text, issue_node_id text, issue_number integer, assignment_node_id text, observed_at integer, admitted_at integer, status text,
	CONSTRAINT `intake_records_pk` PRIMARY KEY(`scope`, `id`)
);
--> statement-breakpoint
CREATE TABLE `intake_state` (
	`scope` text PRIMARY KEY NOT NULL,
	"data" text NOT NULL
, agent_id text, workspace_dir text, baseline_at integer, checkpoint integer, last_attempt_at integer, reset_generation text);
--> statement-breakpoint
CREATE TABLE `notification_reset_resources` (
	`scope` text NOT NULL,
	`position` integer NOT NULL,
	`resource_id` text NOT NULL,
	`kind` text NOT NULL,
	`state` text NOT NULL,
	`identity` text NOT NULL,
	"data" text NOT NULL,
	CONSTRAINT `notification_reset_resources_pk` PRIMARY KEY(`scope`, `position`),
	CONSTRAINT `fk_notification_reset_resources_scope_notification_resets_scope_fk` FOREIGN KEY (`scope`) REFERENCES `notification_resets`(`scope`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE notification_resets (
  scope text NOT NULL,
  reset_id text NOT NULL,
  runtime text NOT NULL,
  agent_id text NOT NULL,
  workspace text NOT NULL,
  phase text NOT NULL,
  purge integer NOT NULL,
  fresh integer,
  created_at integer NOT NULL,
  baseline_at integer,
  "data" text NOT NULL,
  PRIMARY KEY (scope)
);
--> statement-breakpoint
CREATE TABLE `path_projections` (
	`scope` text PRIMARY KEY NOT NULL,
	"data" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pickup_enrollments" (
  runtime text NOT NULL,
  scope text NOT NULL,
  enrollment_id text NOT NULL,
  instance_id text NOT NULL,
  native_id text,
  timezone text NOT NULL,
  started_at integer NOT NULL,
  "data" text NOT NULL,
  PRIMARY KEY (runtime, scope)
);
--> statement-breakpoint
CREATE TABLE reply_drafts (
  scope text NOT NULL,
  id text NOT NULL,
  turn_id text NOT NULL,
  input_id text NOT NULL,
  author_login text NOT NULL,
  author_node_id text NOT NULL,
  owner_id text,
  publication text,
  attempted integer,
  receipt_node_id text,
  receipt_database_id integer,
  "data" text NOT NULL,
  PRIMARY KEY (scope, id)
);
--> statement-breakpoint
CREATE INDEX automation_registrations_native ON automation_registrations(scope, native_id);
--> statement-breakpoint
CREATE UNIQUE INDEX automation_registrations_position ON automation_registrations(scope, position);
--> statement-breakpoint
CREATE INDEX `automation_reports_expiry` ON `automation_reports` (coalesce(julianday("completed_at"), 0)) WHERE "automation_reports"."state" in ('delivered', 'failed');
--> statement-breakpoint
CREATE INDEX `automation_reports_recovery` ON `automation_reports` (`execution_id`) WHERE not ("automation_reports"."state" in ('delivered', 'failed')) or "automation_reports"."completed_at" is null;
--> statement-breakpoint
CREATE INDEX dispatch_records_issue ON dispatch_records(scope, issue_key);
--> statement-breakpoint
CREATE UNIQUE INDEX dispatch_records_position ON dispatch_records(scope, position);
--> statement-breakpoint
CREATE INDEX dispatch_records_retry ON dispatch_records(scope, retry_after);
--> statement-breakpoint
CREATE INDEX dispatch_records_thread ON dispatch_records(scope, thread_id);
--> statement-breakpoint
CREATE INDEX intake_records_issue ON intake_records(scope, issue_node_id);
--> statement-breakpoint
CREATE UNIQUE INDEX intake_records_position ON intake_records(scope, position);
