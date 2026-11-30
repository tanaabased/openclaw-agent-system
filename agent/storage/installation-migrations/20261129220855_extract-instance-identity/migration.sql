-- Verify ownership and JSON types before removing the promoted fields.
CREATE TEMP TABLE instances_payload_check (
  invalid INTEGER CONSTRAINT instances_payload_invalid CHECK (invalid = 0)
);
--> statement-breakpoint
INSERT INTO instances_payload_check SELECT EXISTS (
  SELECT 1 FROM instances
  WHERE json_type(value, '$.instanceId') IS NOT 'text'
     OR json_extract(value, '$.instanceId') IS NOT id
     OR json_type(value, '$.displayName') IS NOT 'text'
);
--> statement-breakpoint
DROP TABLE instances_payload_check;
--> statement-breakpoint
CREATE TABLE new_instances (
  id text PRIMARY KEY NOT NULL,
  display_name text NOT NULL,
  value text NOT NULL
);
--> statement-breakpoint
INSERT INTO new_instances (id, display_name, value)
SELECT id,
       json_extract(value, '$.displayName'),
       json_remove(value, '$.displayName', '$.instanceId')
FROM instances ORDER BY rowid;
--> statement-breakpoint
DROP TABLE instances;
--> statement-breakpoint
ALTER TABLE new_instances RENAME TO instances;
