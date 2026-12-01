CREATE TABLE `codex_schedule_owners` (
	`scope` text PRIMARY KEY,
	`agent_id` text,
	`revision` integer NOT NULL
);
