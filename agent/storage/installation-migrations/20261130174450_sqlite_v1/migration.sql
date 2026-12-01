CREATE TABLE assignment_claims (
  id text NOT NULL,
  instance_id text NOT NULL,
  first_pass text NOT NULL,
  attempted integer NOT NULL,
  comment_id integer,
  winner_id integer,
  cleanup_pending integer,
  cleaned integer,
  "data" text NOT NULL,
  PRIMARY KEY (id)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `codex_launchers` (
	`id` text PRIMARY KEY,
	`path` text NOT NULL,
	`sha256` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `google_activations` (
	`home` text PRIMARY KEY,
	`value` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "instances" (
  id text PRIMARY KEY NOT NULL,
  display_name text NOT NULL,
  "data" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "managed_repositories" (
  root text NOT NULL,
  id text NOT NULL,
  source text NOT NULL,
  path text NOT NULL,
  temporary_path text,
  CONSTRAINT managed_repositories_pk PRIMARY KEY (root, id)
);
--> statement-breakpoint
CREATE TABLE `reply_publications` (
	`publisher` text NOT NULL,
	`target` text NOT NULL,
	CONSTRAINT `reply_publications_pk` PRIMARY KEY(`publisher`, `target`)
);
--> statement-breakpoint
CREATE TABLE "sidebar_placements" (
  scope text PRIMARY KEY NOT NULL,
  name text NOT NULL,
  section_id text,
  "data" text NOT NULL
);
