# OpenClaw PR Operator Update Example

After one delivered draft PR, preview its reviewers and read its plan and card with a dirty checkout, then accept operator follow-up commits and title/body updates while retaining the same PR and issue announcement.

## What Belongs Here

- Non-closing draft publication and subsequent revisions retain task tracking without GitHub closing references.
- Reviewer preview from current configuration without requesting a review, and plan/card readback with uncommitted edits without another announcement.
- Native operator binding to the exact retained PR without changing earlier publication receipts, then operator-driven changes to committed content and PR title/body.
- An advanced pushed head with unchanged issue, chat, checkout, PR identity, feedback receipts, and announcement.

## What Does Not Belong Here

- Ordinary assignment, initial delivery, and uninterrupted feedback: [PR journey](../openclaw-pr-journey/README.md).
- Collaborator reconciliation and uninterrupted feedback: [PR journey](../openclaw-pr-journey/README.md).
- Mode transitions and implementation clarification: [progression](../openclaw-issue-auto-plan/README.md). Inline review-thread processing and replacement-coordinator recovery remain separate acceptance work.

## Notes

- Strict AIMock supplies the model text and tool choices. GitHub requests, chat execution, dispatch, managed Git, and native conversation history still run normally. Only Tanaabot is assigned; EMORI creates the test issues and comments.
- Each job prepares its own issue, assessment, and linked PR. Refreshes target only this issue; a 24-hour schedule avoids unrelated discovery.
- The reviewer manifest and uncommitted readback edit are restored before the follow-up commits.
- The first follow-up also invokes `delivery bind` on its exact retained PR in the real agent/tool loop; this adds one tool call, no chat, model turn, or provider fixture. Missing-receipt adoption and replacement remain component/native acceptance below.
- Operator follow-ups use the current turn’s retained task facts with intake scheduling disabled, without an implementation-context call or another handoff. Delivery preserves the same PR and announcement, and each turn displays the refreshed PR card.
- A second operator revision proves that completion does not freeze later edits; both revisions preserve the initial feedback-owned implementation history.
- Native operator messages use the public Gateway SDK with `operator.admin`; the enrolled dispatch device retains `operator.read` and `operator.write`. Native transcript receipts bind the input.
- If GitHub has not yet observed the pushed head, the shared fixture checks the same delivery through at most three prepare/publish passes. Unknown failures and uncertain writes never create replacement PRs.

## Native replacement acceptance

In an isolated disposable installation, retain an idle managed issue task and its open same-repository PR but no local delivery receipt. From a separate native operator chat, preview and apply `recover` with the exact predecessor and PR; retry the same receipt after an interrupted creation. Verify one successor at the fetched head on a distinct local branch/checkout, unchanged predecessor work and assessment, exact local claim transfer, and refusal of old-chat execution. Complete one small successor commit and non-force update to the same PR without replaying the predecessor announcement. Verify its PR card appears without false pending notice or instructions to compose or send another announcement. A changed head, active predecessor, denied creation, or external claim must stop the attempt. This costs one operator turn, one successor assessment/implementation journey, and one small PR update; it remains separate from the executable retained-binding check below. Component fakes do not establish installed acceptance.

## Native continuation acceptance

Resume the admitted chat through an authorized native handoff after its earlier workflow
turn has completed. Publish a material Task Update from that new run without a fresh
human message or a recorded assessment/work turn. Verify the exact issue/PR destination
and one publication receipt; cancelled input, another session incarnation, and reset or
retired ownership must remain rejected.

Also resume already-approved work with a trusted native input whose journal identity
differs from the execution run, then prepare and publish its PR update without another
approval or handoff. Repeat with queued inputs: select only the exact consumed input,
never a neighbor or an arbitrary earlier approval. Preserve newer restrictions and the
original uncertain-publication receipt; reconcile it without creating a duplicate.
Exercise native OpenClaw and OpenClaw-hosted Codex through their shared managed boundary.
Standalone Codex uses its own continuation evidence, not OpenClaw history.

Controlled components cover continuation and refusal cases. Installed handoff,
resume/queue execution and publication remain separate CI acceptance work, not a
claim established by the ordinary follow-ups below.

