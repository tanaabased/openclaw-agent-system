ALTER TABLE instances RENAME TO installation_identity;--> statement-breakpoint
ALTER TABLE installation_identity RENAME COLUMN id TO instance_id;--> statement-breakpoint
ALTER TABLE assignment_claims RENAME COLUMN id TO claim_key;--> statement-breakpoint
ALTER TABLE assignment_claims RENAME COLUMN first_pass TO first_pass_id;--> statement-breakpoint
ALTER TABLE assignment_claims RENAME COLUMN comment_id TO comment_database_id;--> statement-breakpoint
ALTER TABLE assignment_claims RENAME COLUMN winner_id TO winner_comment_database_id;--> statement-breakpoint
ALTER TABLE assignment_claims RENAME COLUMN cleaned TO is_cleaned;--> statement-breakpoint
ALTER TABLE sidebar_placements RENAME TO codex_sidebar_placements;--> statement-breakpoint
ALTER TABLE codex_sidebar_placements RENAME COLUMN name TO section_name;--> statement-breakpoint
ALTER TABLE managed_repositories RENAME COLUMN root TO repository_root;--> statement-breakpoint
ALTER TABLE managed_repositories RENAME COLUMN id TO repository_id;--> statement-breakpoint
ALTER TABLE managed_repositories RENAME COLUMN source TO remote_source;--> statement-breakpoint
ALTER TABLE managed_repositories RENAME COLUMN path TO repository_path;--> statement-breakpoint
-- Recreate named checks and preserve rowid ordering.
CREATE TABLE `checkout_owners` (
	`checkout_path` text PRIMARY KEY NOT NULL,
	`agent_id` text NOT NULL,
	`owner_key` text NOT NULL,
	`operation_kind` text NOT NULL,
	CONSTRAINT "ck_checkout_owners_kind" CHECK("operation_kind" in ('prepare','remove'))
);--> statement-breakpoint
INSERT INTO checkout_owners (rowid, checkout_path, agent_id, owner_key, operation_kind)
SELECT rowid, path, agent, owner, kind FROM checkout_custody;--> statement-breakpoint
DROP TABLE checkout_custody;--> statement-breakpoint
ALTER TABLE codex_launchers RENAME COLUMN path TO launcher_path;--> statement-breakpoint
ALTER TABLE reply_publications RENAME TO reply_publication_claims;--> statement-breakpoint
ALTER TABLE reply_publication_claims RENAME COLUMN publisher TO publisher_node_id;--> statement-breakpoint
ALTER TABLE reply_publication_claims RENAME COLUMN target TO target_key;--> statement-breakpoint
ALTER TABLE google_activations RENAME COLUMN home TO gog_home;--> statement-breakpoint
ALTER TABLE google_activations RENAME COLUMN value TO receipt;--> statement-breakpoint
DROP INDEX uq_instances_singleton;--> statement-breakpoint
CREATE UNIQUE INDEX `uq_installation_identity_singleton` ON `installation_identity` ((1));
