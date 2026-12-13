# OpenClaw Issue Intake Example

Activate notification intake, exclude fixture assignments through repository routing, then let timer-fired intake claim three assignments and start their assessments on a second native pass before any result completes. Complete all three native assessments and verify that narrowing routing preserves the same chats, worktrees, and assessment turns.

## What Belongs Here

- Native channel readiness and a safe intake baseline before fixture assignment.
- First-match repository routing, with singleton-to-pool two-pass admission and live rule changes preserving admitted work.
- Custom routing skill/guidance selection during concurrent admission with distinct verified native owners and assessments kept in native chat.
- An explicit unmanaged context read in the coordinator before successful intake, without a false issue-workflow failure.
- Timer-fired intake keeps its request compact when the discovery trigger fires; repeat discovery does not duplicate chats, checkouts, or turns.

## What Does Not Belong Here

- Other assessment presentation and ordinary issue feedback: [issue planning](../openclaw-issue-conversation/README.md). Implementation and PR feedback: [PR delivery](../openclaw-pr-journey/README.md).
- Restart recovery: [assessment recovery](../openclaw-issue-assessment-recovery/README.md). Unassigned-issue feedback: [reactivation](../openclaw-issue-assignment-policy/README.md). Coordinator/tracking reset: [reset](../openclaw-notifications-retirement/README.md). Resource reconciliation: [retirement](../openclaw-notifications-retirement/README.md).
- Scheduler controls: [scheduling](../openclaw-notifications-scheduling/README.md). Unavailable-assignment recovery: [assignment policy](../openclaw-issue-assignment-policy/README.md).

## Notes

- Ordinary channel status reads the native account snapshot; its bounded wait allows the once-per-minute readiness refresh. The same case compares an immediate probe without another install or restart.
- Native skill discovery and retained guidance are asserted during admission; the fixed mock judgment does not prove interpretation of the custom skill. No additional live-model turn is required.
- One completed assessment checks the concise native presentation; formatting and debug variants stay in owning renderer tests.
- Strict AIMock holds each assessment behind a per-receipt release barrier. The test releases one after verifying three native starts, requires its native completion while two responses remain held, then releases the others; model judgment is not under test.
- Swarm adds one coordinator turn to verify that claims precede native creation. This single-installation journey does not prove cross-installation exclusion; the comment-only POC can overlap under incomplete provider views.
- V3 object identities pin assignment actors; repository routing selects repository scope and placement. Only Tanaabot receives the three disposable assignments.
- A forwarding GitHub fixture scopes assignment search to this run’s intake issue titles. Real discovery, pagination, claims, and dispatch still run; other scenarios cannot occupy the three held assessment slots. Assertions select owned records rather than installation-wide totals. The first pass uses a one-minute timer instead of a forced run to exercise trigger-supplied input, without adding a model turn. It then restores the 24-hour schedule; targeted refreshes bound subsequent discovery. Cleanup stops the Gateway before changing external fixtures.

## Setup

