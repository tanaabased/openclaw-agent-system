-- Verify ownership and JSON types before removing the promoted fields.
CREATE TEMP TABLE pickup_enrollments_payload_check (
  invalid INTEGER CONSTRAINT pickup_enrollments_payload_invalid CHECK (invalid = 0)
);
--> statement-breakpoint
INSERT INTO pickup_enrollments_payload_check SELECT EXISTS (
  SELECT 1 FROM pickup_enrollments
  WHERE json_type(value, '$.enrollment.runtime') IS NOT 'text'
     OR json_extract(value, '$.enrollment.runtime') IS NOT runtime
     OR json_type(value, '$.enrollment.scope') IS NOT 'text'
     OR json_extract(value, '$.enrollment.scope') IS NOT scope
     OR json_type(value, '$.enrollment.id') IS NOT 'text'
     OR json_type(value, '$.instanceId') IS NOT 'text'
     OR json_type(value, '$.timezone') IS NOT 'text'
     OR coalesce(json_type(value, '$.nativeId'), 'text') <> 'text'
     OR coalesce(json_type(value, '$.enrollment.startedAt'), '') NOT IN ('integer', 'real')
     OR json_extract(value, '$.enrollment.startedAt') NOT BETWEEN 0 AND 9007199254740991
     OR json_extract(value, '$.enrollment.startedAt') <> CAST(json_extract(value, '$.enrollment.startedAt') AS INTEGER)
);
--> statement-breakpoint
DROP TABLE pickup_enrollments_payload_check;
--> statement-breakpoint
CREATE TABLE new_pickup_enrollments (
  runtime text NOT NULL,
  scope text NOT NULL,
  enrollment_id text NOT NULL,
  instance_id text NOT NULL,
  native_id text,
  timezone text NOT NULL,
  started_at integer NOT NULL,
  value text NOT NULL,
  PRIMARY KEY (runtime, scope)
);
--> statement-breakpoint
INSERT INTO new_pickup_enrollments (runtime, scope, enrollment_id, instance_id, native_id, timezone, started_at, value)
SELECT runtime,
       scope,
       json_extract(value, '$.enrollment.id'),
       json_extract(value, '$.instanceId'),
       json_extract(value, '$.nativeId'),
       json_extract(value, '$.timezone'),
       json_extract(value, '$.enrollment.startedAt'),
       json_remove(value, '$.enrollment.id', '$.instanceId', '$.nativeId', '$.timezone', '$.enrollment.startedAt', '$.enrollment.runtime', '$.enrollment.scope')
FROM pickup_enrollments ORDER BY rowid;
--> statement-breakpoint
DROP TABLE pickup_enrollments;
--> statement-breakpoint
ALTER TABLE new_pickup_enrollments RENAME TO pickup_enrollments;
