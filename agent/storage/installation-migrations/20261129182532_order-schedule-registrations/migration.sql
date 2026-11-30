-- Preserve journal order and the exact contents of isolated malformed records.
ALTER TABLE automation_registrations ADD position integer NOT NULL DEFAULT 0;
--> statement-breakpoint
WITH ordered AS MATERIALIZED (SELECT rowid AS rid, row_number() OVER (PARTITION BY scope ORDER BY rowid) - 1 AS pos FROM automation_registrations)
UPDATE automation_registrations SET position = (SELECT pos FROM ordered WHERE rid = automation_registrations.rowid);
--> statement-breakpoint
CREATE UNIQUE INDEX automation_registrations_position ON automation_registrations(scope, position);
