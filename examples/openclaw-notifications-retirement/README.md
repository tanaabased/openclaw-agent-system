# OpenClaw Notification Retirement Example

Retire exact tasks through native archival and checkout removal, then verify that
Agent System deletes their local records and copied history. Exercise closure-driven
disposal, active execution, helper ownership and explicit retirement of open work.

## What Belongs Here

- Closed-issue retirement removes the dirty checkout and archives the exact native owner and helper.
- Reset both notification coordinators after disposal, clearing tracking while restoring active assignment and paused pickup.
- Archiving the task and its helper before discarding modified and untracked checkout files.
- Explicit retirement remaining pending during its active turn, then completing after verified session disappearance.
- Deleting exact task records and cold copies without resetting intake or losing assignment consumption.

## What Does Not Belong Here

- Generic worktree removal mechanics: [worktree](../openclaw-worktree/README.md).
- Author policy and unassignment reactivation: [assignment policy](../openclaw-issue-assignment-policy/README.md).

## Notes

- Queue regression holds one real native turn at its mock provider and cancels queued followup through `chat.abort`. Verified issue closure retires local task tracking while active work protects its checkout. No native store or retirement journal is edited.
- Two additional mocked native turns create and finish a helper in the task checkout through `sessions_spawn`. This checks real parentage and archival rather than fabricating a child session in storage.
- Strict AIMock reuses assessment judgment and uses caller-bound retirement with an optional preview. Real native execution must leave the request pending while its own turn is active.
- Closed-task and explicit retirement retain their native observation waits. Preparation retry and fresh-attempt permutations remain in component coverage.
- CI owns two disposable issues, their workspaces/state, and SSH registration. Only Tanaabot is assigned. Scoped refreshes and a 24-hour schedule bound discovery; cleanup stops the Gateway before external changes.

## Setup

```bash
# should prepare the packed plugin and strict notification fixture
openclaw-setup --workspace "$TMPDIR/main" --agent-system "$AGENT_SYSTEM_PACKAGE" --needs-secret-service --needs-ssh-key --yolo
openclaw-aimock prepare --scenario openclaw-notifications-retirement
openclaw config set plugins.entries.skill-workshop.config.autonomous.mode off
openclaw config get plugins.entries.skill-workshop.config.autonomous.mode --json | jq -e '. == "off"'
# keep unrelated nightly memory turns out of the strict notification fixture
openclaw config set plugins.entries.memory-core.config.dreaming.enabled false --strict-json

# should configure native openclaw cleanup grace
openclaw config set plugins.entries.agent-system.config.cleanup.graceMinutes 0 --strict-json

# should prepare the declared identity pins and isolated ssh fixture
mkdir -p "$GITHUB_WORKSPACE/examples/openclaw-notifications-retirement/tanaabot/keys" "$HOME/.ssh"
actor_node=$(GH_TOKEN="$GH_TOKEN_EMORI" gh api user --jq 'select(.login == "emoriwan") | .node_id')
receiver_node=$(GH_TOKEN="$GH_TOKEN_TANAABOT" gh api user --jq 'select(.login == "tanaabot") | .node_id')
sed -e "s|__ACTOR_NODE_ID__|$actor_node|g" -e "s|__RECEIVER_NODE_ID__|$receiver_node|g" -e "s|__GITHUB_REPOSITORY_ID__|$GITHUB_REPOSITORY_ID|g" -e "s|__GITHUB_RUN_ID__|$GITHUB_RUN_ID|g" -e "s|__GITHUB_RUN_ATTEMPT__|$GITHUB_RUN_ATTEMPT|g" "$GITHUB_WORKSPACE/examples/openclaw-notifications-retirement/tanaabot/agent.yaml" > "$TMPDIR/notification-agent.yaml"
mv "$TMPDIR/notification-agent.yaml" "$GITHUB_WORKSPACE/examples/openclaw-notifications-retirement/tanaabot/agent.yaml"
cp "$HOME/.ssh/big-test-bucket-ssh" "$GITHUB_WORKSPACE/examples/openclaw-notifications-retirement/tanaabot/keys/id_ed25519"
cp "$HOME/.ssh/big-test-bucket-ssh.pub" "$GITHUB_WORKSPACE/examples/openclaw-notifications-retirement/tanaabot/keys/id_ed25519.pub"
cp "$GITHUB_WORKSPACE/fixtures/github.com.known_hosts" "$HOME/.ssh/known_hosts"

# should boot the isolated gateway
OPENCLAW_LOG_LEVEL=info openclaw-gateway start
openclaw-pause-fixture-check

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
cd "$GITHUB_WORKSPACE/examples/openclaw-notifications-retirement/emori"
openclaw agent-system install --json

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
cd "$GITHUB_WORKSPACE/examples/openclaw-notifications-retirement/tanaabot"
openclaw agent-system install --yes --json > "$TMPDIR/notification-install.json"
openclaw agent-system notifications wait --for baseline-ready --timeout 30 --json | jq -e '.status == "completed"'
```