```bash
# should prepare the packed plugin and strict notification fixture
openclaw-setup --workspace "$TMPDIR/main" --agent-system "$AGENT_SYSTEM_PACKAGE" --needs-secret-service --needs-ssh-key --yolo
touch "$TMPDIR/notification-assessments-held"
openclaw-aimock prepare --scenario openclaw-issue-intake
openclaw config set plugins.entries.skill-workshop.config.autonomous.mode off
openclaw config get plugins.entries.skill-workshop.config.autonomous.mode --json | jq -e '. == "off"'
# keep unrelated nightly memory turns out of the strict notification fixture
openclaw config set plugins.entries.memory-core.config.dreaming.enabled false --strict-json

# should configure native openclaw cleanup grace
openclaw config set plugins.entries.agent-system.config.cleanup.graceMinutes 0 --strict-json

# should prepare the declared identity pins and isolated ssh fixture
mkdir -p "$GITHUB_WORKSPACE/examples/openclaw-issue-intake/tanaabot/keys" "$HOME/.ssh"
actor_node=$(GH_TOKEN="$GH_TOKEN_EMORI" gh api user --jq 'select(.login == "emoriwan") | .node_id')
receiver_node=$(GH_TOKEN="$GH_TOKEN_TANAABOT" gh api user --jq 'select(.login == "tanaabot") | .node_id')
sed -e "s|__ACTOR_NODE_ID__|$actor_node|g" -e "s|__RECEIVER_NODE_ID__|$receiver_node|g" -e "s|__GITHUB_REPOSITORY_ID__|$GITHUB_REPOSITORY_ID|g" -e "s|__GITHUB_RUN_ID__|$GITHUB_RUN_ID|g" -e "s|__GITHUB_RUN_ATTEMPT__|$GITHUB_RUN_ATTEMPT|g" "$GITHUB_WORKSPACE/examples/openclaw-issue-intake/tanaabot/agent.yaml" > "$TMPDIR/notification-agent.yaml"
mv "$TMPDIR/notification-agent.yaml" "$GITHUB_WORKSPACE/examples/openclaw-issue-intake/tanaabot/agent.yaml"
cp "$HOME/.ssh/big-test-bucket-ssh" "$GITHUB_WORKSPACE/examples/openclaw-issue-intake/tanaabot/keys/id_ed25519"
cp "$HOME/.ssh/big-test-bucket-ssh.pub" "$GITHUB_WORKSPACE/examples/openclaw-issue-intake/tanaabot/keys/id_ed25519.pub"
cp "$GITHUB_WORKSPACE/fixtures/github.com.known_hosts" "$HOME/.ssh/known_hosts"

# should boot with retained legacy channel configuration
mkdir -p "$TMPDIR/intake-provider"
node --import tsx --input-type=module <<'NODE'
import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
const {resolveToolExecutable} = await import(process.env.GITHUB_WORKSPACE + '/api/cli-runner.ts');
assert.equal(process.env.GITHUB_ACTIONS, 'true');
const executable = await resolveToolExecutable('gh', process.env.PATH ?? '');
const title = 'Agent System intake flow ' + process.env.GITHUB_RUN_ID + '-' + process.env.GITHUB_RUN_ATTEMPT;
writeFileSync(process.env.TMPDIR + '/intake-provider/control.json', JSON.stringify({ci: true, executable, title}));
NODE
cp "$GITHUB_WORKSPACE/examples/openclaw-issue-intake/provider-fixture.mjs" "$TMPDIR/intake-provider/gh"
chmod 755 "$TMPDIR/intake-provider/gh"
openclaw config set channels.agent-system-github '{"accounts":{"retired-agent":{"enabled":false}}}' --strict-json
PATH="$TMPDIR/intake-provider:$PATH" OPENCLAW_PATH_BOOTSTRAPPED=1 OPENCLAW_LOG_LEVEL=info openclaw-gateway start
openclaw-pause-fixture-check
openclaw config get channels.agent-system-github --json | jq -e '.accounts["retired-agent"].enabled == false'

# should install emori in its fixture workspace
set -o pipefail
registration_diagnostics() {
  registration_status=$?
  if test "$registration_status" -ne 0; then
    node --import tsx "$GITHUB_WORKSPACE/scripts/registration-evidence.ts" emori || true
  fi
  exit "$registration_status"
}
trap registration_diagnostics EXIT
cd "$GITHUB_WORKSPACE/examples/openclaw-issue-intake/emori"
openclaw agent-system install --json | jq -e 'any(.outcomes[]; .component == "agent" and .status == "created")'

# should install tanaabot and activate native intake with explicit dispatch enrollment
set -o pipefail
activation_diagnostics() {
  activation_status=$?
  if test "$activation_status" -ne 0; then
    node --import tsx "$GITHUB_WORKSPACE/scripts/registration-evidence.ts" tanaabot || true
    gateway_log=$(openclaw-gateway log-path) || true
    gateway_redactor="$(dirname "$(command -v openclaw-gateway)")/lib/redact-stream.mjs"
    openclaw config get gateway --json | jq -c '{reloadMode: (.reload.mode // "hybrid")}' || true
    tail -n 300 "$gateway_log" | node "$gateway_redactor" || true
    cat "$TMPDIR/notification-install.json" || true
    openclaw agent-system automations list --json || true
  fi
  exit "$activation_status"
}
trap activation_diagnostics EXIT
cd "$GITHUB_WORKSPACE/examples/openclaw-issue-intake/tanaabot"
openclaw agent-system install --yes --json | tee "$TMPDIR/notification-install.json" | jq -e 'any(.outcomes[]; .code == "session-dispatch-enrolled") and any(.outcomes[]; .code == "intake-activated") and ([.warnings[] | select(.code == "github-notification-runtime-unsupported")] | length) == 0'
openclaw agent-system automations list --json | jq -e '.status == "aligned" and any(.jobs[]; .id == "github-issue-assignment" and .nativeEnabled == true)'
openclaw agent-system notifications wait --for baseline-ready --timeout 30 --json | jq -e '.status == "completed"'
```

