-- Reject malformed promoted fields before SQLite can coerce or discard them.
CREATE TEMP TABLE automation_state_payload_check (
  invalid INTEGER CONSTRAINT automation_state_payload_invalid CHECK (invalid = 0)
);
--> statement-breakpoint
INSERT INTO automation_state_payload_check SELECT EXISTS (
  SELECT 1 FROM automation_state WHERE json_type(data, '$.binding') IS NOT NULL AND
    (json_type(data, '$.binding.workspace') IS NOT 'text' OR json_type(data, '$.binding.codexHome') IS NOT 'text'
     OR json_type(data, '$.binding.agentId') IS NOT 'text' OR (SELECT count(*) FROM json_each(automation_state.data, '$.binding')) <> 3)
);
--> statement-breakpoint
DROP TABLE automation_state_payload_check;
--> statement-breakpoint
ALTER TABLE automation_state ADD codex_home text;
--> statement-breakpoint
ALTER TABLE automation_state ADD workspace text;
--> statement-breakpoint
ALTER TABLE automation_state ADD agent_id text;
--> statement-breakpoint
UPDATE automation_state SET codex_home=json_extract(data, '$.binding.codexHome'), workspace=json_extract(data, '$.binding.workspace'),
    agent_id=json_extract(data, '$.binding.agentId'), data=json_remove(data, '$.binding') WHERE json_type(data, '$.binding') IS NOT NULL;
