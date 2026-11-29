ALTER TABLE reply_drafts RENAME TO legacy_reply_drafts;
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
  value text NOT NULL,
  PRIMARY KEY (scope, id)
);
--> statement-breakpoint
INSERT INTO reply_drafts (scope, id, turn_id, input_id, author_login, author_node_id, owner_id, publication, attempted, receipt_node_id, receipt_database_id, value)
SELECT scope,
       id,
       json_extract(value, '$.turnId'),
       json_extract(value, '$.inputId'),
       json_extract(value, '$.authorLogin'),
       json_extract(value, '$.authorNodeId'),
       json_extract(value, '$.ownerId'),
       json_extract(value, '$.publication'),
       json_extract(value, '$.attempted'),
       json_extract(value, '$.receipt.nodeId'),
       json_extract(value, '$.receipt.databaseId'),
       json_remove(value, '$.id', '$.turnId', '$.inputId', '$.authorLogin', '$.authorNodeId', '$.ownerId', '$.publication', '$.attempted', '$.receipt')
FROM legacy_reply_drafts ORDER BY rowid;
--> statement-breakpoint
DROP TABLE legacy_reply_drafts;
--> statement-breakpoint
ALTER TABLE notification_resets RENAME TO legacy_notification_resets;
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
  value text NOT NULL,
  PRIMARY KEY (scope)
);
--> statement-breakpoint
INSERT INTO notification_resets (scope, reset_id, runtime, agent_id, workspace, phase, purge, fresh, created_at, baseline_at, value)
SELECT scope,
       json_extract(value, '$.id'),
       json_extract(value, '$.runtime'),
       json_extract(value, '$.agentId'),
       json_extract(value, '$.workspace'),
       json_extract(value, '$.phase'),
       json_extract(value, '$.purge'),
       json_extract(value, '$.fresh'),
       json_extract(value, '$.createdAt'),
       json_extract(value, '$.baselineAt'),
       json_remove(value, '$.scope', '$.resources', '$.id', '$.runtime', '$.agentId', '$.workspace', '$.phase', '$.purge', '$.fresh', '$.createdAt', '$.baselineAt')
FROM legacy_notification_resets ORDER BY rowid;
--> statement-breakpoint
CREATE TABLE `notification_reset_resources` (
	`scope` text NOT NULL,
	`position` integer NOT NULL,
	`resource_id` text NOT NULL,
	`kind` text NOT NULL,
	`state` text NOT NULL,
	`identity` text NOT NULL,
	`value` text NOT NULL,
	CONSTRAINT `notification_reset_resources_pk` PRIMARY KEY(`scope`, `position`),
	CONSTRAINT `fk_notification_reset_resources_scope_notification_resets_scope_fk` FOREIGN KEY (`scope`) REFERENCES `notification_resets`(`scope`) ON DELETE CASCADE
);
--> statement-breakpoint
INSERT INTO notification_reset_resources (scope, position, resource_id, kind, state, identity, value)
SELECT parent.scope, resource.key,
       json_extract(resource.value, '$.id'), json_extract(resource.value, '$.kind'),
       json_extract(resource.value, '$.state'), json_extract(resource.value, '$.identity'),
       json_remove(resource.value, '$.id', '$.kind', '$.state', '$.identity')
FROM legacy_notification_resets AS parent, json_each(parent.value, '$.resources') AS resource;
--> statement-breakpoint
DROP TABLE legacy_notification_resets;
