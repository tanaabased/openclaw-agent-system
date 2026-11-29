-- Reject malformed promoted fields before SQLite can coerce or discard them.
CREATE TEMP TABLE automation_reports_payload_check (
  invalid INTEGER CONSTRAINT automation_reports_payload_invalid CHECK (invalid = 0)
);
--> statement-breakpoint
INSERT INTO automation_reports_payload_check SELECT EXISTS (
  SELECT 1 FROM automation_reports WHERE json_type(value, '$.input.id') IS NOT 'text' OR json_type(value, '$.input.startedAt') IS NOT 'text'
     OR json_type(value, '$.input.outcome') IS NOT 'text'
);
--> statement-breakpoint
DROP TABLE automation_reports_payload_check;
--> statement-breakpoint
CREATE TABLE new_automation_reports (
  execution_id text PRIMARY KEY NOT NULL, state text NOT NULL, completed_at text, automation_id text NOT NULL,
  started_at text NOT NULL, outcome text NOT NULL, value text NOT NULL
);
--> statement-breakpoint
INSERT INTO new_automation_reports(execution_id, state, completed_at, automation_id, started_at, outcome, value)
SELECT execution_id, state, completed_at, json_extract(value, '$.input.id'), json_extract(value, '$.input.startedAt'), json_extract(value, '$.input.outcome'),
       json_remove(value, '$.input.id', '$.input.startedAt', '$.input.outcome')
FROM automation_reports ORDER BY rowid;
--> statement-breakpoint
DROP TABLE automation_reports;
--> statement-breakpoint
ALTER TABLE new_automation_reports RENAME TO automation_reports;
--> statement-breakpoint
CREATE INDEX `automation_reports_recovery` ON `automation_reports` (`execution_id`) WHERE not ("automation_reports"."state" in ('delivered', 'failed')) or "automation_reports"."completed_at" is null;
--> statement-breakpoint
CREATE INDEX `automation_reports_expiry` ON `automation_reports` (coalesce(julianday("completed_at"), 0)) WHERE "automation_reports"."state" in ('delivered', 'failed');
