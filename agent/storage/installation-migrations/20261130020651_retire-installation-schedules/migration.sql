-- Only Install can verify a populated cross-database transfer. A fresh schema is already empty.
CREATE TEMP TABLE IF NOT EXISTS verified_schedule_scopes (scope TEXT PRIMARY KEY);
--> statement-breakpoint
CREATE TEMP TABLE schedule_transfer_check (invalid INTEGER CONSTRAINT unverified_schedule_transfer CHECK (invalid=0));
--> statement-breakpoint
INSERT INTO schedule_transfer_check SELECT EXISTS (
  SELECT scope FROM automation_state EXCEPT SELECT scope FROM temp.verified_schedule_scopes
) OR EXISTS (
  SELECT scope FROM automation_registrations EXCEPT SELECT scope FROM temp.verified_schedule_scopes
);
--> statement-breakpoint
DROP TABLE schedule_transfer_check;
--> statement-breakpoint
DROP TABLE temp.verified_schedule_scopes;
--> statement-breakpoint
DROP INDEX `automation_registrations_position`;--> statement-breakpoint
DROP INDEX `automation_registrations_native`;--> statement-breakpoint
DROP TABLE `automation_registrations`;--> statement-breakpoint
DROP TABLE `automation_state`;