## Testing

```bash
# should expose the install-managed account through the native channel status interface
set -eo pipefail
for attempt in $(seq 1 90); do
  openclaw-fixture-gateway channels.status --params '{}' --json > "$TMPDIR/intake-channel-status.json"
  if jq -e '.channelAccounts["agent-system-github"] | any(.accountId == "intake-tanaabot" and .lifecycle == "ready" and .running == true)' "$TMPDIR/intake-channel-status.json" > /dev/null; then
    break
  fi
  sleep 1
done
cat "$TMPDIR/intake-channel-status.json"
jq -e '.channelAccounts["agent-system-github"] | any(.accountId == "intake-tanaabot" and .enabled == true and .configured == true and .mode == "readiness" and .statusState == "healthy" and .lifecycle == "ready" and .running == true and .lastError == null)' "$TMPDIR/intake-channel-status.json"
openclaw-fixture-gateway channels.status --params '{"probe":true}' --json > "$TMPDIR/intake-channel-probe.json"
jq -e --slurpfile ordinary "$TMPDIR/intake-channel-status.json" 'def readiness: .channelAccounts["agent-system-github"] | map(select(.accountId == "intake-tanaabot") | {accountId,enabled,configured,mode,statusState,lifecycle,running,lastError}); readiness == ($ordinary[0] | readiness)' "$TMPDIR/intake-channel-probe.json"
openclaw channels status --json | jq -e '.channelAccounts["agent-system-github"] | any(.accountId == "intake-tanaabot" and .lifecycle == "ready" and .running == true)'
openclaw config get channels.agent-system-github --json | jq -e '.accounts["retired-agent"].enabled == false and .accounts["intake-tanaabot"].enabled == true'

# should assign three disposable issues from emori to tanaabot after the safe intake baseline
cd "$GITHUB_WORKSPACE/examples/openclaw-issue-intake/emori"
openclaw agent-system tool gh -- api repos/tanaabased/big-test-bucket | jq '{id,node_id}' > "$TMPDIR/notification-repository.json"
for slot in 1 2 3; do
  node --import tsx "$GITHUB_WORKSPACE/scripts/notification-fixture-github.ts" create --title "agent-system-test-$GITHUB_REPOSITORY_ID-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT- Agent System intake flow $GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT-$slot" --body-file "$GITHUB_WORKSPACE/examples/openclaw-issue-intake/issue.md" | tee "$TMPDIR/notification-issue-$slot.json" | jq -e '.state == "open" and .user.login == "emoriwan" and (.assignees | length) == 0'
  number=$(jq -er .number "$TMPDIR/notification-issue-$slot.json")
  node --import tsx "$GITHUB_WORKSPACE/scripts/notification-fixture-github.ts" assign --number "$number" | jq -e 'any(.assignees[]; .login == "tanaabot")'
done
cp "$TMPDIR/notification-issue-1.json" "$TMPDIR/notification-issue.json"
jq -s . "$TMPDIR/notification-issue-1.json" "$TMPDIR/notification-issue-2.json" "$TMPDIR/notification-issue-3.json" > "$TMPDIR/notification-fixture-issues.json"

# should exclude assignments with the first route
cd "$GITHUB_WORKSPACE/examples/openclaw-issue-intake/tanaabot"
number=$(jq -er .number "$TMPDIR/notification-issue.json")
openclaw agent-system notifications refresh --repository tanaabased/big-test-bucket --kind issue --number "$number" --json | jq -e '.status == "completed" and .admitted == 0 and any(.repositoryScope[]; .source == "routing" and .reason == "excluded" and .index == 0)'
node "$GITHUB_WORKSPACE/scripts/sqlite-example-state.mjs" intake | jq -es '[.[].records[]] | length == 0'

# should discover three assignments through the timer without exposing workflow instructions
cd "$GITHUB_WORKSPACE/examples/openclaw-issue-intake/tanaabot"
TARGET_INSTANCE=$(openclaw agent-system instance inspect --json | jq -er .instanceId) node --input-type=module -e 'import {readFileSync,writeFileSync} from "node:fs"; import {parse,stringify} from "yaml"; const path="agent.yaml"; const value=parse(readFileSync(path,"utf8")); value.github.routing.reverse(); value.github.routing[0]={"tanaabased/*":process.env.TARGET_INSTANCE}; value.github["interval-minutes"]=1; writeFileSync(path,stringify(value));'
openclaw agent-system automations sync --json | jq -e '.status == "synchronized"'
native=$(openclaw agent-system automations list --json | jq -er '.jobs[] | select(.id == "github-issue-assignment") | .nativeId')
due=$(openclaw-fixture-gateway cron.get --params "$(jq -nc --arg id "$native" '{id:$id}')" --json | jq -er 'if .payload.message == "Scheduled request\n\n> Run scheduled automation: 📥 ISSUE ASSIGNMENTS." then .state.nextRunAtMs | numbers else error("expected the compact scheduled intake request") end')
node "$GITHUB_WORKSPACE/scripts/wait-for-automation-run.mjs" --scheduled-after github-issue-assignment "$native" "$due" > "$TMPDIR/intake-timer-run.json"
node --import tsx "$GITHUB_WORKSPACE/scripts/assert-scheduled-automation-input.ts" "$TMPDIR/intake-timer-run.json"
node --input-type=module -e 'import {readFileSync,writeFileSync} from "node:fs"; import {parse,stringify} from "yaml"; const path="agent.yaml"; const value=parse(readFileSync(path,"utf8")); value.github["interval-minutes"]=1440; writeFileSync(path,stringify(value));'
openclaw agent-system automations sync --json | jq -e '.status == "synchronized"'
node "$GITHUB_WORKSPACE/scripts/sqlite-example-state.mjs" intake | jq -s --slurpfile fixtures "$TMPDIR/notification-fixture-issues.json" '[.[].records[] | select(.issue.nodeId as $id | any($fixtures[0][]; .node_id == $id))]' > "$TMPDIR/notification-fixture-intake.json"
node "$GITHUB_WORKSPACE/scripts/sqlite-example-state.mjs" dispatch | jq -es --slurpfile fixtures "$TMPDIR/notification-fixture-intake.json" '[.[].records[] | select(.intakeId as $id | any($fixtures[0][]; .id == $id))] | length == 3 and ([.[].intakeId] | unique | length) == 3 and all(.[]; .threadId == null and .sessionCreation == null)'
node --import tsx --input-type=module -e 'import assert from "node:assert/strict"; import {readFileSync} from "node:fs"; const {assignmentClaimKey}=await import(process.env.GITHUB_WORKSPACE+"/agent/tasks/dispatch/assignment-claim.ts"); const {default:source}=await import(process.env.GITHUB_WORKSPACE+"/agent/tasks/dispatch/assignment-claim-source.ts"); const intake=JSON.parse(readFileSync(process.env.TMPDIR+"/notification-fixture-intake.json","utf8")); const {DatabaseSync}=await import("node:sqlite"); const db=new DatabaseSync(process.argv[1],{readOnly:true}); const claimRow=db.prepare("SELECT attempted, comment_database_id, data FROM assignment_claims WHERE claim_key = ?"); assert.equal(intake.length,3); assert.equal(new Set(intake.map(r=>r.issue.nodeId)).size,3); for (const record of intake) {const claim=claimRow.get(assignmentClaimKey(source(record))); assert.ok(claim); assert.equal(claim.attempted,1); assert.ok(claim.comment_database_id); assert.equal(JSON.parse(claim.data).nativeReceipt,undefined);}' "$XDG_CONFIG_HOME/tanaab/agent-system/agent-system-instance/agent-system.sqlite"

# should report the three claimed assignments as pending locally before their sessions start
node "$GITHUB_WORKSPACE/scripts/sqlite-example-state.mjs" dispatch | jq -es --slurpfile fixtures "$TMPDIR/notification-fixture-intake.json" 'any(.[]; any(.records[]; .intakeId as $id | any($fixtures[0][]; .id == $id)) and (.intakeReport.response | contains("**Pending locally:** 3\n> - **Owned elsewhere:** 0")))'

# should retain the admitted assignment actor under the same scoped identity pin
node --input-type=module - "$TMPDIR/notification-fixture-intake.json" "$OPENCLAW_STATE_DIR/agent-system-storage/intake-tanaabot.sqlite" <<'NODE'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
const [record] = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const actor = record.assignment.actor;
const db = new DatabaseSync(process.argv[3], { readOnly: true });
const pin = db.prepare('SELECT node_id, login, identity_type FROM github_identity_pins WHERE scope = ? AND identity_key = ?').get(record.scope, actor.nodeId);
assert.deepEqual({ ...pin }, { node_id: actor.nodeId, login: actor.login, identity_type: 'User' });
db.close();
NODE

# should start three native assessments with unused stored fields after expanding the target pool
cd "$GITHUB_WORKSPACE/examples/openclaw-issue-intake/tanaabot"
node --input-type=module <<'NODE'
import { DatabaseSync } from 'node:sqlite';
const { agentDatabases } = await import(process.env.GITHUB_WORKSPACE + '/scripts/sqlite-example-state.mjs');
for (const path of agentDatabases()) {
  const db = new DatabaseSync(path, { timeout: 5000 });
  db.exec("UPDATE dispatch_records SET data = json_set(data, '$.routingNote', 'unused', '$.reservationVersion', 1) WHERE scope NOT LIKE 'pickup:%'");
  db.close();
}
NODE
node --input-type=module -e 'import {readFileSync,writeFileSync} from "node:fs"; import {parse,stringify} from "yaml"; const path="agent.yaml"; const value=parse(readFileSync(path,"utf8")); const target=value.github.routing[0]["tanaabased/*"]; value.github.routing[0]["tanaabased/*"]=["11111111-1111-4111-8111-111111111111",target]; writeFileSync(path,stringify(value));'
if ! run_id=$(node --import tsx "$GITHUB_WORKSPACE/scripts/refresh-notifications.ts" --repository tanaabased/big-test-bucket --kind issue --number "$(jq -er .number "$TMPDIR/notification-issue.json")"); then
  node --input-type=module -e 'import {readFileSync} from "node:fs"; import {reportAutomationFailure} from "../../../scripts/wait-for-automation-run.mjs"; const timer=JSON.parse(readFileSync(process.env.TMPDIR+"/intake-timer-run.json","utf8")); reportAutomationFailure(timer.jobId, undefined, {observationWindow:{fromMs:timer.runAtMs, throughMs:Date.now()}});'
  exit 1
fi
node --import tsx "$GITHUB_WORKSPACE/scripts/wait-for-agent-run.ts" "$run_id" 600000
if ! node "$GITHUB_WORKSPACE/scripts/sqlite-example-state.mjs" dispatch | jq -es --slurpfile fixtures "$TMPDIR/notification-fixture-intake.json" '[.[].records[] | select(.intakeId as $id | any($fixtures[0][]; .id == $id))] | length == 3 and ([.[].intakeId] | unique | length) == 3 and ([.[].threadId] | unique | length) == 3 and all(.[]; .claimAccepted == true and .sessionCreation.verified == true and (((.nativeTurns // []) | map(select(.role == "assessment")) | last | .turn).status == "accepted" or (((.nativeTurns // []) | map(select(.role == "assessment")) | last | .turn).status == "consumed" and (((.nativeTurns // []) | map(select(.role == "assessment")) | last | .turn).consumedByEventId | type == "string" and length > 0))) and ((.nativeTurns // []) | map(select(.role == "assessment")) | last | .turn).failed != true and ((.nativeTurns // []) | map(select(.role == "assessment")) | last | .turn).cancelled != true and .result == null)'; then
  node "$GITHUB_WORKSPACE/scripts/sqlite-example-state.mjs" dispatch | jq -s --slurpfile fixtures "$TMPDIR/notification-fixture-intake.json" '[.[].records[] | select(.intakeId as $id | any($fixtures[0][]; .id == $id))] | {count: length, records: (.[0:10] | map({id, nativeInactive, blocker, claimAccepted, threadId, sessionVerified: .sessionCreation.verified, assessmentTurn: (((.nativeTurns // []) | map(select(.role == "assessment")) | last | .turn) | {runId, status, consumedByEventId, failed, cancelled})}))}' >&2
  exit 1
fi
node "$GITHUB_WORKSPACE/scripts/sqlite-example-state.mjs" dispatch | jq -es --slurpfile fixtures "$TMPDIR/notification-fixture-intake.json" '[.[].records[] | select(.intakeId as $id | any($fixtures[0][]; .id == $id))]' > "$TMPDIR/notification-started.json"
jq -e 'all(.[]; .routingInstructions.requestedSkill == "intake-routing" and .routingInstructions.skill.name == "intake-routing" and (.routingInstructions.skill.digest | length) == 64 and .routingInstructions.guidance.source == "file" and (.routingInstructions.guidance.content | contains("Keep disposable cleanup plans bounded.")))' "$TMPDIR/notification-started.json"
for conversation in $(jq -r '.[].threadId' "$TMPDIR/notification-started.json"); do
  openclaw-fixture-gateway sessions.describe --params "$(jq -nc --arg key "$conversation" '{key:$key}')" --json | jq -e --arg key "$conversation" '.session.key == $key and (.session.parentSessionKey == null or .session.parentSessionKey == "agent:intake-tanaabot:main") and (.session.spawnDepth == null or .session.spawnDepth == 0) and .session.spawnedBy == null'
done

# should finish one native assessment while two unrelated responses remain held
receipt=$(jq -er '.[0].id' "$TMPDIR/notification-started.json")
assessment_run=$(jq -er '(.[0] | .nativeTurns | map(select(.role == "assessment")) | last | .turn).runId' "$TMPDIR/notification-started.json")
touch "$TMPDIR/notification-assessment-released-$receipt"
node --import tsx "$GITHUB_WORKSPACE/scripts/wait-for-agent-run.ts" "$assessment_run" 600000
node "$GITHUB_WORKSPACE/scripts/sqlite-example-state.mjs" dispatch | jq -es --slurpfile fixtures "$TMPDIR/notification-fixture-intake.json" '[.[].records[] | select(.intakeId as $id | any($fixtures[0][]; .id == $id))] | length == 3 and ([.[].intakeId] | unique | length) == 3'
node "$GITHUB_WORKSPACE/scripts/sqlite-example-state.mjs" replies | jq -es --arg run "$assessment_run" '[.[] | . | select(.update != null and .receipt != null)] | length == 1 and .[0].turnId == $run'

# should release the remaining responses and complete every native assessment
cd "$GITHUB_WORKSPACE/examples/openclaw-issue-intake/tanaabot"
for receipt in $(jq -r '.[].id' "$TMPDIR/notification-started.json"); do
  touch "$TMPDIR/notification-assessment-released-$receipt"
done
for slot in 1 2 3; do
  number=$(jq -er .number "$TMPDIR/notification-issue-$slot.json")
  assessment_run=$(jq -er --arg source "https://github.com/tanaabased/big-test-bucket/issues/$number" '.[] | select((.context | fromjson).source == $source) | (.nativeTurns | map(select(.role == "assessment")) | last | .turn).runId' "$TMPDIR/notification-started.json")
  node --import tsx "$GITHUB_WORKSPACE/scripts/wait-for-agent-run.ts" "$assessment_run" 600000
done
run_id=$(node --import tsx "$GITHUB_WORKSPACE/scripts/refresh-notifications.ts" --repository tanaabased/big-test-bucket --kind issue --number "$(jq -er .number "$TMPDIR/notification-issue.json")")
node --import tsx "$GITHUB_WORKSPACE/scripts/wait-for-agent-run.ts" "$run_id" 600000
node "$GITHUB_WORKSPACE/scripts/sqlite-example-state.mjs" dispatch | jq -es --slurpfile fixtures "$TMPDIR/notification-fixture-intake.json" '[.[].records[] | select(.intakeId as $id | any($fixtures[0][]; .id == $id))] | length == 3 and ([.[].intakeId] | unique | length) == 3 and all(.[]; (.nativeTurns | map(select(.role == "assessment")) | last | .turn).status == "completed")'

# should show the retained custom routing method in the native private assessment
conversation=$(jq -er '.[0].threadId' "$TMPDIR/notification-started.json")
run_id=$(jq -er '(.[0] | .nativeTurns | map(select(.role == "assessment")) | last | .turn).runId' "$TMPDIR/notification-started.json")
openclaw-fixture-gateway chat.history --params "$(jq -nc --arg key "$conversation" '{sessionKey:$key,limit:200}')" --json | jq -e --arg run "$run_id" '[.messages[] | select(.role == "assistant" and .__openclaw.runId == $run) | (.content | if type == "string" then . else map(.text // "") | join("") end)] | any(.[]; test("disposable (test )?issues"; "i") and test("close|cleanup"; "i") and test("evidence"; "i")) and all(.[]; (contains("Keep disposable cleanup plans bounded.") | not))'

# should preserve all three native bindings without saving plans
cd "$GITHUB_WORKSPACE/examples/openclaw-issue-intake/tanaabot"
for slot in 1 2 3; do
  intake_id=$(jq -er --arg issue "$(jq -er .node_id "$TMPDIR/notification-issue-$slot.json")" '.[] | select(.issue.nodeId == $issue) | .id' "$TMPDIR/notification-fixture-intake.json")
  node "$GITHUB_WORKSPACE/scripts/sqlite-example-state.mjs" dispatch | jq -es --arg intake "$intake_id" '[.[].records[] | select(.intakeId == $intake)] | if length == 1 then .[0] else error("one issue owner required") end | true and (.threadId | length > 0) and (.worktree | length > 0) and ((.nativeTurns | map(select(.role == "assessment")) | last | .turn).runId | length > 0) and .sessionCreation.verified == true'
done
openclaw agent-system tool worktree -- list | tee "$TMPDIR/notification-worktrees-before.json" | jq -e --slurpfile owned "$TMPDIR/notification-started.json" '[.[] | select(.path as $path | any($owned[0][]; .worktree == $path))] | length == 3'

# should preserve all three native owners after routing new work to a different installation
cd "$GITHUB_WORKSPACE/examples/openclaw-issue-intake/tanaabot"
node --input-type=module -e 'import {readFileSync,writeFileSync} from "node:fs"; import {parse,stringify} from "yaml"; const path="agent.yaml"; const value=parse(readFileSync(path,"utf8")); value.github.routing=[{"tanaabased/*":"11111111-1111-4111-8111-111111111111"}]; writeFileSync(path,stringify(value));'
run_id=$(node --import tsx "$GITHUB_WORKSPACE/scripts/refresh-notifications.ts" --repository tanaabased/big-test-bucket --kind issue --number "$(jq -er .number "$TMPDIR/notification-issue.json")")
node --import tsx "$GITHUB_WORKSPACE/scripts/wait-for-agent-run.ts" "$run_id" 600000
node "$GITHUB_WORKSPACE/scripts/sqlite-example-state.mjs" dispatch | jq -es --slurpfile fixtures "$TMPDIR/notification-fixture-intake.json" '[.[].records[] | select(.intakeId as $id | any($fixtures[0][]; .id == $id))]' > "$TMPDIR/notification-all-after.json"
jq -e --slurp '.[0] as $before | .[1] as $after | ($after | length) == 3 and all($after[]; (.nativeTurns | map(select(.role == "assessment")) | last | .turn).status == "completed") and ([$before[] | {id,intakeId,threadId,worktree,run:(.nativeTurns | map(select(.role == "assessment")) | last | .turn).runId}] | sort_by(.id)) == ([$after[] | {id,intakeId,threadId,worktree,run:(.nativeTurns | map(select(.role == "assessment")) | last | .turn).runId}] | sort_by(.id))' "$TMPDIR/notification-started.json" "$TMPDIR/notification-all-after.json"
for conversation in $(jq -r '.[].threadId' "$TMPDIR/notification-all-after.json"); do
  run_id=$(jq -er --arg key "$conversation" '.[] | select(.threadId == $key) | (.nativeTurns | map(select(.role == "assessment")) | last | .turn).runId' "$TMPDIR/notification-all-after.json")
  openclaw-fixture-gateway chat.history --params "$(jq -nc --arg key "$conversation" '{sessionKey:$key,limit:200}')" --json | jq -e --arg run "$run_id" '([.messages[] | select(.role == "user" and .idempotencyKey == ($run + ":user"))] | length) == 1'
done
openclaw agent-system tool worktree -- list | jq -S --slurpfile owned "$TMPDIR/notification-started.json" '[.[] | select(.path as $path | any($owned[0][]; .worktree == $path))] | sort_by(.path)' > "$TMPDIR/notification-worktrees-after.json"
jq -S --slurpfile owned "$TMPDIR/notification-started.json" '[.[] | select(.path as $path | any($owned[0][]; .worktree == $path))] | sort_by(.path)' "$TMPDIR/notification-worktrees-before.json" | diff - "$TMPDIR/notification-worktrees-after.json"
openclaw-fixture-gateway sessions.list --params '{"agentId":"intake-tanaabot","limit":100}' --json | jq -e --slurpfile owned "$TMPDIR/notification-started.json" '.hasMore == false and ([.sessions[] | select(.key as $key | any($owned[0][]; .threadId == $key))] | length == 3 and all(.[]; .category == "BIG-TEST-BUCKET"))'
```

## Cleanup

GitHub issues, PRs, branches, and SSH registrations persist beyond the runner. Quiesce the Gateway once before disposing of those resources; the runner owns local files and the mock process.

```bash
# should stop the isolated gateway
openclaw-gateway stop --timeout 340

# should report strict model failures after the final native turn
curl --fail-with-body --silent --show-error http://127.0.0.1:4010/proof/diagnostics
```
