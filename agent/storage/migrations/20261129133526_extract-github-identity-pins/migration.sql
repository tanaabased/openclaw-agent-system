-- Refuse to discard extra fields or coerce non-string pin identities during the copy.
CREATE TEMP TABLE pin_payload_check (
  invalid INTEGER CONSTRAINT github_identity_pin_payload_invalid CHECK (invalid = 0)
);
--> statement-breakpoint
INSERT INTO pin_payload_check SELECT EXISTS (
  SELECT 1 FROM github_identity_pins AS pin
  WHERE json_type(value, '$.nodeId') IS NOT 'text'
     OR json_type(value, '$.login') IS NOT 'text'
     OR json_type(value, '$.type') IS NOT 'text'
     OR (SELECT count(*) FROM json_each(pin.value)) <> 3
);
--> statement-breakpoint
DROP TABLE pin_payload_check;
--> statement-breakpoint
CREATE TABLE new_github_identity_pins (
  scope text NOT NULL,
  id text NOT NULL,
  node_id text NOT NULL,
  login text NOT NULL,
  type text NOT NULL,
  CONSTRAINT github_identity_pins_pk PRIMARY KEY (scope, id)
);
--> statement-breakpoint
INSERT INTO new_github_identity_pins (scope, id, node_id, login, type)
SELECT scope, id, json_extract(value, '$.nodeId'), json_extract(value, '$.login'), json_extract(value, '$.type')
FROM github_identity_pins ORDER BY rowid;
--> statement-breakpoint
DROP TABLE github_identity_pins;
--> statement-breakpoint
ALTER TABLE new_github_identity_pins RENAME TO github_identity_pins;