## Testing

```bash
# should assign one disposable issue from emori to tanaabot after the safe intake baseline
cd "$GITHUB_WORKSPACE/examples/openclaw-notifications-retirement/emori"
openclaw agent-system tool gh -- api repos/tanaabased/big-test-bucket | jq '{id,node_id,default_branch}' > "$TMPDIR/notification-repository.json"
node --import tsx "$GITHUB_WORKSPACE/scripts/notification-fixture-github.ts" create --title "agent-system-test-$GITHUB_REPOSITORY_ID-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT- Agent System retirement flow $GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT" --body-file "$GITHUB_WORKSPACE/examples/openclaw-notifications-retirement/issue.md" | tee "$TMPDIR/notification-issue.json" | jq -e '.state == "open" and .user.login == "emoriwan" and (.assignees | length) == 0'
number=$(jq -er .number "$TMPDIR/notification-issue.json")
node --import tsx "$GITHUB_WORKSPACE/scripts/notification-fixture-github.ts" assign --number "$number" | jq -e 'any(.assignees[]; .login == "tanaabot")'

# should retain native bindings for the issue selected for feedback
cd "$GITHUB_WORKSPACE/examples/openclaw-notifications-retirement/tanaabot"
run_id=$(node --import tsx "$GITHUB_WORKSPACE/scripts/refresh-notifications.ts" --repository tanaabased/big-test-bucket --kind issue --number "$(jq -er .number "$TMPDIR/notification-issue.json")")
node --import tsx "$GITHUB_WORKSPACE/scripts/wait-for-agent-run.ts" "$run_id" 600000
number=$(jq -er .number "$TMPDIR/notification-issue.json")
openclaw agent-system notifications wait --repository tanaabased/big-test-bucket --kind issue --number "$number" --for worktree-ready --timeout 600 --json | tee "$TMPDIR/notification-plan.json" | jq -e '.status == "completed" and (.observation.items | length) == 1'
conversation=$(jq -er .observation.items[0].workflow.conversation "$TMPDIR/notification-plan.json")
node "$GITHUB_WORKSPACE/scripts/sqlite-example-state.mjs" dispatch | jq -es --arg conversation "$conversation" '[.[].records[] | select(.threadId == $conversation)] | if length == 1 then .[0] else error("one dispatch record required") end' > "$TMPDIR/notification-dispatch-before.json"
run_id=$(jq -er '(.nativeTurns | map(select(.role == "assessment")) | last | .turn).runId' "$TMPDIR/notification-dispatch-before.json")
node --import tsx "$GITHUB_WORKSPACE/scripts/wait-for-agent-run.ts" "$run_id" 600000
# reconcile native completion before a later run selects feedback for this issue
reconcile_run=$(node --import tsx "$GITHUB_WORKSPACE/scripts/refresh-notifications.ts" --repository tanaabased/big-test-bucket --kind issue --number "$number")
node --import tsx "$GITHUB_WORKSPACE/scripts/wait-for-agent-run.ts" "$reconcile_run" 600000
node "$GITHUB_WORKSPACE/scripts/sqlite-example-state.mjs" dispatch | jq -es --arg conversation "$conversation" '[.[].records[] | select(.threadId == $conversation)] | if length == 1 then .[0] else error("one dispatch record required") end' > "$TMPDIR/notification-dispatch-before.json"
openclaw agent-system tool worktree -- list > "$TMPDIR/notification-worktrees-before.json"

# should retain a finished native helper in the task checkout
conversation=$(jq -er .threadId "$TMPDIR/notification-dispatch-before.json")
worktree=$(jq -er .worktree "$TMPDIR/notification-dispatch-before.json")
openclaw-fixture-gateway chat.send --params "$(jq -nc --arg key "$conversation" --arg cwd "$worktree" '{sessionKey:$key,message:("Spawn retirement checkout helper at " + $cwd),deliver:false,idempotencyKey:"retirement-spawn-helper"}')" --json | jq -es --arg expected "retirement-spawn-helper" -f "$GITHUB_WORKSPACE/scripts/assert-chat-send.jq"
node --import tsx "$GITHUB_WORKSPACE/scripts/wait-for-agent-run.ts" retirement-spawn-helper 600000
node --import tsx "$GITHUB_WORKSPACE/scripts/wait-for-agent-run.ts" "$(jq -er .runId "$TMPDIR/notification-helper.json")" 600000
helper=$(jq -er .childSessionKey "$TMPDIR/notification-helper.json")
openclaw-fixture-gateway sessions.describe --params "$(jq -nc --arg key "$helper" '{key:$key}')" --json | jq -e --arg parent "$conversation" --arg cwd "$worktree" '.session.parentSessionKey == $parent and (.session.spawnedCwd // .session.spawnedWorkspaceDir // .session.workspaceDir) == $cwd and .session.archivedAt == null and .session.archived != true'

# should leave modified and untracked files on a changed checkout branch
worktree=$(jq -er .worktree "$TMPDIR/notification-dispatch-before.json")
git -C "$worktree" rev-parse --path-format=absolute --git-common-dir > "$TMPDIR/notification-git-dir"
git -C "$worktree" switch -c "retirement-leftovers-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
printf 'committed\n' > "$worktree/retirement-tracked.txt"
git -C "$worktree" add retirement-tracked.txt
git -C "$worktree" -c user.name=Fixture -c user.email=fixture@example.test -c commit.gpgsign=false commit -m 'preserve dirty attempt'
git -C "$worktree" rev-parse HEAD > "$TMPDIR/notification-dirty-tip"
git -C "$worktree" branch --show-current > "$TMPDIR/notification-dirty-branch"
printf 'modified\n' > "$worktree/retirement-tracked.txt"
printf 'untracked\n' > "$worktree/retirement-untracked.txt"

# should retain cancelled queue history without ending the active owner
conversation=$(jq -er .threadId "$TMPDIR/notification-dispatch-before.json")
openclaw-fixture-gateway chat.send --params "$(jq -nc --arg key "$conversation" '{sessionKey:$key,message:"Hold retirement queue until release",queueMode:"followup",deliver:false,idempotencyKey:"retirement-queue-hold"}')" --json | jq -es --arg expected "retirement-queue-hold" -f "$GITHUB_WORKSPACE/scripts/assert-chat-send.jq"
for attempt in $(seq 1 120); do
  if test -f "$TMPDIR/retirement-queue-ready"; then break; fi
  sleep 0.5
done
test -f "$TMPDIR/retirement-queue-ready"
openclaw-fixture-gateway chat.send --params "$(jq -nc --arg key "$conversation" '{sessionKey:$key,message:"Cancelled retirement followup",queueMode:"followup",deliver:false,idempotencyKey:"retirement-cancelled-input"}')" --json | jq -es --arg expected "retirement-cancelled-input" -f "$GITHUB_WORKSPACE/scripts/assert-chat-send.jq"
openclaw-fixture-gateway chat.abort --params "$(jq -nc --arg key "$conversation" '{sessionKey:$key,runId:"retirement-cancelled-input"}')" --json | jq -e '.aborted == true'
openclaw-fixture-gateway sessions.describe --params "$(jq -nc --arg key "$conversation" '{key:$key}')" --json | jq -e '.session.hasActiveRun == true or .session.status == "running"'

# should retire the closed dirty fixture automatically before the missing-session case
cd "$GITHUB_WORKSPACE/examples/openclaw-notifications-retirement/emori"
number=$(jq -er .number "$TMPDIR/notification-issue.json")
openclaw agent-system tool gh -- api --method PATCH "repos/tanaabased/big-test-bucket/issues/$number" -f state=closed | jq -e '.state == "closed"'
cd "$GITHUB_WORKSPACE/examples/openclaw-notifications-retirement/tanaabot"
run_id=$(node --import tsx "$GITHUB_WORKSPACE/scripts/refresh-notifications.ts" --repository tanaabased/big-test-bucket --kind issue --number "$number")
node --import tsx "$GITHUB_WORKSPACE/scripts/wait-for-agent-run.ts" "$run_id" 600000
node "$GITHUB_WORKSPACE/scripts/sqlite-example-state.mjs" dispatch | jq -es --slurpfile before "$TMPDIR/notification-dispatch-before.json" '[.[].records[] | select(.id == $before[0].id)] | length == 1 and (.[0].retirement | (.retiredAt | type) == "number" and .code == "retirement-native-work-unresolved" and .archivedAt == null)'
touch "$TMPDIR/retirement-queue-release"
node --import tsx "$GITHUB_WORKSPACE/scripts/wait-for-agent-run.ts" retirement-queue-hold 600000
test -f "$TMPDIR/retirement-queue-released"
sleep 61
run_id=$(node --import tsx "$GITHUB_WORKSPACE/scripts/refresh-notifications.ts" --repository tanaabased/big-test-bucket --kind issue --number "$number")
node --import tsx "$GITHUB_WORKSPACE/scripts/wait-for-agent-run.ts" "$run_id" 600000
remaining=$(node --import tsx "$GITHUB_WORKSPACE/examples/openclaw-notifications-retirement/verify-disposal.ts" "$XDG_CONFIG_HOME/tanaab/agent-system/agent-system-dispatch-v2" "$TMPDIR/notification-dispatch-before.json" --checkpoint)
if test "$remaining" != done; then
  sleep "$remaining"
  run_id=$(node --import tsx "$GITHUB_WORKSPACE/scripts/refresh-notifications.ts" --repository tanaabased/big-test-bucket --kind issue --number "$number")
  node --import tsx "$GITHUB_WORKSPACE/scripts/wait-for-agent-run.ts" "$run_id" 600000
fi
node --import tsx "$GITHUB_WORKSPACE/examples/openclaw-notifications-retirement/verify-disposal.ts" "$XDG_CONFIG_HOME/tanaab/agent-system/agent-system-dispatch-v2" "$TMPDIR/notification-dispatch-before.json"
test ! -e "$(jq -er .worktree "$TMPDIR/notification-dispatch-before.json")"
helper=$(jq -er .childSessionKey "$TMPDIR/notification-helper.json")
openclaw-fixture-gateway sessions.describe --params "$(jq -nc --arg key "$helper" '{key:$key}')" --json | jq -e '.session.archived == true or .session.archivedAt != null'
test "$(git --git-dir="$(cat "$TMPDIR/notification-git-dir")" rev-parse "$(cat "$TMPDIR/notification-dirty-branch")")" = "$(cat "$TMPDIR/notification-dirty-tip")"

# should admit another disposable issue for unavailable-session retirement
cd "$GITHUB_WORKSPACE/examples/openclaw-notifications-retirement/emori"
node --import tsx "$GITHUB_WORKSPACE/scripts/notification-fixture-github.ts" create --title "agent-system-test-$GITHUB_REPOSITORY_ID-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT- Agent System unavailable session $GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT" --body-file "$GITHUB_WORKSPACE/examples/openclaw-notifications-retirement/issue.md" > "$TMPDIR/notification-unavailable-issue.json"
number=$(jq -er .number "$TMPDIR/notification-unavailable-issue.json")
node --import tsx "$GITHUB_WORKSPACE/scripts/notification-fixture-github.ts" assign --number "$number" | jq -e 'any(.assignees[]; .login == "tanaabot")'
cd "$GITHUB_WORKSPACE/examples/openclaw-notifications-retirement/tanaabot"
run_id=$(node --import tsx "$GITHUB_WORKSPACE/scripts/refresh-notifications.ts" --repository tanaabased/big-test-bucket --kind issue --number "$number")
node --import tsx "$GITHUB_WORKSPACE/scripts/wait-for-agent-run.ts" "$run_id" 600000
openclaw agent-system notifications wait --repository tanaabased/big-test-bucket --kind issue --number "$number" --for worktree-ready --timeout 600 --json > "$TMPDIR/notification-unavailable-plan.json"
conversation=$(jq -er .observation.items[0].workflow.conversation "$TMPDIR/notification-unavailable-plan.json")
node "$GITHUB_WORKSPACE/scripts/sqlite-example-state.mjs" dispatch | jq -es --arg conversation "$conversation" '[.[].records[] | select(.threadId == $conversation)] | if length == 1 then .[0] else error("one dispatch record required") end' > "$TMPDIR/notification-unavailable-before.json"
run_id=$(jq -er '(.nativeTurns | map(select(.role == "assessment")) | last | .turn).runId' "$TMPDIR/notification-unavailable-before.json")
node --import tsx "$GITHUB_WORKSPACE/scripts/wait-for-agent-run.ts" "$run_id" 600000

# should record explicit retirement of open assigned work without archiving its active turn
cd "$GITHUB_WORKSPACE/examples/openclaw-notifications-retirement/tanaabot"
conversation=$(jq -er .threadId "$TMPDIR/notification-unavailable-before.json")
session_id=$(jq -er .sessionCreation.sessionId "$TMPDIR/notification-unavailable-before.json")
receipt=$(jq -er .id "$TMPDIR/notification-unavailable-before.json")
leaf=$(openclaw-fixture-gateway chat.history --params "$(jq -nc --arg key "$conversation" '{sessionKey:$key,limit:1}')" --json | jq -er .sessionInfo.activeLeafEntryId)
params="$(jq -nc --arg key "$conversation" --arg session "$session_id" --arg leaf "$leaf" --arg receipt "$receipt" '{sessionKey:$key,agentId:"retirement-tanaabot",sessionId:$session,message:("Retire this managed task now " + $receipt),queueMode:"followup",deliver:false,expectedLeafEntryId:$leaf,idempotencyKey:"notification-manual-retire"}')"
node --input-type=module -e 'import { callGatewayFromCli } from "openclaw/plugin-sdk/gateway-runtime"; const result = await callGatewayFromCli("chat.send", {json:true}, JSON.parse(process.argv[1]), {scopes:["operator.admin"],progress:false,sharedStateMode:"read-only"}); console.log(JSON.stringify(result));' "$params" | jq -e '.runId == "notification-manual-retire"'
node --import tsx "$GITHUB_WORKSPACE/scripts/wait-for-agent-run.ts" notification-manual-retire 600000
node "$GITHUB_WORKSPACE/scripts/sqlite-example-state.mjs" dispatch | jq -es --arg id "$receipt" '[.[].records[] | select(.id == $id)] | length == 1 and (.[0] | .retirement.reason == "operator-requested" and .retirement.eligibleAt == .retirement.operatorRequest.at and .retirement.code == "retirement-native-work-unresolved" and .retirement.archivedAt == null)'
openclaw agent-system tool gh -- api "repos/tanaabased/big-test-bucket/issues/$(jq -er .number "$TMPDIR/notification-unavailable-issue.json")" | jq -e '.state == "open" and any(.assignees[]; .login == "tanaabot")'

# should leave a dirty managed checkout after deleting its exact completed session
worktree=$(jq -er .worktree "$TMPDIR/notification-unavailable-before.json")
echo discard > "$worktree/retirement-local-only.txt"
conversation=$(jq -er .threadId "$TMPDIR/notification-unavailable-before.json")
session_id=$(jq -er .sessionCreation.sessionId "$TMPDIR/notification-unavailable-before.json")
openclaw-fixture-gateway sessions.delete --params "$(jq -nc --arg key "$conversation" --arg id "$session_id" '{key:$key,expectedSessionId:$id,deleteTranscript:true}')" --json | jq -e '.deleted == true'
test -d "$(jq -er .worktree "$TMPDIR/notification-unavailable-before.json")"
openclaw-fixture-gateway sessions.describe --params "$(jq -nc --arg key "$conversation" '{key:$key}')" --json | jq -e '.session == null'

# should reconcile manual retirement of the preserved checkout without inventing archival
# allow the bounded observation interval to elapse; cleanup grace is zero.
sleep 61
cd "$GITHUB_WORKSPACE/examples/openclaw-notifications-retirement/tanaabot"
number=$(jq -er .number "$TMPDIR/notification-unavailable-issue.json")
run_id=$(node --import tsx "$GITHUB_WORKSPACE/scripts/refresh-notifications.ts" --repository tanaabased/big-test-bucket --kind issue --number "$number")
node --import tsx "$GITHUB_WORKSPACE/scripts/wait-for-agent-run.ts" "$run_id" 600000
node --import tsx "$GITHUB_WORKSPACE/examples/openclaw-notifications-retirement/verify-disposal.ts" "$XDG_CONFIG_HOME/tanaab/agent-system/agent-system-dispatch-v2" "$TMPDIR/notification-unavailable-before.json"
worktree=$(jq -er .worktree "$TMPDIR/notification-unavailable-before.json")
test ! -e "$worktree"
openclaw agent-system tool worktree -- list | jq -e --arg path "$worktree" 'all(.[]; .path != $path)'
```

