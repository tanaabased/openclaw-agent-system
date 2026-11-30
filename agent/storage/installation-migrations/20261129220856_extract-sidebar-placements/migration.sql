-- Verify ownership and JSON types before removing the promoted fields.
CREATE TEMP TABLE sidebar_placements_payload_check (
  invalid INTEGER CONSTRAINT sidebar_placements_payload_invalid CHECK (invalid = 0)
);
--> statement-breakpoint
INSERT INTO sidebar_placements_payload_check SELECT EXISTS (
  SELECT 1 FROM sidebar_placements
  WHERE json_type(value, '$.name') IS NOT 'text'
     OR coalesce(json_type(value, '$.sectionId'), 'text') <> 'text'
);
--> statement-breakpoint
DROP TABLE sidebar_placements_payload_check;
--> statement-breakpoint
CREATE TABLE new_sidebar_placements (
  scope text PRIMARY KEY NOT NULL,
  name text NOT NULL,
  section_id text,
  value text NOT NULL
);
--> statement-breakpoint
INSERT INTO new_sidebar_placements (scope, name, section_id, value)
SELECT scope,
       json_extract(value, '$.name'),
       json_extract(value, '$.sectionId'),
       json_remove(value, '$.name', '$.sectionId')
FROM sidebar_placements ORDER BY rowid;
--> statement-breakpoint
DROP TABLE sidebar_placements;
--> statement-breakpoint
ALTER TABLE new_sidebar_placements RENAME TO sidebar_placements;
