CREATE TABLE IF NOT EXISTS `codex_launchers` (
	`id` text PRIMARY KEY,
	`path` text NOT NULL,
	`sha256` text NOT NULL
);