## Testing Reset

```bash
# should enroll paused pickup after retirement while retaining consumed assignment evidence
cd "$GITHUB_WORKSPACE/examples/openclaw-notifications-retirement/tanaabot"
node "$GITHUB_WORKSPACE/scripts/sqlite-example-state.mjs" intake | jq -es --slurpfile before "$TMPDIR/notification-dispatch-before.json" 'any(.[].observedAssignments[]?; .consumedBy == $before[0].id)'
milestone=$(GH_TOKEN="$GH_TOKEN_TANAABOT" gh api --method POST repos/tanaabased/big-test-bucket/milestones -f "title=agent-system-test-$GITHUB_REPOSITORY_ID-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT-reset" --jq .number)
printf '%s\n' "$milestone" > "$TMPDIR/reset-milestone"
node --input-type=module - "$milestone" <<'NODE'
import {readFileSync,writeFileSync} from 'node:fs';
import {parse,stringify} from 'yaml';
const manifest=parse(readFileSync('agent.yaml','utf8'));
manifest.github['issue-pickup']={paused:true,start:'00:00',window:'1 hour',projects:[{repository:'tanaabased/big-test-bucket',milestone:{number:Number(process.argv[2]),policy:'only'}}]};
writeFileSync('agent.yaml',stringify(manifest));
NODE
openclaw agent-system install --yes --json | jq -e 'any(.outcomes[]; .stepId == "github-issue-pickup" and .status == "created")'

# should preview the selected agent with a masked coordinator before confirmation
cd "$GITHUB_WORKSPACE/examples/openclaw-notifications-retirement/tanaabot"
openclaw agent-system notifications reset --agent retirement-tanaabot --fresh --preview --json > "$TMPDIR/reset-preview.json"
jq -e '.status == "confirmation-required" and .targets[0].fresh == true and (.targets[0].jobs | index("github-issue-pickup")) != null and ([.targets[0].resources[] | select(.kind == "coordinator")] | length) == 2' "$TMPDIR/reset-preview.json"
old_coordinator=$(jq -er '.targets[0].resources | map(select(.kind == "coordinator")) | .[0].description' "$TMPDIR/reset-preview.json")
human_preview=$(NO_COLOR=1 openclaw agent-system notifications reset --agent retirement-tanaabot --fresh --preview)
printf '%s\n' "$human_preview" | grep -F 'agent' | grep -F 'retirement-tanaabot'
masked_coordinator=$(jq -er '.targets[0].resources | map(select(.kind == "coordinator")) | "***" + .[0].description[-4:]' "$TMPDIR/reset-preview.json")
printf '%s\n' "$human_preview" | grep -F 'coordinator' | grep -F "$masked_coordinator"
if printf '%s\n' "$human_preview" | grep -F "$old_coordinator"; then
  exit 1
fi

# should replace both notification chats and restore their independent prior settings
cd "$GITHUB_WORKSPACE/examples/openclaw-notifications-retirement/tanaabot"
old_coordinator=$(jq -er '.targets[0].resources | map(select(.kind == "coordinator")) | .[0].description' "$TMPDIR/reset-preview.json")
confirmation=$(jq -er .confirmation "$TMPDIR/reset-preview.json")
openclaw agent-system notifications reset --agent retirement-tanaabot --fresh --confirmation "$confirmation" --yes --json | jq -e '.results | length == 1 and .[0].status == "complete" and .[0].automationRestored == true'
old_pickup=$(jq -er '.targets[0].resources | map(select(.kind == "coordinator")) | .[1].description' "$TMPDIR/reset-preview.json")
for old_chat in "$old_coordinator" "$old_pickup"; do
  openclaw-fixture-gateway sessions.describe --params "$(jq -nc --arg key "$old_chat" '{key:$key}')" --json | jq -e '.session.archived == true'
done
openclaw agent-system automations list --agent retirement-tanaabot --json | tee "$TMPDIR/reset-automations-after.json" | jq -e '.status == "aligned" and any(.jobs[]; .id == "github-issue-assignment" and .nativeEnabled == true) and any(.jobs[]; .id == "github-issue-pickup" and .nativeEnabled == false)'
pickup=$(jq -er '.jobs[] | select(.id == "github-issue-pickup") | .routing | sub("^session:"; "")' "$TMPDIR/reset-automations-after.json")
test "$pickup" != "$old_pickup"
coordinator=$(jq -er '.jobs[] | select(.id == "github-issue-assignment") | .routing | sub("^session:"; "")' "$TMPDIR/reset-automations-after.json")
openclaw-fixture-gateway sessions.describe --params "$(jq -nc --arg key "$coordinator" '{key:$key}')" --json | jq -e '.session.category == "AGENT SYSTEM"'
node "$GITHUB_WORKSPACE/scripts/sqlite-example-state.mjs" dispatch | jq -es 'all(.[]; (.records | length) == 0 and .resetGeneration != null)'
node "$GITHUB_WORKSPACE/scripts/sqlite-example-state.mjs" intake | jq -es --slurpfile before "$TMPDIR/notification-dispatch-before.json" 'all(.[].observedAssignments[]?; .consumedBy != $before[0].id)'
openclaw agent-system notifications status --agent retirement-tanaabot --json | jq -e '.baseline.status == "ready" and (.items | length) == 0'
```

## Cleanup

GitHub issues, PRs, branches, and SSH registrations persist beyond the runner. Quiesce the Gateway once before disposing of those resources; the runner owns local files and the mock process.

```bash
# should stop the isolated gateway before deleting the disposable pickup milestone
openclaw-gateway stop --timeout 340
milestone=$(cat "$TMPDIR/reset-milestone")
GH_TOKEN="$GH_TOKEN_TANAABOT" gh api --method DELETE "repos/tanaabased/big-test-bucket/milestones/$milestone"

# should report strict model failures after the final native turn
curl --fail-with-body --silent --show-error http://127.0.0.1:4010/proof/diagnostics
```
