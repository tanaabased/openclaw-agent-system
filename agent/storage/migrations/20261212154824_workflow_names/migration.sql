ALTER TABLE checkout_claims RENAME COLUMN path TO checkout_path;--> statement-breakpoint
ALTER TABLE checkout_claims RENAME COLUMN owner TO owner_key;--> statement-breakpoint
ALTER TABLE checkout_claims RENAME COLUMN kind TO operation_kind;--> statement-breakpoint
ALTER TABLE publication_destinations RENAME TO publication_claims;--> statement-breakpoint
ALTER TABLE publication_claims RENAME COLUMN destination TO destination_key;--> statement-breakpoint
ALTER TABLE publication_claims RENAME COLUMN attempt TO attempt_id;--> statement-breakpoint
ALTER TABLE publication_claims RENAME COLUMN owner TO owner_key;--> statement-breakpoint
ALTER TABLE intake_state RENAME COLUMN checkpoint TO checkpoint_at;--> statement-breakpoint
ALTER TABLE dispatch_records RENAME COLUMN worktree TO worktree_path;--> statement-breakpoint
ALTER TABLE dispatch_records RENAME COLUMN retry_after TO retry_at;--> statement-breakpoint
ALTER TABLE automation_state RENAME COLUMN workspace TO workspace_dir;--> statement-breakpoint
ALTER TABLE automation_registrations RENAME COLUMN native_id TO native_job_id;--> statement-breakpoint
ALTER TABLE automation_registrations RENAME COLUMN removed TO is_removed;--> statement-breakpoint
ALTER TABLE automation_registrations RENAME COLUMN anchor_ms TO anchor_at;--> statement-breakpoint
ALTER TABLE automation_registrations RENAME COLUMN retired_at_ms TO retired_at;--> statement-breakpoint
ALTER TABLE automation_threads RENAME COLUMN id TO thread_key;--> statement-breakpoint
ALTER TABLE automation_threads RENAME COLUMN native_id TO native_thread_id;--> statement-breakpoint
ALTER TABLE automation_threads RENAME COLUMN retired_id TO retired_thread_id;--> statement-breakpoint
ALTER TABLE automation_threads RENAME COLUMN generation TO generation_id;--> statement-breakpoint
-- Recreate named checks and preserve rowid ordering.
CREATE TABLE `direct_operations` (
	`scope` text NOT NULL,
	`id` text NOT NULL,
	`data` text NOT NULL,
	`implementation_target_url` text,
	`repository_node_id` text,
	`subject_node_id` text,
	`attempted_at` real,
	`is_archived` integer,
	`kind` text NOT NULL,
	CONSTRAINT `direct_operations_pk` PRIMARY KEY(`scope`, `kind`, `id`),
	CONSTRAINT "ck_direct_operations_variant" CHECK(("kind" = 'implementation' and "implementation_target_url" is not null and "repository_node_id" is not null and "subject_node_id" is not null and "attempted_at" is null and "is_archived" is null)
or ("kind" = 'native-retirement' and "implementation_target_url" is null and "repository_node_id" is null and "subject_node_id" is null and "attempted_at" is not null and ("is_archived" is null or "is_archived" = 1)))
);--> statement-breakpoint
INSERT INTO direct_operations (rowid, scope, id, data, implementation_target_url, repository_node_id, subject_node_id, attempted_at, is_archived, kind)
SELECT rowid, scope, id, data, implementation_target, repository_id, subject_id, attempted_at, archived, kind FROM direct_entries;--> statement-breakpoint
DROP TABLE direct_entries;--> statement-breakpoint
ALTER TABLE github_identity_pins RENAME COLUMN id TO identity_key;--> statement-breakpoint
ALTER TABLE github_identity_pins RENAME COLUMN type TO identity_type;--> statement-breakpoint
ALTER TABLE notification_resets RENAME COLUMN workspace TO workspace_dir;--> statement-breakpoint
ALTER TABLE pickup_enrollments RENAME TO issue_pickup_enrollments;--> statement-breakpoint
ALTER TABLE issue_pickup_enrollments RENAME COLUMN native_id TO native_job_id;--> statement-breakpoint
DROP INDEX automation_registrations_position;--> statement-breakpoint
CREATE UNIQUE INDEX `uq_automation_registrations_position` ON `automation_registrations` (`scope`,`position`);--> statement-breakpoint
DROP INDEX automation_registrations_native;--> statement-breakpoint
CREATE INDEX `idx_automation_registrations_native` ON `automation_registrations` (`scope`,`native_job_id`);--> statement-breakpoint
DROP INDEX automation_reports_recovery;--> statement-breakpoint
CREATE INDEX `idx_automation_reports_recovery` ON `automation_reports` (`execution_id`) WHERE not ("automation_reports"."state" in ('delivered', 'failed')) or "automation_reports"."completed_at" is null;--> statement-breakpoint
DROP INDEX automation_reports_expiry;--> statement-breakpoint
CREATE INDEX `idx_automation_reports_expiry` ON `automation_reports` (coalesce(julianday("completed_at"), 0)) WHERE "automation_reports"."state" in ('delivered', 'failed');--> statement-breakpoint
DROP INDEX dispatch_records_position;--> statement-breakpoint
CREATE UNIQUE INDEX `uq_dispatch_records_position` ON `dispatch_records` (`scope`,`position`);--> statement-breakpoint
DROP INDEX dispatch_records_thread;--> statement-breakpoint
CREATE INDEX `idx_dispatch_records_thread` ON `dispatch_records` (`scope`,`thread_id`);--> statement-breakpoint
DROP INDEX dispatch_records_issue;--> statement-breakpoint
CREATE INDEX `idx_dispatch_records_issue` ON `dispatch_records` (`scope`,`issue_key`);--> statement-breakpoint
DROP INDEX dispatch_records_worktree;--> statement-breakpoint
CREATE INDEX `idx_dispatch_records_worktree` ON `dispatch_records` (`scope`,`worktree_path`);--> statement-breakpoint
DROP INDEX dispatch_records_request;--> statement-breakpoint
CREATE INDEX `idx_dispatch_records_request` ON `dispatch_records` (`scope`,`request_key`);--> statement-breakpoint
DROP INDEX dispatch_records_receipt;--> statement-breakpoint
CREATE INDEX `idx_dispatch_records_receipt` ON `dispatch_records` (`scope`,`receipt_thread_id`);--> statement-breakpoint
DROP INDEX intake_records_position;--> statement-breakpoint
CREATE UNIQUE INDEX `uq_intake_records_position` ON `intake_records` (`scope`,`position`);
