ALTER TABLE `dispatch_records` ADD `worktree` text;--> statement-breakpoint
UPDATE dispatch_records
SET worktree = json_extract(data, '$.worktree'),
    data = json_remove(data, '$.worktree')
WHERE json_type(data, '$.worktree') = 'text';
--> statement-breakpoint
CREATE INDEX `dispatch_records_worktree` ON `dispatch_records` (`scope`,`worktree`);