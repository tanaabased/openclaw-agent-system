-- Reject malformed promoted fields before SQLite can coerce or discard them.
CREATE TEMP TABLE automation_threads_payload_check (
  invalid INTEGER CONSTRAINT automation_threads_payload_invalid CHECK (invalid = 0)
);
--> statement-breakpoint
INSERT INTO automation_threads_payload_check SELECT EXISTS (
  SELECT 1 FROM automation_threads WHERE json_type(value, '$.key') IS NOT 'text' OR json_extract(value, '$.key') IS NOT id
     OR coalesce(json_type(value, '$.nativeId'), 'text') <> 'text' OR coalesce(json_type(value, '$.generation'), 'text') <> 'text'
     OR coalesce(json_type(value, '$.retiredId'), 'text') <> 'text' OR json_type(value, '$.phase') IS NOT 'text'
);
--> statement-breakpoint
DROP TABLE automation_threads_payload_check;
--> statement-breakpoint
CREATE TABLE new_automation_threads (
  scope text NOT NULL, id text NOT NULL, value text NOT NULL, native_id text, generation text, retired_id text,
  phase text NOT NULL, CONSTRAINT automation_threads_pk PRIMARY KEY(scope, id)
);
--> statement-breakpoint
INSERT INTO new_automation_threads(scope, id, value, native_id, generation, retired_id, phase)
SELECT scope, id, json_remove(value, '$.key', '$.nativeId', '$.generation', '$.retiredId', '$.phase'),
       json_extract(value, '$.nativeId'), json_extract(value, '$.generation'), json_extract(value, '$.retiredId'), json_extract(value, '$.phase')
FROM automation_threads ORDER BY rowid;
--> statement-breakpoint
DROP TABLE automation_threads;
--> statement-breakpoint
ALTER TABLE new_automation_threads RENAME TO automation_threads;
