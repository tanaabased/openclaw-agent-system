# OpenClaw Automation Recovery Example

Check how an offline scheduler fails, then synchronize two jobs and repair changed
routing with Doctor and Install. Restart the Gateway and complete the prompt using
the same job IDs. Finally, remove the command job and its ownership record while
preserving the unrelated prompt.

## What Belongs Here

- Offline diagnostics with an actionable connectivity recovery.
- Consistent job names in Doctor and Install, read-only drift inspection, explicit repair, and preservation of both changed and unrelated native job identities.
- Restored routing after restart and a completed prompt in the owning native context.
- A delivered command report preserved across restart without rerunning the command.
- Retirement after declaration removal and native deletion, without recreating the job or blocking the unrelated prompt.

## What Does Not Belong Here

- Ordinary command/prompt execution and repeat synchronization: [automations](../openclaw-automation-command/README.md).
- Notification pause/resume: [notification scheduling](../openclaw-notifications-scheduling/README.md).

## Notes

- Strict AIMock supplies responses; the Gateway, scheduler, repair, and restart remain real.
- The prompt must receive the persisted report as history without rerunning the command. Pending and uncertain delivery permutations remain in source tests.
- Removing the last reporting command leaves a stale tool grant until Install reconciles it. Retirement checks that drift before repair, without another model turn or Gateway restart.

## Setup

```bash
# should prepare the packed plugin and strict scheduled-prompt fixture
openclaw-setup --workspace "$TMPDIR/main" --agent-system "$AGENT_SYSTEM_PACKAGE" --needs-secret-service
openclaw-aimock prepare --scenario openclaw-automation-recovery

# should complete local installation and report deferred scheduler work before startup
cd "$GITHUB_WORKSPACE/examples/openclaw-automation-recovery"
install_status=0
openclaw agent-system install --yes --json > "$TMPDIR/offline-install.json" || install_status=$?
test "$install_status" -eq 2
jq -e '.status == "partial" and any(.outcomes[]; .component == "agent" and .status == "created") and any(.outcomes[]; .code == "automation-sync-deferred" and .status == "deferred")' "$TMPDIR/offline-install.json"

# should report one informational recovery message for incomplete read-only inspection
cd "$GITHUB_WORKSPACE/examples/openclaw-automation-recovery"
doctor_status=0
NO_COLOR=1 openclaw agent-system doctor > "$TMPDIR/offline-doctor.txt" 2> "$TMPDIR/offline-doctor.stderr" || doctor_status=$?
test "$doctor_status" -eq 2
grep -F 'partial' "$TMPDIR/offline-doctor.txt"
grep -E '^automation[[:space:]]+unavailable' "$TMPDIR/offline-doctor.txt"
test "$(grep -Fc 'gateway unreachable' "$TMPDIR/offline-doctor.stderr")" -eq 1


# should group an unavailable gateway failure with evidence and recovery before startup
cd "$GITHUB_WORKSPACE/examples/openclaw-automation-recovery"
sync_status=0
NO_COLOR=1 openclaw agent-system automations sync >"$TMPDIR/offline-sync.stdout" 2>"$TMPDIR/offline-sync.stderr" || sync_status=$?
test "$sync_status" -eq 1
test "$(grep -Fc '✖ error' "$TMPDIR/offline-sync.stderr")" -eq 1
grep -F 'code=automation-gateway-unavailable' "$TMPDIR/offline-sync.stderr"
grep -F 'gateway diagnostic:' "$TMPDIR/offline-sync.stderr"
grep -F 'restore gateway connectivity' "$TMPDIR/offline-sync.stderr"


# should start the gateway for native recovery checks
openclaw config set plugins.entries.agent-system.hooks.allowConversationAccess true --strict-json
OPENCLAW_LOG_LEVEL=debug openclaw-gateway start

# should enroll command reporting only after the offline scheduler diagnostic is complete
cd "$GITHUB_WORKSPACE/examples/openclaw-automation-recovery"
node --input-type=module -e 'import fs from "node:fs"; import {parse,stringify} from "yaml"; const jobs=parse(fs.readFileSync("automations.yaml","utf8")); jobs.find(({id})=>id==="identity").thread={id:"automation-status",name:"Automation status"}; fs.writeFileSync("automations.yaml",stringify(jobs));'
openclaw agent-system install --yes --json
```

## Testing

