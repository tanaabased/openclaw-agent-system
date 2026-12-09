CREATE TABLE `checkout_claims` (
	`path` text PRIMARY KEY,
	`owner` text NOT NULL,
	`kind` text NOT NULL
);
--> statement-breakpoint
INSERT INTO checkout_claims(path, owner, kind)
SELECT json_extract(data, '$.worktree'),
       json_array(scope, id, json_extract(data, '$.retirement.worktreeRemovalAttemptedAt')), 'remove'
FROM dispatch_records
WHERE json_type(data, '$.worktree') = 'text'
  AND json_type(data, '$.retirement.worktreeRemovalAttemptedAt') = 'integer'
  AND json_extract(data, '$.retirement.worktreeRemovedAt') IS NULL;