## Setup

```bash
# should prepare the packed plugin and strict notification fixture
openclaw-setup --workspace "$TMPDIR/main" --agent-system "$AGENT_SYSTEM_PACKAGE" --needs-secret-service --needs-ssh-key --yolo
openclaw-aimock prepare --scenario openclaw-pr-update
openclaw config set plugins.entries.skill-workshop.config.autonomous.mode off
openclaw config get plugins.entries.skill-workshop.config.autonomous.mode --json | jq -e '. == "off"'
# keep unrelated nightly memory turns out of the strict notification fixture
openclaw config set plugins.entries.memory-core.config.dreaming.enabled false --strict-json

# should prepare the declared identity pins and isolated ssh fixture
mkdir -p "$GITHUB_WORKSPACE/examples/openclaw-pr-update/tanaabot/keys" "$HOME/.ssh"
actor_node=$(GH_TOKEN="$GH_TOKEN_EMORI" gh api user --jq 'select(.login == "emoriwan") | .node_id')
sed -e "s|__ACTOR_NODE_ID__|$actor_node|g" -e "s|__GITHUB_REPOSITORY_ID__|$GITHUB_REPOSITORY_ID|g" -e "s|__GITHUB_RUN_ID__|$GITHUB_RUN_ID|g" -e "s|__GITHUB_RUN_ATTEMPT__|$GITHUB_RUN_ATTEMPT|g" "$GITHUB_WORKSPACE/examples/openclaw-pr-update/tanaabot/agent.yaml" > "$TMPDIR/notification-agent.yaml"
mv "$TMPDIR/notification-agent.yaml" "$GITHUB_WORKSPACE/examples/openclaw-pr-update/tanaabot/agent.yaml"
cp "$HOME/.ssh/big-test-bucket-ssh" "$GITHUB_WORKSPACE/examples/openclaw-pr-update/tanaabot/keys/id_ed25519"
cp "$HOME/.ssh/big-test-bucket-ssh.pub" "$GITHUB_WORKSPACE/examples/openclaw-pr-update/tanaabot/keys/id_ed25519.pub"
cp "$GITHUB_WORKSPACE/fixtures/github.com.known_hosts" "$HOME/.ssh/known_hosts"

# should start the isolated gateway
OPENCLAW_LOG_LEVEL=info openclaw-gateway start
openclaw-pause-fixture-check

# should install emori in its fixture workspace
set -o pipefail
registration_diagnostics() {
  registration_status=$?
  if test "$registration_status" -ne 0; then
    node --import tsx "$GITHUB_WORKSPACE/scripts/registration-evidence.ts" pr-update-emori || true
  fi
  exit "$registration_status"
}
trap registration_diagnostics EXIT
cd "$GITHUB_WORKSPACE/examples/openclaw-pr-update/emori"
openclaw agent-system install --json

# should install tanaabot and activate native intake with explicit dispatch enrollment
set -o pipefail
activation_diagnostics() {
  activation_status=$?
  if test "$activation_status" -ne 0; then
    node --import tsx "$GITHUB_WORKSPACE/scripts/registration-evidence.ts" pr-update-tanaabot || true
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
cd "$GITHUB_WORKSPACE/examples/openclaw-pr-update/tanaabot"
openclaw agent-system install --yes --json > "$TMPDIR/notification-install.json"
openclaw agent-system notifications wait --for baseline-ready --timeout 30 --json | jq -e '.status == "completed"'

# should create an issue as emori and assign it as tanaabot after the safe intake baseline
cd "$GITHUB_WORKSPACE/examples/openclaw-pr-update/emori"
node --import tsx "$GITHUB_WORKSPACE/scripts/notification-fixture-github.ts" create --title "agent-system-test-$GITHUB_REPOSITORY_ID-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT- Agent System openclaw-pr-update $GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT" --body-file "$GITHUB_WORKSPACE/examples/openclaw-pr-update/issue.md" | tee "$TMPDIR/notification-issue.json" | jq -e '.state == "open" and .user.login == "emoriwan" and (.assignees | length) == 0'
number=$(jq -er .number "$TMPDIR/notification-issue.json")
cd "$GITHUB_WORKSPACE/examples/openclaw-pr-update/tanaabot"
node --import tsx "$GITHUB_WORKSPACE/scripts/notification-fixture-github.ts" assign --number "$number" | jq -e 'any(.assignees[]; .login == "tanaabot")'

# should complete native assessment after intake creates the issue chat
cd "$GITHUB_WORKSPACE/examples/openclaw-pr-update/tanaabot"
run_id=$(node --import tsx "$GITHUB_WORKSPACE/scripts/refresh-notifications.ts" --repository tanaabased/big-test-bucket --kind issue --number "$(jq -er .number "$TMPDIR/notification-issue.json")")
node --import tsx "$GITHUB_WORKSPACE/scripts/wait-for-agent-run.ts" "$run_id" 600000
number=$(jq -er .number "$TMPDIR/notification-issue.json")
openclaw agent-system notifications wait --repository tanaabased/big-test-bucket --kind issue --number "$number" --for worktree-ready --refresh --timeout 600 --json | tee "$TMPDIR/notification-plan.json" | jq -e '.status == "completed" and (.observation.items | length) == 1'
conversation=$(jq -er .observation.items[0].workflow.conversation "$TMPDIR/notification-plan.json")
assessment_run=$(node "$GITHUB_WORKSPACE/scripts/sqlite-example-state.mjs" dispatch | jq -ers --arg key "$conversation" '[.[].records[] | select(.threadId == $key)][0] | (.nativeTurns | map(select(.role == "assessment")) | last | .turn).runId')
node --import tsx "$GITHUB_WORKSPACE/scripts/wait-for-agent-run.ts" "$assessment_run" 600000
node "$GITHUB_WORKSPACE/scripts/sqlite-example-state.mjs" dispatch | jq -es --arg conversation "$conversation" '[.[].records[] | select(.threadId == $conversation)] | if length == 1 then .[0] else error("one dispatch record required") end' > "$TMPDIR/notification-dispatch-before.json"
run_id=$(jq -er '(.nativeTurns | map(select(.role == "assessment")) | last | .turn).runId' "$TMPDIR/notification-dispatch-before.json")
node --import tsx "$GITHUB_WORKSPACE/scripts/wait-for-agent-run.ts" "$run_id" 600000
node "$GITHUB_WORKSPACE/scripts/sqlite-example-state.mjs" dispatch | jq -es --arg conversation "$conversation" '[.[].records[] | select(.threadId == $conversation)] | if length == 1 then .[0] else error("one dispatch record required") end' > "$TMPDIR/notification-dispatch-before.json"

# should implement approved github direction without an extra decision and publish its linked pr
set -o pipefail
feedback_checkpoint() {
  node "$GITHUB_WORKSPACE/scripts/sqlite-example-state.mjs" dispatch | jq -cs --slurpfile receipt "$TMPDIR/notification-initial-source.json" --arg source "$(jq -r '.node_id // ""' "$TMPDIR/notification-initial-source.json")" '{source:($receipt[0] | {node_id,created_at,updated_at}),checkpoints:[.[] | {discoveryCheckedAt,discoveryCycleAt,discoveryProgress,records:[.records[] | {id,nativeInactive,blocker,assessmentTurn:((.nativeTurns | map(select(.role == "assessment")) | last | .turn) | {runId,status,consumedByEventId,replyEventId}),feedback:(.feedback | {code,startedAt,scannedTime,discoveryPending,admission,watermarks,discovery:((.discovery // {}) | with_entries(.value |= {since,startedAt,reads:(.reads | to_entries | map({key,hasSource:(.value | contains($source))}))})),baselineHasSource:([.baseline[][]? | fromjson | select(.nodeId == $source)] | length),events:[.events[]? | {id,sourceId,revision,phase,code,policyHeld,turn}]} )}]}]}' >&2
}
feedback_diagnostics() {
  feedback_status=$?
  if test "$feedback_status" -ne 0; then
    feedback_checkpoint || true
  fi
  exit "$feedback_status"
}
trap feedback_diagnostics EXIT
cd "$GITHUB_WORKSPACE/examples/openclaw-pr-update/emori"
number=$(jq -er .number "$TMPDIR/notification-issue.json")
node --import tsx "$GITHUB_WORKSPACE/scripts/notification-fixture-github.ts" comment --number "$number" --body '@tanaabot Please implement our agreed plan and open its pull request as draft.' > "$TMPDIR/notification-initial-source.json"
cd "$GITHUB_WORKSPACE/examples/openclaw-pr-update/tanaabot"
feedback_checkpoint
feedback_run=
for attempt in 1 2 3; do
  run_id=$(node --import tsx "$GITHUB_WORKSPACE/scripts/refresh-notifications.ts" --repository tanaabased/big-test-bucket --kind issue --number "$number")
  node --import tsx "$GITHUB_WORKSPACE/scripts/wait-for-agent-run.ts" "$run_id" 600000
  feedback_checkpoint
  feedback_run=$(node "$GITHUB_WORKSPACE/scripts/sqlite-example-state.mjs" dispatch | jq -rs --slurpfile source "$TMPDIR/notification-initial-source.json" '[.[].records[].feedback.events[]? | select(.sourceId == $source[0].node_id and (.source | fromjson).updatedAt == $source[0].updated_at)] | if length == 1 then .[0].turn.runId // empty else error("one exact initial feedback revision required") end')
  if test -n "$feedback_run"; then
    break
  fi
  node "$GITHUB_WORKSPACE/scripts/sqlite-example-state.mjs" dispatch | jq -es --slurpfile source "$TMPDIR/notification-initial-source.json" '[.[].records[].feedback.events[]? | select(.sourceId == $source[0].node_id and (.source | fromjson).updatedAt == $source[0].updated_at)] | length == 1 and .[0].phase == "queued" and .[0].turn == null and .[0].code == null and .[0].policyHeld == null'
done
node --import tsx "$GITHUB_WORKSPACE/scripts/wait-for-agent-run.ts" "$feedback_run" 600000
node "$GITHUB_WORKSPACE/scripts/sqlite-example-state.mjs" dispatch | jq -es '[.[].records[]] | if length == 1 then .[0] else error("one dispatch record required") end' > "$TMPDIR/notification-delivery.json"
jq -e --slurp '.[0].id == .[1].id and .[0].threadId == .[1].threadId and .[0].worktree == .[1].worktree and .[1].progression.stage == "implementation" and .[1].progression.via == "operator" and .[1].delivery.reconciled == true and .[1].delivery.binding.sessionId == .[1].sessionCreation.sessionId and .[1].delivery.binding.issueId == .[1].feedback.events[0].nodeId' "$TMPDIR/notification-dispatch-before.json" "$TMPDIR/notification-delivery.json"

# should capture the original issue announcements before the later operation
cd "$GITHUB_WORKSPACE/examples/openclaw-pr-update/tanaabot"
number=$(jq -er .number "$TMPDIR/notification-issue.json")
openclaw agent-system tool gh -- api "repos/tanaabased/big-test-bucket/issues/$number/comments" > "$TMPDIR/notification-announcements.json"
```

