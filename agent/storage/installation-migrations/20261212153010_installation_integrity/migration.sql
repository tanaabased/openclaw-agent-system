-- Older snapshots marked these keys non-null, but the installed SQL allowed NULL.
CREATE TABLE __new_codex_launchers (id TEXT PRIMARY KEY NOT NULL, path TEXT NOT NULL, sha256 TEXT NOT NULL);--> statement-breakpoint
INSERT INTO __new_codex_launchers (id, path, sha256) SELECT id, path, sha256 FROM codex_launchers;--> statement-breakpoint
DROP TABLE codex_launchers;--> statement-breakpoint
ALTER TABLE __new_codex_launchers RENAME TO codex_launchers;--> statement-breakpoint
CREATE TABLE __new_google_activations (home TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);--> statement-breakpoint
INSERT INTO __new_google_activations (home, value) SELECT home, value FROM google_activations;--> statement-breakpoint
DROP TABLE google_activations;--> statement-breakpoint
ALTER TABLE __new_google_activations RENAME TO google_activations;--> statement-breakpoint
CREATE TABLE `__new_checkout_custody` (
	`path` text PRIMARY KEY NOT NULL,
	`agent` text NOT NULL,
	`owner` text NOT NULL,
	`kind` text NOT NULL,
	CONSTRAINT "ck_checkout_custody_kind" CHECK("kind" in ('prepare','remove'))
);
--> statement-breakpoint
INSERT INTO `__new_checkout_custody`(`path`, `agent`, `owner`, `kind`) SELECT `path`, `agent`, `owner`, `kind` FROM `checkout_custody`;--> statement-breakpoint
DROP TABLE `checkout_custody`;--> statement-breakpoint
ALTER TABLE `__new_checkout_custody` RENAME TO `checkout_custody`;--> statement-breakpoint
CREATE TABLE `__new_codex_schedule_owners` (
	`scope` text PRIMARY KEY NOT NULL,
	`agent_id` text,
	`revision` integer NOT NULL,
	CONSTRAINT "ck_codex_schedule_owners_revision" CHECK(typeof("revision") = 'integer' and "revision" >= 0)
);
--> statement-breakpoint
INSERT INTO `__new_codex_schedule_owners`(`scope`, `agent_id`, `revision`) SELECT `scope`, `agent_id`, `revision` FROM `codex_schedule_owners`;--> statement-breakpoint
DROP TABLE `codex_schedule_owners`;--> statement-breakpoint
ALTER TABLE `__new_codex_schedule_owners` RENAME TO `codex_schedule_owners`;--> statement-breakpoint
CREATE UNIQUE INDEX `uq_instances_singleton` ON `instances` ((1));