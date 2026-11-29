ALTER TABLE assignment_claims RENAME TO legacy_assignment_claims;
--> statement-breakpoint
CREATE TABLE assignment_claims (
  id text NOT NULL,
  instance_id text NOT NULL,
  first_pass text NOT NULL,
  attempted integer NOT NULL,
  comment_id integer,
  winner_id integer,
  cleanup_pending integer,
  cleaned integer,
  value text NOT NULL,
  PRIMARY KEY (id)
);
--> statement-breakpoint
INSERT INTO assignment_claims (id, instance_id, first_pass, attempted, comment_id, winner_id, cleanup_pending, cleaned, value)
SELECT id,
       json_extract(value, '$.instanceId'),
       json_extract(value, '$.firstPass'),
       json_extract(value, '$.attempted'),
       json_extract(value, '$.commentId'),
       json_extract(value, '$.winnerId'),
       json_extract(value, '$.cleanupPending'),
       json_extract(value, '$.cleaned'),
       json_remove(value, '$.instanceId', '$.firstPass', '$.attempted', '$.commentId', '$.winnerId', '$.cleanupPending', '$.cleaned')
FROM legacy_assignment_claims ORDER BY rowid;
--> statement-breakpoint
DROP TABLE legacy_assignment_claims;