## Testing

```bash
# should disable intake scheduling before ordinary native updates
cd "$GITHUB_WORKSPACE/examples/openclaw-pr-update/tanaabot"
native=$(openclaw agent-system automations list --json | jq -er '.jobs[] | select(.id == "github-issue-assignment") | .nativeId')
openclaw cron edit "$native" --disable --json | jq -e '.enabled == false'

# should prepare delivery with a newly configured compact reviewer without requesting a review
cd "$GITHUB_WORKSPACE/examples/openclaw-pr-update/tanaabot"
cp agent.yaml "$TMPDIR/notification-pre-reviewer.yaml"
trap 'cp "$TMPDIR/notification-pre-reviewer.yaml" "$GITHUB_WORKSPACE/examples/openclaw-pr-update/tanaabot/agent.yaml"' EXIT
node --input-type=module -e 'import {readFileSync,writeFileSync} from "node:fs"; import {parseDocument} from "yaml"; const doc=parseDocument(readFileSync("agent.yaml","utf8")); doc.setIn(["github","issue-assignment","reviewers"],["@emoriwan"]); writeFileSync("agent.yaml",String(doc));'
conversation=$(jq -er .threadId "$TMPDIR/notification-delivery.json")
session_id=$(jq -er .sessionCreation.sessionId "$TMPDIR/notification-delivery.json")
receipt=$(jq -er .id "$TMPDIR/notification-delivery.json")
leaf=$(openclaw-fixture-gateway chat.history --params "$(jq -nc --arg key "$conversation" '{sessionKey:$key,limit:1}')" --json | jq -er .sessionInfo.activeLeafEntryId)
params="$(jq -nc --arg key "$conversation" --arg session "$session_id" --arg leaf "$leaf" --arg receipt "$receipt" '{sessionKey:$key,agentId:"pr-update-tanaabot",sessionId:$session,message:("Operator request for managed issue " + $receipt + ": Preview reviewer delivery without publishing."),queueMode:"followup",deliver:false,expectedLeafEntryId:$leaf,idempotencyKey:"notification-reviewer-preview"}')"
node --input-type=module -e 'import { callGatewayFromCli } from "openclaw/plugin-sdk/gateway-runtime"; const result = await callGatewayFromCli("chat.send", {json:true}, JSON.parse(process.argv[1]), {scopes:["operator.admin"],progress:false,sharedStateMode:"read-only"}); console.log(JSON.stringify(result));' "$params" | jq -e '.runId == "notification-reviewer-preview"'
node --import tsx "$GITHUB_WORKSPACE/scripts/wait-for-agent-run.ts" "notification-reviewer-preview" 600000
cp "$TMPDIR/notification-pre-reviewer.yaml" agent.yaml
trap - EXIT
pr=$(jq -er .delivery.pullRequest.pullRequestNumber "$TMPDIR/notification-delivery.json")
openclaw agent-system tool gh -- api "repos/tanaabased/big-test-bucket/pulls/$pr/requested_reviewers" --jq '.users' | jq -e 'length == 0'

# should show the conversation plan and complete card for the same pull request despite later uncommitted edits
worktree=$(jq -er .worktree "$TMPDIR/notification-delivery.json")
restore_readback_edit() {
  node --input-type=module -e 'import {readFileSync,writeFileSync} from "node:fs"; const p=process.argv[1]; const text=readFileSync(p,"utf8"); const suffix="Uncommitted follow-up work.\n"; if(!text.endsWith(suffix)) throw new Error("fixture line missing"); writeFileSync(p,text.slice(0,-suffix.length));' "$worktree/README.md"
}
printf '%s\n' 'Uncommitted follow-up work.' >> "$worktree/README.md"
trap restore_readback_edit EXIT
conversation=$(jq -er .threadId "$TMPDIR/notification-delivery.json")
session_id=$(jq -er .sessionCreation.sessionId "$TMPDIR/notification-delivery.json")
receipt=$(jq -er .id "$TMPDIR/notification-delivery.json")
leaf=$(openclaw-fixture-gateway chat.history --params "$(jq -nc --arg key "$conversation" '{sessionKey:$key,limit:1}')" --json | jq -er .sessionInfo.activeLeafEntryId)
params="$(jq -nc --arg key "$conversation" --arg session "$session_id" --arg leaf "$leaf" --arg receipt "$receipt" '{sessionKey:$key,agentId:"pr-update-tanaabot",sessionId:$session,message:("Operator request for managed issue " + $receipt + ": Show the plan from this conversation and existing PR card again."),queueMode:"followup",deliver:false,expectedLeafEntryId:$leaf,idempotencyKey:"notification-retry"}')"
node --input-type=module -e 'import { callGatewayFromCli } from "openclaw/plugin-sdk/gateway-runtime"; const result = await callGatewayFromCli("chat.send", {json:true}, JSON.parse(process.argv[1]), {scopes:["operator.admin"],progress:false,sharedStateMode:"read-only"}); console.log(JSON.stringify(result));' "$params" | jq -e '.runId == "notification-retry"'
node --import tsx "$GITHUB_WORKSPACE/scripts/wait-for-agent-run.ts" "notification-retry" 600000
cd "$GITHUB_WORKSPACE/examples/openclaw-pr-update/tanaabot"
branch=$(jq -er .delivery.binding.branch "$TMPDIR/notification-delivery.json")
openclaw agent-system tool gh -- pr list --repo tanaabased/big-test-bucket --head "$branch" --state all --json number,isDraft | jq -e --argjson pr "$(jq -er .delivery.pullRequest.pullRequestNumber "$TMPDIR/notification-delivery.json")" 'length == 1 and .[0].number == $pr and .[0].isDraft'
node "$GITHUB_WORKSPACE/scripts/sqlite-example-state.mjs" dispatch | jq -es --arg id "$receipt" --arg pr "$(jq -er .delivery.pullRequest.pullRequestNodeId "$TMPDIR/notification-delivery.json")" '[.[].records[] | select(.id == $id)] | length == 1 and .[0].delivery.pullRequest.pullRequestNodeId == $pr and .[0].delivery.reconciled == true'
node "$GITHUB_WORKSPACE/scripts/sqlite-example-state.mjs" dispatch | jq -es --arg id "$receipt" '[.[].records[] | select(.id == $id)] | .[0]' > "$TMPDIR/notification-recovered.json"
openclaw-fixture-gateway chat.history --params "$(jq -nc --arg key "$conversation" '{sessionKey:$key,limit:200,inputRunIds:["notification-retry"],maxChars:100000}')" --json > "$TMPDIR/notification-recovered-history.json"
jq -e --slurpfile saved "$TMPDIR/notification-recovered.json" 'any(.messages[]; .role == "assistant" and .__openclaw.runId == "notification-retry" and .stopReason == "stop" and ((.content | if type == "string" then . else map(.text // "") | join("") end) | startswith("> ") and contains("https://github.com/tanaabased/big-test-bucket/pull/" + ($saved[0].delivery.pullRequest.pullRequestNumber | tostring)) and (gsub("(?m)^> ?"; "") | (contains("#issuecomment-" + ($saved[0].announcement.receipt.databaseId | tostring)) | not))))' "$TMPDIR/notification-recovered-history.json"
openclaw-fixture-gateway sessions.describe --params "$(jq -nc --arg key "$conversation" '{key:$key}')" --json | jq -e --arg session "$session_id" --arg cwd "$(jq -er .worktree "$TMPDIR/notification-delivery.json")" '.session.sessionId == $session and .session.spawnedCwd == $cwd'
number=$(jq -er .number "$TMPDIR/notification-issue.json")
openclaw agent-system tool gh -- api "repos/tanaabased/big-test-bucket/issues/$number/comments" | jq -e --slurpfile before "$TMPDIR/notification-announcements.json" '[.[] | select(.user.login == "tanaabot") | .node_id] == [$before[0][] | select(.user.login == "tanaabot") | .node_id]'
restore_readback_edit
trap - EXIT

# should update the existing pr after a follow-up commit without another announcement
cd "$GITHUB_WORKSPACE/examples/openclaw-pr-update/tanaabot"
conversation=$(jq -er .threadId "$TMPDIR/notification-delivery.json")
session_id=$(jq -er .sessionCreation.sessionId "$TMPDIR/notification-delivery.json")
receipt=$(jq -er .id "$TMPDIR/notification-delivery.json")
leaf=$(openclaw-fixture-gateway chat.history --params "$(jq -nc --arg key "$conversation" '{sessionKey:$key,limit:1}')" --json | jq -er .sessionInfo.activeLeafEntryId)
pr=$(jq -er .delivery.pullRequest.pullRequestNumber "$TMPDIR/notification-delivery.json")
params="$(jq -nc --arg key "$conversation" --arg session "$session_id" --arg leaf "$leaf" --arg receipt "$receipt" --arg pr "$pr" '{sessionKey:$key,agentId:"pr-update-tanaabot",sessionId:$session,message:("Operator request for managed issue " + $receipt + ": Bind existing PR https://github.com/tanaabased/big-test-bucket/pull/" + $pr + ". Add a follow-up commit and update the existing PR title and body."),queueMode:"followup",deliver:false,expectedLeafEntryId:$leaf,idempotencyKey:"notification-update"}')"
node --input-type=module -e 'import { callGatewayFromCli } from "openclaw/plugin-sdk/gateway-runtime"; const result = await callGatewayFromCli("chat.send", {json:true}, JSON.parse(process.argv[1]), {scopes:["operator.admin"],progress:false,sharedStateMode:"read-only"}); console.log(JSON.stringify(result));' "$params" | jq -e '.runId == "notification-update"'
node --import tsx "$GITHUB_WORKSPACE/scripts/wait-for-agent-run.ts" "notification-update" 600000
node "$GITHUB_WORKSPACE/scripts/sqlite-example-state.mjs" dispatch | jq -es --arg id "$receipt" '[.[].records[] | select(.id == $id)] | .[0]' > "$TMPDIR/notification-first-update.json"
openclaw-fixture-gateway chat.history --params "$(jq -nc --arg key "$conversation" '{sessionKey:$key,inputRunIds:["notification-update"],limit:200,maxChars:100000}')" --json | jq -e --slurpfile saved "$TMPDIR/notification-first-update.json" 'any(.messages[]; .role == "assistant" and .__openclaw.runId == "notification-update" and .stopReason == "stop" and ((.content | if type == "string" then . else map(.text // "") | join("") end) | startswith("> ") and contains("https://github.com/tanaabased/big-test-bucket/pull/" + ($saved[0].delivery.pullRequest.pullRequestNumber | tostring)) and (gsub("(?m)^> ?"; "") | (contains("#issuecomment-" + ($saved[0].announcement.receipt.databaseId | tostring)) | not))))'
jq -e --slurp '.[1].delivery.reconciled == true and .[0].announcement.receipt == .[1].announcement.receipt' "$TMPDIR/notification-delivery.json" "$TMPDIR/notification-first-update.json"

# should publish another native edit while preserving the original publication receipts
cd "$GITHUB_WORKSPACE/examples/openclaw-pr-update/tanaabot"
conversation=$(jq -er .threadId "$TMPDIR/notification-first-update.json")
session_id=$(jq -er .sessionCreation.sessionId "$TMPDIR/notification-first-update.json")
receipt=$(jq -er .id "$TMPDIR/notification-first-update.json")
leaf=$(openclaw-fixture-gateway chat.history --params "$(jq -nc --arg key "$conversation" '{sessionKey:$key,limit:1}')" --json | jq -er .sessionInfo.activeLeafEntryId)
params="$(jq -nc --arg key "$conversation" --arg session "$session_id" --arg leaf "$leaf" --arg receipt "$receipt" '{sessionKey:$key,agentId:"pr-update-tanaabot",sessionId:$session,message:("Operator request for managed issue " + $receipt + ": Add another follow-up commit and update the existing PR."),queueMode:"followup",deliver:false,expectedLeafEntryId:$leaf,idempotencyKey:"notification-revision"}')"
node --input-type=module -e 'import { callGatewayFromCli } from "openclaw/plugin-sdk/gateway-runtime"; const result = await callGatewayFromCli("chat.send", {json:true}, JSON.parse(process.argv[1]), {scopes:["operator.admin"],progress:false,sharedStateMode:"read-only"}); console.log(JSON.stringify(result));' "$params" | jq -e '.runId == "notification-revision"'
node --import tsx "$GITHUB_WORKSPACE/scripts/wait-for-agent-run.ts" "notification-revision" 600000
node "$GITHUB_WORKSPACE/scripts/sqlite-example-state.mjs" dispatch | jq -es --arg id "$receipt" '[.[].records[] | select(.id == $id)] | .[0]' > "$TMPDIR/notification-updated.json"
openclaw-fixture-gateway chat.history --params "$(jq -nc --arg key "$conversation" '{sessionKey:$key,inputRunIds:["notification-revision"],limit:200,maxChars:100000}')" --json | jq -e --slurpfile saved "$TMPDIR/notification-updated.json" 'any(.messages[]; .role == "assistant" and .__openclaw.runId == "notification-revision" and .stopReason == "stop" and ((.content | if type == "string" then . else map(.text // "") | join("") end) | startswith("> ") and contains("https://github.com/tanaabased/big-test-bucket/pull/" + ($saved[0].delivery.pullRequest.pullRequestNumber | tostring)) and (gsub("(?m)^> ?"; "") | (contains("#issuecomment-" + ($saved[0].announcement.receipt.databaseId | tostring)) | not))))'
jq -e --slurp '.[1].delivery.binding.head != .[0].delivery.binding.head and .[1].delivery.pullRequest == .[0].delivery.pullRequest' "$TMPDIR/notification-first-update.json" "$TMPDIR/notification-updated.json"
jq -e --slurp '.[0].progression.stage == .[1].progression.stage and .[0].progression.via == .[1].progression.via and .[0].feedback == .[1].feedback and .[0].threadId == .[1].threadId and .[0].worktree == .[1].worktree and .[0].delivery.id == .[1].delivery.id and .[0].delivery.pullRequest == .[1].delivery.pullRequest and .[0].announcement == .[1].announcement and .[0].delivery.binding.head != .[1].delivery.binding.head and .[1].delivery.binding.head == .[1].delivery.pushedHead and .[1].delivery.reconciled == true and .[1].delivery.contentUpdate == null' "$TMPDIR/notification-delivery.json" "$TMPDIR/notification-updated.json"
pr=$(jq -er .delivery.pullRequest.pullRequestNumber "$TMPDIR/notification-updated.json")
openclaw agent-system tool gh -- pr view "$pr" --repo tanaabased/big-test-bucket --json number,title,body,headRefOid,isDraft,closingIssuesReferences | jq -e --slurpfile delivery "$TMPDIR/notification-updated.json" '.closingIssuesReferences == [] and .isDraft and .number == $delivery[0].delivery.pullRequest.pullRequestNumber and .headRefOid == $delivery[0].delivery.pushedHead and .title == "Document disposable notification fixture cleanup and verification" and (.body | contains("verifying the retained delivery after follow-up commits"))'
number=$(jq -er .number "$TMPDIR/notification-issue.json")
openclaw agent-system tool gh -- api "repos/tanaabased/big-test-bucket/issues/$number/comments" | jq -e --slurpfile before "$TMPDIR/notification-announcements.json" '[.[] | select(.user.login == "tanaabot") | .node_id] == [$before[0][] | select(.user.login == "tanaabot") | .node_id]'
```

