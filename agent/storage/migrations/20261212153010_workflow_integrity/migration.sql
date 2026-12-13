-- Older snapshots marked these keys non-null, but the installed SQL allowed NULL.
CREATE TABLE __new_publication_destinations (destination TEXT PRIMARY KEY NOT NULL, attempt TEXT NOT NULL, owner TEXT NOT NULL);--> statement-breakpoint
INSERT INTO __new_publication_destinations (destination, attempt, owner) SELECT destination, attempt, owner FROM publication_destinations;--> statement-breakpoint
DROP TABLE publication_destinations;--> statement-breakpoint
ALTER TABLE __new_publication_destinations RENAME TO publication_destinations;--> statement-breakpoint
CREATE TABLE `__new_checkout_claims` (
	`path` text PRIMARY KEY NOT NULL,
	`owner` text NOT NULL,
	`kind` text NOT NULL,
	CONSTRAINT "ck_checkout_claims_kind" CHECK("kind" in ('prepare','remove'))
);
--> statement-breakpoint
INSERT INTO `__new_checkout_claims`(`path`, `owner`, `kind`) SELECT `path`, `owner`, `kind` FROM `checkout_claims`;--> statement-breakpoint
DROP TABLE `checkout_claims`;--> statement-breakpoint
ALTER TABLE `__new_checkout_claims` RENAME TO `checkout_claims`;--> statement-breakpoint
CREATE TABLE `__new_direct_entries` (
	`scope` text NOT NULL,
	`id` text NOT NULL,
	`data` text NOT NULL,
	`implementation_target` text,
	`repository_id` text,
	`subject_id` text,
	`attempted_at` real,
	`archived` integer,
	`kind` text NOT NULL,
	CONSTRAINT `direct_entries_pk` PRIMARY KEY(`scope`, `kind`, `id`),
	CONSTRAINT "ck_direct_entries_variant" CHECK(("kind" = 'implementation' and "implementation_target" is not null and "repository_id" is not null and "subject_id" is not null and "attempted_at" is null and "archived" is null)
or ("kind" = 'native-retirement' and "implementation_target" is null and "repository_id" is null and "subject_id" is null and "attempted_at" is not null and ("archived" is null or "archived" = 1)))
);
--> statement-breakpoint
INSERT INTO `__new_direct_entries`(`scope`, `id`, `data`, `implementation_target`, `repository_id`, `subject_id`, `attempted_at`, `archived`, `kind`) SELECT `scope`, `id`, `data`, `implementation_target`, `repository_id`, `subject_id`, `attempted_at`, `archived`, `kind` FROM `direct_entries`;--> statement-breakpoint
DROP TABLE `direct_entries`;--> statement-breakpoint
ALTER TABLE `__new_direct_entries` RENAME TO `direct_entries`;--> statement-breakpoint
CREATE TABLE `__new_reply_drafts` (
	`scope` text NOT NULL,
	`id` text NOT NULL,
	`turn_id` text NOT NULL,
	`input_id` text NOT NULL,
	`author_login` text NOT NULL,
	`author_node_id` text NOT NULL,
	`owner_id` text,
	`publication` text,
	`attempted` integer,
	`receipt_node_id` text,
	`receipt_database_id` integer,
	`data` text NOT NULL,
	CONSTRAINT `reply_drafts_pk` PRIMARY KEY(`scope`, `id`),
	CONSTRAINT "ck_reply_drafts_receipt" CHECK(("receipt_node_id" is null) = ("receipt_database_id" is null)),
	CONSTRAINT "ck_reply_drafts_attempted" CHECK("attempted" in (0,1))
);
--> statement-breakpoint
INSERT INTO `__new_reply_drafts`(`scope`, `id`, `turn_id`, `input_id`, `author_login`, `author_node_id`, `owner_id`, `publication`, `attempted`, `receipt_node_id`, `receipt_database_id`, `data`) SELECT `scope`, `id`, `turn_id`, `input_id`, `author_login`, `author_node_id`, `owner_id`, `publication`, `attempted`, `receipt_node_id`, `receipt_database_id`, `data` FROM `reply_drafts`;--> statement-breakpoint
DROP TABLE `reply_drafts`;--> statement-breakpoint
ALTER TABLE `__new_reply_drafts` RENAME TO `reply_drafts`;--> statement-breakpoint
DROP INDEX `dispatch_records_retry`;--> statement-breakpoint
DROP INDEX `intake_records_issue`;--> statement-breakpoint
CREATE INDEX `idx_reply_drafts_input` ON `reply_drafts` (`scope`,`turn_id`,`input_id`);