-- Reject malformed promoted fields before SQLite can coerce or discard them.
CREATE TEMP TABLE automation_registrations_payload_check (
  invalid INTEGER CONSTRAINT automation_registrations_payload_invalid CHECK (invalid = 0)
);
--> statement-breakpoint
INSERT INTO automation_registrations_payload_check SELECT EXISTS (
  SELECT 1 FROM automation_registrations WHERE json_type(value, '$.id') IS NOT 'text' OR json_extract(value, '$.id') IS NOT id
     OR coalesce(json_type(value, '$.removed'), '') NOT IN ('true', 'false')
     OR coalesce(json_type(value, '$.nativeId'), 'text') <> 'text'
     OR (json_type(value, '$.definition') IS NOT NULL AND
         (json_type(value, '$.nativeId') IS NOT 'text' OR json_type(value, '$.generation') IS NOT NULL
          OR json_type(value, '$.anchorMs') IS NOT NULL OR json_type(value, '$.pending') IS NOT NULL))
     OR (json_type(value, '$.definition') IS NULL AND
         (coalesce(json_type(value, '$.generation'), '') NOT IN ('integer', 'real')
          OR CAST(json_extract(value, '$.generation') AS INTEGER) IS NOT json_extract(value, '$.generation')
          OR coalesce(json_type(value, '$.anchorMs'), '') NOT IN ('integer', 'real')))
     OR (json_type(value, '$.retired') IS NOT NULL AND
         (coalesce(json_type(value, '$.retired.atMs'), '') NOT IN ('integer', 'real')
          OR CAST(json_extract(value, '$.retired.atMs') AS INTEGER) IS NOT json_extract(value, '$.retired.atMs')))
     OR (json_type(value, '$.pending') IS NOT NULL AND
         coalesce(json_extract(value, '$.pending.kind'), '') NOT IN ('create', 'update'))
);
--> statement-breakpoint
DROP TABLE automation_registrations_payload_check;
--> statement-breakpoint
CREATE TABLE new_automation_registrations (
  scope text NOT NULL, id text NOT NULL, value text NOT NULL,
  native_id text, removed integer NOT NULL, retired_at_ms integer,
  generation integer, anchor_ms real, pending_kind text,
  CONSTRAINT automation_registrations_pk PRIMARY KEY (scope, id)
);
--> statement-breakpoint
INSERT INTO new_automation_registrations (scope, id, value, native_id, removed, retired_at_ms, generation, anchor_ms, pending_kind)
SELECT scope, id, json_remove(value, '$.id', '$.nativeId', '$.removed', '$.retired.atMs', '$.generation', '$.anchorMs', '$.pending.kind'),
       json_extract(value, '$.nativeId'), json_extract(value, '$.removed'), json_extract(value, '$.retired.atMs'),
       json_extract(value, '$.generation'), json_extract(value, '$.anchorMs'), json_extract(value, '$.pending.kind')
FROM automation_registrations ORDER BY rowid;
--> statement-breakpoint
DROP TABLE automation_registrations;
--> statement-breakpoint
ALTER TABLE new_automation_registrations RENAME TO automation_registrations;
--> statement-breakpoint
CREATE INDEX automation_registrations_native ON automation_registrations(scope, native_id);