```bash
# should synchronize both jobs without duplicating native identities or routing
cd "$GITHUB_WORKSPACE/examples/openclaw-automation-recovery"
openclaw agent-system automations sync --json | jq -e '.status == "synchronized"'
openclaw agent-system automations list --json | tee "$TMPDIR/automation-before.json" | jq -e '.jobs as $jobs | .status == "aligned" and all(["identity","prompt"][]; . as $id | ([$jobs[] | select(.id == $id and .nativeEnabled == true)] | length) == 1) and any(.jobs[]; .id == "prompt" and (.routing | startswith("session:agent:")))'
jq -S '[.jobs[] | select(.id == "identity" or .id == "prompt") | {id, nativeId, routing}] | sort_by(.id)' "$TMPDIR/automation-before.json" > "$TMPDIR/automation-identities.json"

# should distinguish shared-chat jobs with matching scheduler names in doctor and install
cd "$GITHUB_WORKSPACE/examples/openclaw-automation-recovery"
NO_COLOR=1 openclaw agent-system doctor | tee "$TMPDIR/automation-doctor.txt"
NO_COLOR=1 openclaw agent-system install --yes | tee "$TMPDIR/automation-install.txt"
for report in "$TMPDIR/automation-doctor.txt" "$TMPDIR/automation-install.txt"; do
  grep -F 'name: AUTOMATION-RECOVERY-TANAABOT:' "$report"
  grep -F 'IDENTITY' "$report"
  grep -F 'PROMPT' "$report"
done

# should diagnose native drift without repair and reinstall the same jobs
cd "$GITHUB_WORKSPACE/examples/openclaw-automation-recovery"
native=$(jq -er '.jobs[] | select(.id == "prompt") | .nativeId' "$TMPDIR/automation-before.json")
openclaw cron edit "$native" --thinking high --json | jq -e '.payload.thinking == "high"'
status=0
openclaw agent-system doctor --json > "$TMPDIR/automation-drift.json" || status=$?
test "$status" -eq 1
jq -e 'any(.findings[]; .component == "automations" and .code == "automation-drift" and .status == "drift")' "$TMPDIR/automation-drift.json"
openclaw-fixture-gateway cron.get --params "$(jq -nc --arg id "$native" '{id:$id}')" --json | jq -e '.payload.thinking == "high"'
openclaw agent-system install --yes --json | jq -e 'any(.outcomes[]; .component == "automations" and .status == "updated")'
openclaw agent-system automations list --json | tee "$TMPDIR/automation-reconciled.json" | jq -e '.status == "aligned"'
jq -S '[.jobs[] | select(.id == "identity" or .id == "prompt") | {id, nativeId, routing}] | sort_by(.id)' "$TMPDIR/automation-reconciled.json" | diff - "$TMPDIR/automation-identities.json"

# should deliver one successful command report before restart
trap 'result=$?; if test "$result" -ne 0; then curl --silent --show-error --max-time 5 http://127.0.0.1:4010/proof/diagnostics | jq "{scenario, failed, requests: [.requests[-5:][]? | {status, matched, checks}]}" >&2 || true; fi; exit "$result"' EXIT
cd "$GITHUB_WORKSPACE/examples/openclaw-automation-recovery"
run_id=$(openclaw agent-system automations run identity --json | jq -er 'select(.status == "queued") | .runId | strings')
node "$GITHUB_WORKSPACE/scripts/wait-for-automation-run.mjs" identity "$run_id"
deadline=$((SECONDS + 120))
while test "$SECONDS" -lt "$deadline"; do
  remaining=$((deadline - SECONDS))
  test "$remaining" -gt 0 || break
  timeout --signal=TERM --kill-after=5 "$remaining" openclaw agent-system automations runs identity --json > "$TMPDIR/recovered-report.json"
  if jq -e 'any(.reports[]; .status == "delivered" or .status == "failed" or .status == "uncertain")' "$TMPDIR/recovered-report.json" >/dev/null; then break; fi
  sleep 2
done
jq -e 'if any(.reports[]; .status == "delivered" and .effective.model == "aimock/gpt-5.5") then true
else error({reportCount: (.reports | length),
  deliveredCount: ([.reports[] | select(.status == "delivered")] | length),
  expectedModelCount: ([.reports[] | select(.effective.model == "aimock/gpt-5.5")] | length),
  reports: [.reports[:10][] | {status, code}]} | tojson)
end' "$TMPDIR/recovered-report.json"
jq -er '.reports[] | select(.status == "delivered") | .executionId' "$TMPDIR/recovered-report.json" >/dev/null
curl --fail --silent --show-error http://127.0.0.1:4010/proof/reasoning | jq -e 'length > 0 and all(.[]; (.model == "gpt-5.5" or .model == "aimock/gpt-5.5") and .effort == "medium")'
test "$(wc -l < identity.runs | tr -d ' ')" = 1

# should preserve the report across restart and complete a prompt in the owning agent context
cd "$GITHUB_WORKSPACE/examples/openclaw-automation-recovery"
openclaw-gateway stop --timeout 340
OPENCLAW_LOG_LEVEL=debug openclaw-gateway start
openclaw agent-system automations runs identity --json | jq -e --arg id "$(jq -er '.reports[] | select(.status == "delivered") | .executionId' "$TMPDIR/recovered-report.json")" 'any(.reports[]; .executionId == $id and .status == "delivered")'
test -d "$OPENCLAW_STATE_DIR/agent-system-storage"
test ! -e "$OPENCLAW_STATE_DIR/agent-system-automations/reports"
chat=$(jq -er '.jobs[] | select(.id == "identity") | .routing | sub("^session:"; "")' "$TMPDIR/automation-before.json")
message_id=$(jq -er '.reports[] | select(.status == "delivered") | .messageId' "$TMPDIR/recovered-report.json")
openclaw-fixture-gateway chat.history --params "$(jq -nc --arg key "$chat" '{sessionKey:$key,limit:100,maxChars:100000}')" --json | jq -e --arg id "$message_id" 'any(.messages[]; .__openclaw.id == $id and .role == "assistant")'
test "$(wc -l < identity.runs | tr -d ' ')" = 1
openclaw agent-system automations sync --json | jq -e '.status == "synchronized" and all(.outcomes[]; .status == "unchanged")'
openclaw agent-system automations list --json | jq -S '[.jobs[] | select(.id == "identity" or .id == "prompt") | {id, nativeId, routing}] | sort_by(.id)' | diff - "$TMPDIR/automation-identities.json"
run_id=$(openclaw agent-system automations run prompt --json | jq -er 'select(.status == "queued" and .execution == "unavailable") | .runId | strings')
node "$GITHUB_WORKSPACE/scripts/wait-for-automation-run.mjs" prompt "$run_id"
openclaw-aimock evidence --scenario openclaw-automation-recovery --expected-evidence "$GITHUB_WORKSPACE/examples/openclaw-automation-recovery/expected-evidence.json"

# should retire a deleted undeclared job while preserving the unrelated native identity
cd "$GITHUB_WORKSPACE/examples/openclaw-automation-recovery"
native=$(jq -er '.jobs[] | select(.id == "identity") | .nativeId' "$TMPDIR/automation-before.json")
node --input-type=module -e 'import fs from "node:fs"; import YAML from "yaml"; const file = "automations.yaml"; fs.writeFileSync(file, YAML.stringify(YAML.parse(fs.readFileSync(file, "utf8")).filter(job => job.id !== "identity")));'
openclaw agent-system automations sync --json | jq -e 'any(.outcomes[]; .stepId == "identity" and .code == "automation-disabled-retained")'
openclaw cron rm "$native" --json | jq -e '.removed == true'
openclaw agent-system automations sync --json | jq -e 'any(.outcomes[]; .stepId == "identity" and .code == "automation-retired") and all(.outcomes[]; .status != "created")'
doctor_status=0
openclaw agent-system doctor --json > "$TMPDIR/automation-retired-doctor.json" || doctor_status=$?
if [ "$doctor_status" -ne 0 ]; then
  jq -c '{status, findings: [.findings[] | select(.status == "blocked" or .status == "drift") | {component, stepId, code, status}][:20]}' "$TMPDIR/automation-retired-doctor.json" >&2
fi
test "$doctor_status" -eq 1
jq -e '.status == "drift" and ([.findings[] | select(.status == "blocked" or .status == "drift") | {component, code, status}] == [{component:"tool-access", code:"agent-tool-access-drift", status:"drift"}])' "$TMPDIR/automation-retired-doctor.json"
jq -e 'any(.findings[]; .component == "automations" and .stepId == "identity" and .code == "automation-retired" and .status == "healthy")' "$TMPDIR/automation-retired-doctor.json"
openclaw agent-system install --yes --json | jq -e 'any(.outcomes[]; .component == "tool-access" and .code == "set-agent-tool-access" and .status == "updated") and all(.outcomes[]; .status != "created")'
openclaw agent-system doctor --json | jq -e '.status == "healthy" and any(.findings[]; .component == "automations" and .stepId == "identity" and .code == "automation-retired" and .status == "healthy")'
openclaw agent-system automations list --json | tee "$TMPDIR/automation-retired.json" | jq -e '.status == "aligned" and any(.jobs[]; .id == "identity" and .retired == true and .nativeEnabled == null)'
jq -S '[.jobs[] | select(.id == "prompt") | {id, nativeId, routing}]' "$TMPDIR/automation-before.json" > "$TMPDIR/automation-prompt-identity.json"
jq -S '[.jobs[] | select(.id == "prompt") | {id, nativeId, routing}]' "$TMPDIR/automation-retired.json" | diff - "$TMPDIR/automation-prompt-identity.json"

# should show retirement as a neutral confirmation in doctor and install
cd "$GITHUB_WORKSPACE/examples/openclaw-automation-recovery"
NO_COLOR=1 openclaw agent-system doctor | tee "$TMPDIR/retirement-doctor.txt"
NO_COLOR=1 openclaw agent-system install --yes | tee "$TMPDIR/retirement-install.txt"
for report in "$TMPDIR/retirement-doctor.txt" "$TMPDIR/retirement-install.txt"; do
  grep -F 'neutral' "$report"
  grep -F 'retired;' "$report"
  grep -F 'hours after retirement' "$report"
  grep -F 'ownership history is retained' "$report"
done
```
