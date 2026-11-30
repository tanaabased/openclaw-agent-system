-- Verify ownership and JSON types before removing the promoted fields.
CREATE TEMP TABLE direct_entries_payload_check (
  invalid INTEGER CONSTRAINT direct_entries_payload_invalid CHECK (invalid = 0)
);
--> statement-breakpoint
INSERT INTO direct_entries_payload_check SELECT EXISTS (
  SELECT 1 FROM direct_entries
  WHERE kind NOT IN ('implementation','native-retirement')
     OR (kind = 'implementation' AND (
           json_type(value, '$.id') IS NOT 'text' OR json_extract(value, '$.id') IS NOT id
        OR json_type(value, '$.target') IS NOT 'text'
        OR json_type(value, '$.repositoryId') IS NOT 'text'
        OR json_type(value, '$.subjectId') IS NOT 'text'))
     OR (kind = 'native-retirement' AND (
           json_type(value, '$.digest') IS NOT 'text' OR json_extract(value, '$.digest') IS NOT id
        OR coalesce(json_type(value, '$.at'), '') NOT IN ('integer', 'real')
        OR coalesce(json_type(value, '$.archived'), 'true') <> 'true'))
);
--> statement-breakpoint
DROP TABLE direct_entries_payload_check;
--> statement-breakpoint
CREATE TABLE new_direct_entries (
  scope text NOT NULL,
  kind text NOT NULL,
  id text NOT NULL,
  implementation_target text,
  repository_id text,
  subject_id text,
  attempted_at real,
  archived integer,
  value text NOT NULL,
  PRIMARY KEY (scope, kind, id)
);
--> statement-breakpoint
INSERT INTO new_direct_entries (scope, kind, id, implementation_target, repository_id, subject_id, attempted_at, archived, value)
SELECT scope,
       kind,
       id,
       CASE WHEN kind = 'implementation' THEN json_extract(value, '$.target') END,
       CASE WHEN kind = 'implementation' THEN json_extract(value, '$.repositoryId') END,
       CASE WHEN kind = 'implementation' THEN json_extract(value, '$.subjectId') END,
       CASE WHEN kind = 'native-retirement' THEN json_extract(value, '$.at') END,
       CASE WHEN kind = 'native-retirement' THEN json_extract(value, '$.archived') END,
       CASE WHEN kind = 'implementation' THEN json_remove(value, '$.id', '$.target', '$.repositoryId', '$.subjectId')
            ELSE json_remove(value, '$.digest', '$.at', '$.archived') END
FROM direct_entries ORDER BY rowid;
--> statement-breakpoint
DROP TABLE direct_entries;
--> statement-breakpoint
ALTER TABLE new_direct_entries RENAME TO direct_entries;
