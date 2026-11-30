-- Only discard the JSON version and repeated ID after verifying both.
CREATE TEMP TABLE repository_payload_check (
  invalid INTEGER CONSTRAINT managed_repository_payload_invalid CHECK (invalid = 0)
);
--> statement-breakpoint
INSERT INTO repository_payload_check SELECT EXISTS (
  SELECT 1 FROM managed_repositories AS repo
  WHERE json_type(value, '$.version') NOT IN ('integer', 'real')
     OR json_extract(value, '$.version') IS NOT 1
     OR json_type(value, '$.repositoryId') IS NOT 'text'
     OR json_extract(value, '$.repositoryId') IS NOT id
     OR json_type(value, '$.source') IS NOT 'text'
     OR json_type(value, '$.path') IS NOT 'text'
     OR json_type(value, '$.temporaryPath') IS NOT NULL AND json_type(value, '$.temporaryPath') <> 'text'
     OR (SELECT count(*) FROM json_each(repo.value)) <> 4 + (json_type(value, '$.temporaryPath') IS NOT NULL)
);
--> statement-breakpoint
DROP TABLE repository_payload_check;
--> statement-breakpoint
CREATE TABLE new_managed_repositories (
  root text NOT NULL,
  id text NOT NULL,
  source text NOT NULL,
  path text NOT NULL,
  temporary_path text,
  CONSTRAINT managed_repositories_pk PRIMARY KEY (root, id)
);
--> statement-breakpoint
INSERT INTO new_managed_repositories (root, id, source, path, temporary_path)
SELECT root, id, json_extract(value, '$.source'), json_extract(value, '$.path'), json_extract(value, '$.temporaryPath')
FROM managed_repositories ORDER BY rowid;
--> statement-breakpoint
DROP TABLE managed_repositories;
--> statement-breakpoint
ALTER TABLE new_managed_repositories RENAME TO managed_repositories;
