-- Preserve journal order and the exact contents of isolated malformed records.
ALTER TABLE automation_registrations ADD position integer NOT NULL DEFAULT 0;
--> statement-breakpoint
WITH ordered AS MATERIALIZED (SELECT rowid AS rid, row_number() OVER (PARTITION BY scope ORDER BY rowid) - 1 AS pos FROM automation_registrations)
UPDATE automation_registrations SET position = (SELECT pos FROM ordered WHERE rid = automation_registrations.rowid);
--> statement-breakpoint
CREATE UNIQUE INDEX automation_registrations_position ON automation_registrations(scope, position);
--> statement-breakpoint
ALTER TABLE intake_records ADD position integer NOT NULL DEFAULT 0;
--> statement-breakpoint
WITH ordered AS MATERIALIZED (SELECT rowid AS rid, row_number() OVER (PARTITION BY scope ORDER BY rowid) - 1 AS pos FROM intake_records)
UPDATE intake_records SET position = (SELECT pos FROM ordered WHERE rid = intake_records.rowid);
--> statement-breakpoint
CREATE UNIQUE INDEX intake_records_position ON intake_records(scope, position);
--> statement-breakpoint
ALTER TABLE intake_records ADD agent_id text;
--> statement-breakpoint
UPDATE intake_records SET agent_id = json_extract(value, '$.agentId'), value = json_remove(value, '$.agentId')
WHERE json_type(value, '$.agentId') = 'text';
--> statement-breakpoint
ALTER TABLE intake_records ADD repository_node_id text;
--> statement-breakpoint
UPDATE intake_records SET repository_node_id = json_extract(value, '$.repository.nodeId'), value = json_remove(value, '$.repository.nodeId')
WHERE json_type(value, '$.repository.nodeId') = 'text';
--> statement-breakpoint
ALTER TABLE intake_records ADD issue_node_id text;
--> statement-breakpoint
UPDATE intake_records SET issue_node_id = json_extract(value, '$.issue.nodeId'), value = json_remove(value, '$.issue.nodeId')
WHERE json_type(value, '$.issue.nodeId') = 'text';
--> statement-breakpoint
ALTER TABLE intake_records ADD issue_number integer;
--> statement-breakpoint
UPDATE intake_records SET issue_number = json_extract(value, '$.issue.number'), value = json_remove(value, '$.issue.number')
WHERE json_type(value, '$.issue.number') IN ('integer','real') AND json_extract(value, '$.issue.number') BETWEEN -9007199254740991 AND 9007199254740991 AND CAST(json_extract(value, '$.issue.number') AS INTEGER) = json_extract(value, '$.issue.number');
--> statement-breakpoint
ALTER TABLE intake_records ADD assignment_node_id text;
--> statement-breakpoint
UPDATE intake_records SET assignment_node_id = json_extract(value, '$.assignment.nodeId'), value = json_remove(value, '$.assignment.nodeId')
WHERE json_type(value, '$.assignment.nodeId') = 'text';
--> statement-breakpoint
ALTER TABLE intake_records ADD observed_at integer;
--> statement-breakpoint
UPDATE intake_records SET observed_at = json_extract(value, '$.observedAt'), value = json_remove(value, '$.observedAt')
WHERE json_type(value, '$.observedAt') IN ('integer','real') AND json_extract(value, '$.observedAt') BETWEEN -9007199254740991 AND 9007199254740991 AND CAST(json_extract(value, '$.observedAt') AS INTEGER) = json_extract(value, '$.observedAt');
--> statement-breakpoint
ALTER TABLE intake_records ADD admitted_at integer;
--> statement-breakpoint
UPDATE intake_records SET admitted_at = json_extract(value, '$.admittedAt'), value = json_remove(value, '$.admittedAt')
WHERE json_type(value, '$.admittedAt') IN ('integer','real') AND json_extract(value, '$.admittedAt') BETWEEN -9007199254740991 AND 9007199254740991 AND CAST(json_extract(value, '$.admittedAt') AS INTEGER) = json_extract(value, '$.admittedAt');
--> statement-breakpoint
ALTER TABLE intake_records ADD status text;
--> statement-breakpoint
UPDATE intake_records SET status = json_extract(value, '$.status'), value = json_remove(value, '$.status')
WHERE json_type(value, '$.status') = 'text';
--> statement-breakpoint
CREATE INDEX intake_records_issue ON intake_records(scope, issue_node_id);
--> statement-breakpoint
ALTER TABLE intake_state ADD agent_id text;
--> statement-breakpoint
UPDATE intake_state SET agent_id = json_extract(value, '$.agentId'), value = json_remove(value, '$.agentId')
WHERE json_type(value, '$.agentId') = 'text';
--> statement-breakpoint
ALTER TABLE intake_state ADD workspace_dir text;
--> statement-breakpoint
UPDATE intake_state SET workspace_dir = json_extract(value, '$.workspaceDir'), value = json_remove(value, '$.workspaceDir')
WHERE json_type(value, '$.workspaceDir') = 'text';
--> statement-breakpoint
ALTER TABLE intake_state ADD baseline_at integer;
--> statement-breakpoint
UPDATE intake_state SET baseline_at = json_extract(value, '$.baselineAt'), value = json_remove(value, '$.baselineAt')
WHERE json_type(value, '$.baselineAt') IN ('integer','real') AND json_extract(value, '$.baselineAt') BETWEEN -9007199254740991 AND 9007199254740991 AND CAST(json_extract(value, '$.baselineAt') AS INTEGER) = json_extract(value, '$.baselineAt');
--> statement-breakpoint
ALTER TABLE intake_state ADD checkpoint integer;
--> statement-breakpoint
UPDATE intake_state SET checkpoint = json_extract(value, '$.checkpoint'), value = json_remove(value, '$.checkpoint')
WHERE json_type(value, '$.checkpoint') IN ('integer','real') AND json_extract(value, '$.checkpoint') BETWEEN -9007199254740991 AND 9007199254740991 AND CAST(json_extract(value, '$.checkpoint') AS INTEGER) = json_extract(value, '$.checkpoint');
--> statement-breakpoint
ALTER TABLE intake_state ADD last_attempt_at integer;
--> statement-breakpoint
UPDATE intake_state SET last_attempt_at = json_extract(value, '$.lastAttemptAt'), value = json_remove(value, '$.lastAttemptAt')
WHERE json_type(value, '$.lastAttemptAt') IN ('integer','real') AND json_extract(value, '$.lastAttemptAt') BETWEEN -9007199254740991 AND 9007199254740991 AND CAST(json_extract(value, '$.lastAttemptAt') AS INTEGER) = json_extract(value, '$.lastAttemptAt');
--> statement-breakpoint
ALTER TABLE intake_state ADD reset_generation text;
--> statement-breakpoint
UPDATE intake_state SET reset_generation = json_extract(value, '$.resetGeneration'), value = json_remove(value, '$.resetGeneration')
WHERE json_type(value, '$.resetGeneration') = 'text';
--> statement-breakpoint
ALTER TABLE dispatch_records ADD position integer NOT NULL DEFAULT 0;
--> statement-breakpoint
WITH ordered AS MATERIALIZED (SELECT rowid AS rid, row_number() OVER (PARTITION BY scope ORDER BY rowid) - 1 AS pos FROM dispatch_records)
UPDATE dispatch_records SET position = (SELECT pos FROM ordered WHERE rid = dispatch_records.rowid);
--> statement-breakpoint
CREATE UNIQUE INDEX dispatch_records_position ON dispatch_records(scope, position);
--> statement-breakpoint
ALTER TABLE dispatch_records ADD issue_key text;
--> statement-breakpoint
UPDATE dispatch_records SET issue_key = json_extract(value, '$.issueKey'), value = json_remove(value, '$.issueKey')
WHERE json_type(value, '$.issueKey') = 'text';
--> statement-breakpoint
ALTER TABLE dispatch_records ADD intake_id text;
--> statement-breakpoint
UPDATE dispatch_records SET intake_id = json_extract(value, '$.intakeId'), value = json_remove(value, '$.intakeId')
WHERE json_type(value, '$.intakeId') = 'text';
--> statement-breakpoint
ALTER TABLE dispatch_records ADD source_thread_id text;
--> statement-breakpoint
UPDATE dispatch_records SET source_thread_id = json_extract(value, '$.sourceThreadId'), value = json_remove(value, '$.sourceThreadId')
WHERE json_type(value, '$.sourceThreadId') = 'text';
--> statement-breakpoint
ALTER TABLE dispatch_records ADD thread_id text;
--> statement-breakpoint
UPDATE dispatch_records SET thread_id = json_extract(value, '$.threadId'), value = json_remove(value, '$.threadId')
WHERE json_type(value, '$.threadId') = 'text';
--> statement-breakpoint
ALTER TABLE dispatch_records ADD created_at integer;
--> statement-breakpoint
UPDATE dispatch_records SET created_at = json_extract(value, '$.createdAt'), value = json_remove(value, '$.createdAt')
WHERE json_type(value, '$.createdAt') IN ('integer','real') AND json_extract(value, '$.createdAt') BETWEEN -9007199254740991 AND 9007199254740991 AND CAST(json_extract(value, '$.createdAt') AS INTEGER) = json_extract(value, '$.createdAt');
--> statement-breakpoint
ALTER TABLE dispatch_records ADD dispatched_at integer;
--> statement-breakpoint
UPDATE dispatch_records SET dispatched_at = json_extract(value, '$.dispatchedAt'), value = json_remove(value, '$.dispatchedAt')
WHERE json_type(value, '$.dispatchedAt') IN ('integer','real') AND json_extract(value, '$.dispatchedAt') BETWEEN -9007199254740991 AND 9007199254740991 AND CAST(json_extract(value, '$.dispatchedAt') AS INTEGER) = json_extract(value, '$.dispatchedAt');
--> statement-breakpoint
ALTER TABLE dispatch_records ADD lifecycle_checked_at integer;
--> statement-breakpoint
UPDATE dispatch_records SET lifecycle_checked_at = json_extract(value, '$.lifecycleCheckedAt'), value = json_remove(value, '$.lifecycleCheckedAt')
WHERE json_type(value, '$.lifecycleCheckedAt') IN ('integer','real') AND json_extract(value, '$.lifecycleCheckedAt') BETWEEN -9007199254740991 AND 9007199254740991 AND CAST(json_extract(value, '$.lifecycleCheckedAt') AS INTEGER) = json_extract(value, '$.lifecycleCheckedAt');
--> statement-breakpoint
ALTER TABLE dispatch_records ADD retry_after integer;
--> statement-breakpoint
UPDATE dispatch_records SET retry_after = json_extract(value, '$.retryAfter'), value = json_remove(value, '$.retryAfter')
WHERE json_type(value, '$.retryAfter') IN ('integer','real') AND json_extract(value, '$.retryAfter') BETWEEN -9007199254740991 AND 9007199254740991 AND CAST(json_extract(value, '$.retryAfter') AS INTEGER) = json_extract(value, '$.retryAfter');
--> statement-breakpoint
ALTER TABLE dispatch_records ADD retirement_reason text;
--> statement-breakpoint
UPDATE dispatch_records SET retirement_reason = json_extract(value, '$.retirement.reason'), value = json_remove(value, '$.retirement.reason')
WHERE json_type(value, '$.retirement.reason') = 'text';
--> statement-breakpoint
ALTER TABLE dispatch_records ADD retirement_at integer;
--> statement-breakpoint
UPDATE dispatch_records SET retirement_at = json_extract(value, '$.retirement.at'), value = json_remove(value, '$.retirement.at')
WHERE json_type(value, '$.retirement.at') IN ('integer','real') AND json_extract(value, '$.retirement.at') BETWEEN -9007199254740991 AND 9007199254740991 AND CAST(json_extract(value, '$.retirement.at') AS INTEGER) = json_extract(value, '$.retirement.at');
--> statement-breakpoint
ALTER TABLE dispatch_records ADD retirement_eligible_at integer;
--> statement-breakpoint
UPDATE dispatch_records SET retirement_eligible_at = json_extract(value, '$.retirement.eligibleAt'), value = json_remove(value, '$.retirement.eligibleAt')
WHERE json_type(value, '$.retirement.eligibleAt') IN ('integer','real') AND json_extract(value, '$.retirement.eligibleAt') BETWEEN -9007199254740991 AND 9007199254740991 AND CAST(json_extract(value, '$.retirement.eligibleAt') AS INTEGER) = json_extract(value, '$.retirement.eligibleAt');
--> statement-breakpoint
CREATE INDEX dispatch_records_thread ON dispatch_records(scope, thread_id);
--> statement-breakpoint
CREATE INDEX dispatch_records_issue ON dispatch_records(scope, issue_key);
--> statement-breakpoint
CREATE INDEX dispatch_records_retry ON dispatch_records(scope, retry_after);
--> statement-breakpoint
ALTER TABLE dispatch_state ADD reset_generation text;
--> statement-breakpoint
UPDATE dispatch_state SET reset_generation = json_extract(value, '$.resetGeneration'), value = json_remove(value, '$.resetGeneration')
WHERE json_type(value, '$.resetGeneration') = 'text';
--> statement-breakpoint
ALTER TABLE dispatch_state ADD discovery_cycle_at integer;
--> statement-breakpoint
UPDATE dispatch_state SET discovery_cycle_at = json_extract(value, '$.discoveryCycleAt'), value = json_remove(value, '$.discoveryCycleAt')
WHERE json_type(value, '$.discoveryCycleAt') IN ('integer','real') AND json_extract(value, '$.discoveryCycleAt') BETWEEN -9007199254740991 AND 9007199254740991 AND CAST(json_extract(value, '$.discoveryCycleAt') AS INTEGER) = json_extract(value, '$.discoveryCycleAt');
--> statement-breakpoint
ALTER TABLE dispatch_state ADD discovery_checked_at integer;
--> statement-breakpoint
UPDATE dispatch_state SET discovery_checked_at = json_extract(value, '$.discoveryCheckedAt'), value = json_remove(value, '$.discoveryCheckedAt')
WHERE json_type(value, '$.discoveryCheckedAt') IN ('integer','real') AND json_extract(value, '$.discoveryCheckedAt') BETWEEN -9007199254740991 AND 9007199254740991 AND CAST(json_extract(value, '$.discoveryCheckedAt') AS INTEGER) = json_extract(value, '$.discoveryCheckedAt');
--> statement-breakpoint
ALTER TABLE dispatch_state ADD intake_health text;
--> statement-breakpoint
UPDATE dispatch_state SET intake_health = json_extract(value, '$.intakeHealth'), value = json_remove(value, '$.intakeHealth')
WHERE json_type(value, '$.intakeHealth') = 'text';