## Manual merge acceptance

Only with explicit merge permission in disposable repositories, publish with
`closeIssue: false` against its default branch. Confirm task association and empty
`closingIssuesReferences`, merge that exact PR, then verify GitHub reports
`MERGED` for that PR and `OPEN` for its tracked issue. CI never merges shared fixtures.

## Native skill acceptance still required

The strict fixture above verifies repeated code/PR edits, not model selection of Task Update.
In a native acceptance run, replan in the delivered chat without assessment submission
or a saved revision; keep prior assessments readable. Then request a task progress update from the issue: use its linked
open PR, preserve an explicit issue destination, and return to the issue after the PR closes.
Verify one material comment, the configured reply skill and agent voice, and recovery of an
uncertain comment at its original destination. Keep the original issue announcement intact.
Refresh an unposted update after public discussion changes; recompose the same facts and
publish once. Grow retained task history before reconciling an uncertain update and verify
the original text and receipt are preserved without another post.
On both runtimes, repeat with a long discussion and a truncated comment sample: preserve
the visible limitations, inspect relevant omitted context when needed, and publish verified
current progress without loading a complete planning snapshot or PR file inventory.
Both adapters have controlled component coverage; native interpretation and voice remain unrun.

## Cleanup

GitHub issues, PRs, branches, and SSH registrations persist beyond the runner. Quiesce the Gateway once before disposing of those resources; the runner owns local files and the mock process.

```bash
# should stop the isolated gateway
openclaw-gateway stop --timeout 340

# should report strict model failures after the final native turn
curl --fail-with-body --silent --show-error http://127.0.0.1:4010/proof/diagnostics
```
