# OpenClaw PR Journey Example

Assign an issue, ask a planning question, and implement its approved GitHub answer to deliver a
linked PR from the same chat and worktree. Act on a PR comment, update that PR, and
publish a reply. Verify that another scan repeats none of the completed actions.

## What Belongs Here

- Launch an independent review in the isolated Gateway, follow both inline findings and the threaded reply, and verify approval of the repaired revision in the original reviewer chat. A second forced review pass preserves the original feedback receipt.
- Preserve a real collaborator commit while pushing approved feedback to the same PR.

- An initial question shown in chat and on GitHub, followed by an approved answer entering Work without rewriting the assessment or requiring another handoff.
- Pushed changes, issue linkage, configured recipients, and one issue announcement that also answers the implementation request, without a second completion reply.
- Intake notices acknowledging verified feedback delivery once, with counts and a link to the owning issue chat.
- One uninterrupted PR feedback change preserving the assessment, owner, checkout, PR, and announcement, with exact source attribution and duplicate prevention.

## What Does Not Belong Here

- Initial-turn Work and Auto Work delivery: [custom delivery](../openclaw-issue-work-custom/README.md).
- Recipient preview, dirty-checkout card readback, and operator updates: [PR operator update](../openclaw-pr-update/README.md).
- Provider deadline and interrupted reply recovery: [PR discovery](../openclaw-pr-discovery/README.md).
- Mode transitions and implementation clarification: [progression](../openclaw-issue-auto-plan/README.md). This journey exercises inline review threads; replacement-coordinator recovery is separate.

## Notes

- Assertions select this scenario’s issue owner and publication comments. Other jobs may discover the same repository; their assignment-claim control comments are not replies or announcements.

- For installed pilot acceptance, repeat the delivery with a custom working branch selected through managed Git and a disposable non-default PR base. Verify the provider head, base, and explicit issue link. The executable journey below exercises the repository default.

- Strict AIMock supplies the model text and tool choices. GitHub requests, chat execution, dispatch, managed Git, and native conversation history still run normally. Only Tanaabot is assigned; EMORI creates the test issues and comments.
- Each job prepares its own issue, assessment, and linked PR. Refreshes target only this issue; a 24-hour schedule avoids unrelated discovery.
- Approved GitHub comments retain their exact source, native turn, and publication receipts in the owning issue chat.
- The strict fixture chooses one combined completion announcement on the issue and a separate reply to later PR feedback. This verifies the publication paths, not a live model's judgment about whether an announcement fully answers a question.
- Feedback work enters through direct implementation with a scope argument; re-entry must preserve the existing feedback owner and its publication contract.
- If GitHub has not yet observed the pushed head, the shared fixture checks the same delivery through at most three prepare/publish passes. Unknown failures and uncertain writes never create replacement PRs.

## Announcement recovery acceptance

The ordinary journey does not establish recovery from a retained announcement
prerequisite failure. In a disposable CI installation, stop after publishing the
same linked PR but before announcing it, retain a transient provider-read failure,
and let the enrolled scheduler check it. Before eligibility, require no provider
check or delivery turn. At eligibility, an unchanged failure must advance backoff
without sending a delivery turn; repeated failures must exhaust the bounded budget.
When provider access recovers before exhaustion, require only the missing
announcement on the same PR, then one quiet repeat scan. Preserve a saved draft and
reconcile any uncertain post without another comment. After exhaustion, verify
explicit same-chat resumption after correction. Do not inject failures into a
production workflow or treat these acceptance steps as executed by this README's
ordinary journey; deterministic failure permutations belong to component tests.

For the missing-record acceptance case, start with a verified linked PR and no
PR-creation or implementation-completion record. Require composition and one
announcement, with no new PR or Git write. Announcing before composition must
explain the missing candidate. After a lost post response, remove only the
disposable checkout and relink the task; recovery must read the original comment
at its original destination without posting again. Native denial and a mismatched
PR must still stop publication. These are CI-only acceptance steps, not results
established by the ordinary journey below.

## Setup

```bash
# should prepare the packed plugin and strict notification fixture
openclaw-setup --workspace "$TMPDIR/main" --agent-system "$AGENT_SYSTEM_PACKAGE" --needs-secret-service --needs-ssh-key --yolo
openclaw-aimock prepare --scenario openclaw-pr-journey
openclaw config set plugins.entries.skill-workshop.config.autonomous.mode off
openclaw config get plugins.entries.skill-workshop.config.autonomous.mode --json | jq -e '. == "off"'
# keep unrelated nightly memory turns out of the strict notification fixture
openclaw config set plugins.entries.memory-core.config.dreaming.enabled false --strict-json

# should prepare the declared identity pins and isolated ssh fixture
mkdir -p "$GITHUB_WORKSPACE/examples/openclaw-pr-journey/tanaabot/keys" "$HOME/.ssh"
actor_node=$(GH_TOKEN="$GH_TOKEN_EMORI" gh api user --jq 'select(.login == "emoriwan") | .node_id')
sed -e "s|__ACTOR_NODE_ID__|$actor_node|g" -e "s|__GITHUB_REPOSITORY_ID__|$GITHUB_REPOSITORY_ID|g" -e "s|__GITHUB_RUN_ID__|$GITHUB_RUN_ID|g" -e "s|__GITHUB_RUN_ATTEMPT__|$GITHUB_RUN_ATTEMPT|g" "$GITHUB_WORKSPACE/examples/openclaw-pr-journey/tanaabot/agent.yaml" > "$TMPDIR/notification-agent.yaml"
mv "$TMPDIR/notification-agent.yaml" "$GITHUB_WORKSPACE/examples/openclaw-pr-journey/tanaabot/agent.yaml"
cp "$HOME/.ssh/big-test-bucket-ssh" "$GITHUB_WORKSPACE/examples/openclaw-pr-journey/tanaabot/keys/id_ed25519"
cp "$HOME/.ssh/big-test-bucket-ssh.pub" "$GITHUB_WORKSPACE/examples/openclaw-pr-journey/tanaabot/keys/id_ed25519.pub"
cp "$GITHUB_WORKSPACE/fixtures/github.com.known_hosts" "$HOME/.ssh/known_hosts"

# should start the isolated gateway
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
cd "$GITHUB_WORKSPACE/examples/openclaw-pr-journey/emori"
openclaw agent-system install --yes --json
openclaw agent-system automations list --json | jq -e 'any(.jobs[]; .id == "github-review-request" and .reviewBaseline.login == "emoriwan" and .reviewBaseline.source == "activation" and .reviewBaseline.at > 0)'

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
cd "$GITHUB_WORKSPACE/examples/openclaw-pr-journey/tanaabot"
openclaw agent-system install --yes --json > "$TMPDIR/notification-install.json"
openclaw agent-system notifications wait --for baseline-ready --timeout 30 --json | jq -e '.status == "completed"'
```

## Testing

```bash
# should create an issue as emori and assign it as tanaabot after the safe intake baseline
set -euo pipefail
stage=create-issue
trap 'status=$?; if test "$status" -ne 0; then echo "pr journey fixture failed at $stage" >&2; fi' EXIT
cd "$GITHUB_WORKSPACE/examples/openclaw-pr-journey/emori"
openclaw agent-system tool gh -- api --method POST repos/tanaabased/big-test-bucket/issues -f "title=agent-system-test-$GITHUB_REPOSITORY_ID-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT- Agent System openclaw-pr-journey $GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT" -F "body=@$GITHUB_WORKSPACE/examples/openclaw-pr-journey/issue.md" | tee "$TMPDIR/notification-issue.json" | jq -e '.state == "open" and .user.login == "emoriwan" and (.assignees | length) == 0'
number=$(jq -er .number "$TMPDIR/notification-issue.json")
stage=assign-issue
cd "$GITHUB_WORKSPACE/examples/openclaw-pr-journey/tanaabot"
openclaw agent-system tool gh -- api --method POST "repos/tanaabased/big-test-bucket/issues/$number/assignees" -f 'assignees[]=tanaabot' | jq -e 'any(.assignees[]; .login == "tanaabot")'

# should complete native assessment after intake creates the issue chat
cd "$GITHUB_WORKSPACE/examples/openclaw-pr-journey/tanaabot"
run_id=$(node --import tsx "$GITHUB_WORKSPACE/scripts/refresh-notifications.ts" --repository tanaabased/big-test-bucket --kind issue --number "$(jq -er .number "$TMPDIR/notification-issue.json")")
node --import tsx "$GITHUB_WORKSPACE/scripts/wait-for-agent-run.ts" "$run_id" 600000
number=$(jq -er .number "$TMPDIR/notification-issue.json")
openclaw agent-system notifications wait --repository tanaabased/big-test-bucket --kind issue --number "$number" --for worktree-ready --refresh --timeout 600 --json | tee "$TMPDIR/notification-plan.json" | jq -e '.status == "completed" and (.observation.items | length) == 1 and .observation.items[0].worktree == "ready"'
conversation=$(jq -er .observation.items[0].workflow.conversation "$TMPDIR/notification-plan.json")
assessment_run=$(node --import tsx "$GITHUB_WORKSPACE/scripts/review-journey-state.ts" dispatch | jq -ers --arg conversation "$conversation" '[.[].records[] | select(.threadId == $conversation)][0] | ((.nativeTurns | map(select(.role == "assessment")) | last | .turn) // (.nativeTurns | map(select(.role == "first")) | last | .turn)).runId')
node --import tsx "$GITHUB_WORKSPACE/scripts/wait-for-agent-run.ts" "$assessment_run" 600000
node --import tsx "$GITHUB_WORKSPACE/scripts/review-journey-state.ts" dispatch | jq -es --arg conversation "$conversation" '[.[].records[] | select(.threadId == $conversation)] | if length == 1 then .[0] else error("one dispatch record required") end' > "$TMPDIR/notification-dispatch-before.json"
run_id=$(jq -er '(.nativeTurns | map(select(.role == "assessment")) | last | .turn).runId' "$TMPDIR/notification-dispatch-before.json")
node --import tsx "$GITHUB_WORKSPACE/scripts/wait-for-agent-run.ts" "$run_id" 600000
node --import tsx "$GITHUB_WORKSPACE/scripts/review-journey-state.ts" dispatch | jq -es --arg conversation "$conversation" '[.[].records[] | select(.threadId == $conversation)] | if length == 1 then .[0] else error("one dispatch record required") end' > "$TMPDIR/notification-dispatch-before.json"

# should show the initial question in its chat and publish it on the original issue
cd "$GITHUB_WORKSPACE/examples/openclaw-pr-journey/tanaabot"
conversation=$(jq -er .threadId "$TMPDIR/notification-dispatch-before.json")
openclaw-fixture-gateway chat.history --params "$(jq -nc --arg key "$conversation" '{sessionKey:$key,limit:200}')" --json | jq -e 'any(.messages[]; .role == "assistant" and ((.content | if type == "string" then . else map(.text // "") | join("") end) | contains("Should disposable test issues be closed after capturing evidence?")))'
number=$(jq -er .number "$TMPDIR/notification-issue.json")
openclaw agent-system tool gh -- api "repos/tanaabased/big-test-bucket/issues/$number/comments" | jq -e 'any(.[]; .user.login == "tanaabot" and (.body | contains("Should disposable test issues")))'

# should implement approved github direction without an extra decision and publish its linked pr
set -o pipefail
feedback_checkpoint() {
  node --import tsx "$GITHUB_WORKSPACE/scripts/review-journey-state.ts" dispatch | jq -cs --slurpfile receipt "$TMPDIR/notification-initial-source.json" --arg source "$(jq -r '.node_id // ""' "$TMPDIR/notification-initial-source.json")" '{source:($receipt[0] | {node_id,created_at,updated_at}),checkpoints:[.[] | {discoveryCheckedAt,discoveryCycleAt,discoveryProgress,records:[.records[] | {id,nativeInactive,blocker,assessmentTurn:((.nativeTurns | map(select(.role == "assessment")) | last | .turn) | {runId,status,consumedByEventId,replyEventId}),feedback:(.feedback | {code,startedAt,scannedTime,discoveryPending,admission,watermarks,discovery:((.discovery // {}) | with_entries(.value |= {since,startedAt,reads:(.reads | to_entries | map({key,hasSource:(.value | contains($source))}))})),baselineHasSource:([.baseline[][]? | fromjson | select(.nodeId == $source)] | length),events:[.events[]? | {id,sourceId,revision,phase,code,policyHeld,turn}]} )}]}]}' >&2
}
feedback_diagnostics() {
  feedback_status=$?
  if test "$feedback_status" -ne 0; then
    feedback_checkpoint || true
  fi
  exit "$feedback_status"
}
trap feedback_diagnostics EXIT
cd "$GITHUB_WORKSPACE/examples/openclaw-pr-journey/emori"
number=$(jq -er .number "$TMPDIR/notification-issue.json")
openclaw agent-system tool gh -- api --method POST "repos/tanaabased/big-test-bucket/issues/$number/comments" -f 'body=@tanaabot Yes, close disposable test issues after capturing evidence. Please implement that and publish its pull request.' > "$TMPDIR/notification-initial-source.json"
cd "$GITHUB_WORKSPACE/examples/openclaw-pr-journey/tanaabot"
feedback_checkpoint
feedback_run=
for attempt in 1 2 3; do
  run_id=$(node --import tsx "$GITHUB_WORKSPACE/scripts/refresh-notifications.ts" --repository tanaabased/big-test-bucket --kind issue --number "$number")
  node --import tsx "$GITHUB_WORKSPACE/scripts/wait-for-agent-run.ts" "$run_id" 600000
  feedback_checkpoint
  feedback_run=$(node --import tsx "$GITHUB_WORKSPACE/scripts/review-journey-state.ts" dispatch | jq -rs --slurpfile source "$TMPDIR/notification-initial-source.json" '[.[].records[].feedback.events[]? | select(.sourceId == $source[0].node_id and (.source | fromjson).updatedAt == $source[0].updated_at)] | if length == 1 then .[0].turn.runId // empty else error("one exact initial feedback revision required") end')
  if test -n "$feedback_run"; then
    break
  fi
  node --import tsx "$GITHUB_WORKSPACE/scripts/review-journey-state.ts" dispatch | jq -es --slurpfile source "$TMPDIR/notification-initial-source.json" '[.[].records[].feedback.events[]? | select(.sourceId == $source[0].node_id and (.source | fromjson).updatedAt == $source[0].updated_at)] | length == 1 and .[0].phase == "queued" and .[0].turn == null and .[0].code == null and .[0].policyHeld == null'
done
node --import tsx "$GITHUB_WORKSPACE/scripts/wait-for-agent-run.ts" "$feedback_run" 600000
node --import tsx "$GITHUB_WORKSPACE/scripts/review-journey-state.ts" dispatch | jq -es --slurpfile owner "$TMPDIR/notification-dispatch-before.json" '[.[].records[] | select(.id == $owner[0].id)] | if length == 1 then .[0] else error("one dispatch record required") end' > "$TMPDIR/notification-delivery.json"
jq -e --slurp --arg issue_id "$(jq -er .node_id "$TMPDIR/notification-issue.json")" '.[0].id == .[1].id and .[0].threadId == .[1].threadId and .[0].worktree == .[1].worktree and .[1].progression.stage == "implementation" and .[1].progression.via == "operator" and .[1].delivery.reconciled == true and .[1].delivery.binding.sessionId == .[1].sessionCreation.sessionId and .[1].delivery.binding.issueId == $issue_id' "$TMPDIR/notification-dispatch-before.json" "$TMPDIR/notification-delivery.json"

# should answer the initial implementation request with one combined announcement
cd "$GITHUB_WORKSPACE/examples/openclaw-pr-journey/tanaabot"
number=$(jq -er .number "$TMPDIR/notification-issue.json")
openclaw agent-system tool gh -- api "repos/tanaabased/big-test-bucket/issues/$number/comments" | jq -e --slurpfile saved "$TMPDIR/notification-delivery.json" --slurpfile source "$TMPDIR/notification-initial-source.json" '($saved[0].feedback.events[0]) as $event | $saved[0].announcement as $announcement | ($event.source | fromjson).nodeId == $source[0].node_id and ([.[] | select(.id > $source[0].id and .user.login == "tanaabot" and (.body | contains("<!-- agent-system-github-publication:")))] | length == 1 and .[0].node_id == $announcement.receipt.nodeId and (.[0].body | contains("@" + $source[0].user.login)))'

# should confirm the announcement without a separate delivery wakeup
cd "$GITHUB_WORKSPACE/examples/openclaw-pr-journey/tanaabot"
jq -e '.announcement.receipt.nodeId != null and .announcement.publicText == null and .announcement.publication == null and .announcement.composition == null and .announcement.snapshot.body == null' "$TMPDIR/notification-delivery.json"

# should verify the explicit closing relationship and pull request recipients
cd "$GITHUB_WORKSPACE/examples/openclaw-pr-journey/tanaabot"
pr=$(jq -er .delivery.pullRequest.pullRequestNumber "$TMPDIR/notification-delivery.json")
openclaw agent-system tool gh -- pr view "$pr" --repo tanaabased/big-test-bucket --json number,state,headRefOid,baseRefName,assignees,closingIssuesReferences | tee "$TMPDIR/notification-pr.json" | jq -e --arg head "$(jq -er .delivery.binding.head "$TMPDIR/notification-delivery.json")" --arg base "$(jq -er .delivery.binding.base "$TMPDIR/notification-delivery.json")" --argjson issue "$(jq -er .number "$TMPDIR/notification-issue.json")" '.state == "OPEN" and .headRefOid == $head and .baseRefName == $base and (.assignees | length) == 1 and .assignees[0].login == "tanaabot" and any(.closingIssuesReferences[]; .number == $issue)'
openclaw agent-system tool gh -- api graphql -f query='query($id:ID!){node(id:$id){... on PullRequest{closingIssuesReferences(first:100,userLinkedOnly:true){nodes{number}}}}}' -f id="$(jq -er .delivery.pullRequest.pullRequestNodeId "$TMPDIR/notification-delivery.json")" --jq '.data.node.closingIssuesReferences.nodes' | jq -e --argjson issue "$(jq -er .number "$TMPDIR/notification-issue.json")" 'any(.[]; .number == $issue)'
openclaw agent-system tool gh -- api "repos/tanaabased/big-test-bucket/pulls/$pr/requested_reviewers" | jq -e '(.users | length) == 0 and (.teams | length) == 0'
conversation=$(jq -er .threadId "$TMPDIR/notification-delivery.json")
openclaw-fixture-gateway chat.history --params "$(jq -nc --arg key "$conversation" '{sessionKey:$key,limit:200}')" --json > "$TMPDIR/notification-published-history.json"
jq -e '.delivery.presentation == null' "$TMPDIR/notification-delivery.json"
jq -e --arg run "$(jq -er .feedback.events[0].turn.runId "$TMPDIR/notification-delivery.json")" --arg text "#issuecomment-$(jq -er .announcement.receipt.databaseId "$TMPDIR/notification-delivery.json")" 'any(.messages[]; .role == "assistant" and .__openclaw.runId == $run and .stopReason == "stop" and ((.content | if type == "string" then . else map(.text // "") | join("") end) | (gsub("(?m)^> ?"; "") | contains($text))))' "$TMPDIR/notification-published-history.json"

# should publish one issue announcement with a retained receipt and verified ready state
cd "$GITHUB_WORKSPACE/examples/openclaw-pr-journey/tanaabot"
number=$(jq -er .number "$TMPDIR/notification-issue.json")
openclaw agent-system tool gh -- api "repos/tanaabased/big-test-bucket/issues/$number/comments" > "$TMPDIR/notification-announcements.json"
jq -e --slurpfile delivery "$TMPDIR/notification-delivery.json" '[.[] | select(.user.login == "tanaabot" and (.body | contains("agent-system-github-publication:pull-request-handoff:")))] | length == 1 and .[0].node_id == $delivery[0].announcement.receipt.nodeId and (.[0].body | contains("Ready for review."))' "$TMPDIR/notification-announcements.json"

# should incorporate a collaborator commit before implementing approved pr feedback
set -o pipefail
feedback_diagnostics() {
  feedback_status=$?
  if test "$feedback_status" -ne 0; then
    node --import tsx "$GITHUB_WORKSPACE/scripts/review-journey-state.ts" dispatch | jq -es '[.[].records[] | {id,nativeInactive,feedbackCode:.feedback.code,discoveryPending:.feedback.discoveryPending,stalls:.feedback.discoveryStalls,checkpoints:(.feedback.discovery // {} | with_entries(.value |= {startedAt,reads:(.reads | keys)}))}]' >&2 || true
  fi
  exit "$feedback_status"
}
trap feedback_diagnostics EXIT
worktree=$(jq -er .worktree "$TMPDIR/notification-delivery.json")
cd "$GITHUB_WORKSPACE/examples/openclaw-pr-journey/emori"
number=$(jq -er .delivery.pullRequest.pullRequestNumber "$TMPDIR/notification-delivery.json")
branch=$(jq -er .delivery.binding.branch "$TMPDIR/notification-delivery.json")
openclaw agent-system tool gh -- api --method PUT "repos/tanaabased/big-test-bucket/contents/collaborator-$number.txt" -f message="preserve disposable collaborator evidence" -f branch="$branch" -f content=Q29sbGFib3JhdG9yIHdvcmsuCg== > "$TMPDIR/notification-collaborator.json"
target="https://github.com/tanaabased/big-test-bucket/pull/$number"
params=$(jq -nc --arg target "$target" '{sessionKey:"agent:notifications-emori:manual-review",agentId:"notifications-emori",message:("Launch the disposable PR review: " + $target),deliver:false,idempotencyKey:"notification-review-launch"}')
node --input-type=module -e 'import { callGatewayFromCli } from "openclaw/plugin-sdk/gateway-runtime"; console.log(JSON.stringify(await callGatewayFromCli("chat.send", {json:true}, JSON.parse(process.argv[1]), {scopes:["operator.admin"],progress:false,sharedStateMode:"read-only"})));' "$params" | jq -es --arg expected "notification-review-launch" -f "$GITHUB_WORKSPACE/scripts/assert-chat-send.jq"
node --import tsx "$GITHUB_WORKSPACE/scripts/wait-for-agent-run.ts" notification-review-launch 600000
node --import tsx "$GITHUB_WORKSPACE/examples/openclaw-pr-journey/wait-review.mts" "$number" CHANGES_REQUESTED > "$TMPDIR/notification-feedback-source.json"
cd "$GITHUB_WORKSPACE/examples/openclaw-pr-journey/tanaabot"
run_id=$(node --import tsx "$GITHUB_WORKSPACE/scripts/refresh-notifications.ts" --repository tanaabased/big-test-bucket --kind issue --number "$(jq -er .number "$TMPDIR/notification-issue.json")")
node --import tsx "$GITHUB_WORKSPACE/scripts/wait-for-agent-run.ts" "$run_id" 600000
node --import tsx "$GITHUB_WORKSPACE/scripts/review-journey-state.ts" dispatch | jq -es '[.[].records[] | {id,nativeInactive,blocker,feedbackCode:.feedback.code,discoveryPending:.feedback.discoveryPending,events:[.feedback.events[]? | {sourceId,phase,code,policyHeld,turnStatus:.turn.status}]}]'
feedback_run=$(node --import tsx "$GITHUB_WORKSPACE/scripts/review-journey-state.ts" dispatch | jq -ers --slurpfile owner "$TMPDIR/notification-delivery.json" --arg source "$(jq -er .node_id "$TMPDIR/notification-feedback-source.json")" '[.[].records[] | select(.id == $owner[0].id) | .feedback.events[]? | select(.sourceId == $source and .turn != null)] | if length == 1 then .[0].turn.runId else error("one feedback turn required; inspect retained dispatch feedback state") end')
node --import tsx "$GITHUB_WORKSPACE/scripts/wait-for-agent-run.ts" "$feedback_run" 600000
conversation=$(jq -er .threadId "$TMPDIR/notification-delivery.json")
openclaw-fixture-gateway chat.history --params "$(jq -nc --arg key "$conversation" --arg run "$feedback_run" '{sessionKey:$key,inputRunIds:[$run],limit:200,maxChars:100000}')" --json | jq --arg run "$feedback_run" '. + {requestedRunId:$run}' > "$TMPDIR/notification-feedback-history.json"
node --import tsx "$GITHUB_WORKSPACE/scripts/review-journey-state.ts" dispatch | jq -es --slurpfile owner "$TMPDIR/notification-dispatch-before.json" '[.[].records[] | select(.id == $owner[0].id)] | if length == 1 then .[0] else error("one issue owner required") end' > "$TMPDIR/notification-feedback.json"
jq -e --slurp '
  (.[0].feedback.events[0]) as $before |
  (.[1].feedback.events[0]) as $after |
  if ($after | del(.intakeReportedAt)) == (($before | del(.intakeReportedAt)) + {phase:"delivered",turn:($before.turn + {status:"consumed",consumedByEventId:$after.turn.consumedByEventId})})
    and $after.turn.consumedByEventId != null
    and ($before.turn.consumedByEventId == null or $before.turn.consumedByEventId == $after.turn.consumedByEventId)
    and $after.turn.failed != true and $after.turn.cancelled != true
  then true else error({code:"initial-feedback-receipts-changed",before:$before,after:$after} | tojson) end
' "$TMPDIR/notification-delivery.json" "$TMPDIR/notification-feedback.json"
jq -e --slurp '{
  sameIssue:(.[0].id == .[1].id),
  sameChat:(.[0].threadId == .[1].threadId),
  sameWorktree:(.[0].worktree == .[1].worktree),
  samePullRequest:(.[0].delivery.pullRequest == .[1].delivery.pullRequest),
  sameAnnouncement:(.[0].announcement == .[1].announcement),
  changedHead:(.[0].delivery.pushedHead != .[1].delivery.pushedHead),
  exactEventCount:((.[1].feedback.events | length) == 2),
  publishedFeedback:all(.[1].feedback.events[1:][]; .itemType == "pull-request")
} | to_entries | map(select(.value == false)) | if length == 0 then true else error({code:"feedback-continuity-mismatch",failed:map(.key)} | tojson) end' "$TMPDIR/notification-delivery.json" "$TMPDIR/notification-feedback.json"
openclaw agent-system tool gh -- pr view "$number" --repo tanaabased/big-test-bucket --json headRefOid | jq -e --arg head "$(jq -er .delivery.pushedHead "$TMPDIR/notification-feedback.json")" '.headRefOid == $head'
git -C "$worktree" show HEAD | grep -F 'Keep feedback changes on the original PR.'
git -C "$worktree" merge-base --is-ancestor "$(jq -er .commit.sha "$TMPDIR/notification-collaborator.json")" HEAD
git -C "$worktree" show "HEAD:collaborator-$number.txt" | grep -F 'Collaborator work.'
openclaw agent-system tool gh -- pr list --repo tanaabased/big-test-bucket --head "$(jq -er .delivery.binding.branch "$TMPDIR/notification-feedback.json")" --state all --json number | jq -e --argjson pr "$number" 'length == 1 and .[0].number == $pr'

# should verify the exact response and suppress another reply on a repeat scan
cd "$GITHUB_WORKSPACE/examples/openclaw-pr-journey/tanaabot"
number=$(jq -er .feedback.events[1].number "$TMPDIR/notification-feedback.json")
openclaw agent-system tool gh -- api "repos/tanaabased/big-test-bucket/pulls/$number/comments" > "$TMPDIR/notification-feedback-replies.json"
node --import tsx "$GITHUB_WORKSPACE/scripts/review-journey-state.ts" replies | jq -s '[.[] | .]' > "$TMPDIR/notification-reply-drafts.json"
node --input-type=module -e 'import assert from "node:assert/strict"; import {readFileSync} from "node:fs"; const read=n=>JSON.parse(readFileSync(process.env.TMPDIR+"/notification-"+n+".json","utf8")); const record=read("feedback"); const replies=read("feedback-replies"); const history=read("feedback-history"); assert.equal(record.feedback.events.length,2); const event=record.feedback.events[1]; assert.equal(event.itemType,"pull-request"); assert.equal(JSON.parse(event.source).nodeId,read("feedback-source").node_id); assert.equal(history.requestedRunId,event.turn.runId); const draft=read("reply-drafts").find(d=>d.feedback?.eventId===event.id); assert.ok(draft); const found=replies.filter(c=>c.node_id===draft.receipt.nodeId); assert.equal(found.length,1); assert.equal(found[0].user.login,"tanaabot"); assert.ok(found[0].body.includes(draft.publicText)); const reviewId=read("feedback-source").id; const target=JSON.parse(draft.target).url; assert.ok(target); const root=replies.find(c=>c.pull_request_review_id===reviewId && !c.in_reply_to_id && c.html_url===target); assert.ok(root && Number.isInteger(root.id),"expected the selected root finding"); assert.equal(found[0].in_reply_to_id,root.id); const answer=history.messages.filter(m=>m.role==="assistant" && m.__openclaw?.runId===event.turn.runId && m.stopReason==="stop"); assert.equal(answer.length,1); const text=typeof answer[0].content==="string"?answer[0].content:answer[0].content.map(c=>c.text??"").join(""); assert.ok(text.includes(draft.privateText)); assert.ok(text.includes(draft.publicText.replace(/^@([a-z\d-]+), /iu, "[@$1](https://github.com/$1), "))); assert.ok(text.includes("[Reply ↗]("+found[0].html_url+") from [@tanaabot](https://github.com/tanaabot)")); assert.ok(!text.includes("Reply published")); assert.equal(replies.filter(c=>c.user.login==="tanaabot" && c.body.includes("<!-- agent-system-github-publication:")).length,1);'
run_id=$(node --import tsx "$GITHUB_WORKSPACE/scripts/refresh-notifications.ts" --repository tanaabased/big-test-bucket --kind issue --number "$(jq -er .number "$TMPDIR/notification-issue.json")")
node --import tsx "$GITHUB_WORKSPACE/scripts/wait-for-agent-run.ts" "$run_id" 600000
node --import tsx "$GITHUB_WORKSPACE/scripts/review-journey-state.ts" dispatch | jq -es --slurpfile owner "$TMPDIR/notification-dispatch-before.json" '[.[].records[] | select(.id == $owner[0].id)] | length == 1 and (.[0].feedback.events | length) == 2 and all(.[0].feedback.events[]; .turn.status == "consumed" and .phase == "delivered")'
openclaw agent-system tool gh -- api "repos/tanaabased/big-test-bucket/pulls/$number/comments" | jq -e --slurpfile before "$TMPDIR/notification-feedback-replies.json" '[.[] | select(.user.login == "tanaabot" and (.body | contains("<!-- agent-system-github-publication:"))) | .node_id] == [$before[0][] | select(.user.login == "tanaabot" and (.body | contains("<!-- agent-system-github-publication:"))) | .node_id]'

# should acknowledge verified feedback in intake without repeating it on a quiet scan
cd "$GITHUB_WORKSPACE/examples/openclaw-pr-journey/tanaabot"
conversation=$(jq -er .sourceThreadId "$TMPDIR/notification-feedback.json")
openclaw-fixture-gateway chat.history --params "$(jq -nc --arg key "$conversation" '{sessionKey:$key,limit:200,maxChars:100000}')" --json > "$TMPDIR/notification-intake-history.json"
node --input-type=module -e 'import assert from "node:assert/strict"; import {readFileSync} from "node:fs"; const record=JSON.parse(readFileSync(process.env.TMPDIR+"/notification-feedback.json","utf8")); const history=JSON.parse(readFileSync(process.env.TMPDIR+"/notification-intake-history.json","utf8")); const text=history.messages.filter(m=>m.role==="assistant" && m.stopReason==="stop").map(m=>typeof m.content==="string"?m.content:m.content.map(c=>c.text??"").join("")); const {buildControlUiSessionPath}=await import("openclaw/plugin-sdk/session-discussion"); const destination=buildControlUiSessionPath({namespace:"chat",sessionKey:record.threadId,exactKey:true}); assert.ok(destination); const notices=text.flatMap(t=>t.split("\n").filter(l=>l.includes("Feedback delivered to chat:") && l.includes("]("+destination+")"))); assert.equal(notices.reduce((sum,l)=>sum+Number(/· ([0-9]+) items?/.exec(l)?.[1]),0),2,JSON.stringify({sourceThreadId:record.sourceThreadId,threadId:record.threadId,events:record.feedback.events.map(e=>({phase:e.phase,intakeReportedAt:e.intakeReportedAt})),sessionId:history.sessionId,hasMore:history.hasMore,notices,assistant:text.slice(-8).map(t=>t.slice(0,500))}));'
run_id=$(node --import tsx "$GITHUB_WORKSPACE/scripts/refresh-notifications.ts" --repository tanaabased/big-test-bucket --kind issue --number "$(jq -er .number "$TMPDIR/notification-issue.json")")
node --import tsx "$GITHUB_WORKSPACE/scripts/wait-for-agent-run.ts" "$run_id" 600000
node --import tsx "$GITHUB_WORKSPACE/scripts/review-journey-state.ts" dispatch | jq -es 'all(.[]; ((.intakeReport.response // "") | contains("Feedback delivered to chat:")) | not)'

# should review the repaired revision in the original independent reviewer chat
cd "$GITHUB_WORKSPACE/examples/openclaw-pr-journey/emori"
number=$(jq -er .delivery.pullRequest.pullRequestNumber "$TMPDIR/notification-delivery.json")
node --import tsx "$GITHUB_WORKSPACE/examples/openclaw-pr-journey/wait-review.mts" "$number" APPROVED > "$TMPDIR/notification-approval.json"
jq -e --slurpfile first "$TMPDIR/notification-feedback-source.json" --slurpfile repair "$TMPDIR/notification-feedback.json" '.id != $first[0].id and .commit_id != $first[0].commit_id and .commit_id == $repair[0].delivery.pushedHead' "$TMPDIR/notification-approval.json"
node --import tsx "$GITHUB_WORKSPACE/scripts/review-journey-state.ts" dispatch | jq -es --argjson pr "$number" --slurpfile first "$TMPDIR/notification-feedback-source.json" --slurpfile approval "$TMPDIR/notification-approval.json" --slurpfile author "$TMPDIR/notification-feedback.json" '[.[].records[] | select(.reviewAdmission.issue.number == $pr)] | length == 1 and .[0].sessionCreation.verified and .[0].threadId != $author[0].threadId and .[0].worktree == null and .[0].intakeReportedAt == null and all(.[0].nativeTurns[]?; .role != "assessment") and .[0].reviewPublication.receipt.nodeId == $approval[0].node_id'

# should display one reply from the reviewer in the original inline thread
cd "$GITHUB_WORKSPACE/examples/openclaw-pr-journey/emori"
number=$(jq -er .delivery.pullRequest.pullRequestNumber "$TMPDIR/notification-delivery.json")
job=github-review-request
run_id=$(openclaw agent-system automations run "$job" --json | jq -er .runId)
node "$GITHUB_WORKSPACE/scripts/wait-for-automation-run.mjs" "$job" "$run_id"
source_id=$(jq -er '[.[] | select(.user.login == "tanaabot" and .in_reply_to_id != null and (.body | contains("agent-system-github-publication:")))] | if length == 1 then .[0].node_id else error("expected one author reply") end' "$TMPDIR/notification-feedback-replies.json")
node --import tsx "$GITHUB_WORKSPACE/scripts/review-journey-state.ts" dispatch | jq -es --argjson pr "$number" --arg source "$source_id" '[.[].records[] | select(.reviewAdmission.issue.number == $pr) | {threadId,events:[.feedback.events[]? | select(.sourceId == $source)]}] | if length == 1 and (.[0].events | length) == 1 then .[0] else error("expected one reviewer chat and one incoming reply") end' > "$TMPDIR/notification-reviewer-reply.json"
turn=$(jq -er .events[0].turn.runId "$TMPDIR/notification-reviewer-reply.json")
node --import tsx "$GITHUB_WORKSPACE/scripts/wait-for-agent-run.ts" "$turn" 600000
openclaw agent-system tool gh -- api "repos/tanaabased/big-test-bucket/pulls/$number/comments" > "$TMPDIR/notification-review-thread.json"
openclaw-fixture-gateway chat.history --params "$(jq -nc --arg key "$(jq -er .threadId "$TMPDIR/notification-reviewer-reply.json")" --arg turn "$turn" '{sessionKey:$key,inputRunIds:[$turn],limit:200,maxChars:100000}')" --json | jq -e --arg turn "$turn" --arg source "$source_id" --slurpfile thread "$TMPDIR/notification-review-thread.json" '
  ($thread[0][] | select(.node_id == $source)) as $incoming |
  [$thread[0][] | select(.user.login == "emoriwan" and .in_reply_to_id == $incoming.in_reply_to_id)] as $answers |
  def message: .content | if type == "string" then . else map(.text // "") | join("") end;
  ($answers[0].body // "" | split("\n\n<!-- agent-system-github-publication:")[0] // "" | sub("^@[A-Za-z0-9-]+,?[[:space:]]+"; "")) as $body |
  ($answers | length) == 1 and ($body | length) > 0 and
  any(.messages[]; .role == "user" and (message | contains($incoming.html_url))) and
  any(.messages[]; .role == "assistant" and .stopReason == "stop" and .__openclaw.runId == $turn and
    (message | contains($answers[0].html_url) and contains($body)))'

```

```bash
# should keep the reviewer feedback receipt on a repeated forced review pass
cd "$GITHUB_WORKSPACE/examples/openclaw-pr-journey/emori"
number=$(jq -er .delivery.pullRequest.pullRequestNumber "$TMPDIR/notification-delivery.json")
job=github-review-request
run_id=$(openclaw agent-system automations run "$job" --json | jq -er .runId)
node "$GITHUB_WORKSPACE/scripts/wait-for-automation-run.mjs" "$job" "$run_id"
node --import tsx "$GITHUB_WORKSPACE/scripts/review-journey-state.ts" dispatch | jq -es --argjson number "$number" --slurpfile before "$TMPDIR/notification-reviewer-reply.json" '
  $before[0][0] as $original |
  [.[].records[] | select(.reviewAdmission.issue.number == $number)] as $records |
  ($records | length) == 1 and $records[0].threadId == $original.threadId and
  ($records[0].feedback.events | map({id, phase, runId: .turn.runId})) ==
  ($original.events | map({id, phase, runId: .turn.runId}))'
```

## Cleanup

GitHub issues, PRs, branches, and SSH registrations persist beyond the runner. Quiesce the Gateway once before disposing of those resources; the runner owns local files and the mock process.

```bash
# should stop the isolated gateway
openclaw-gateway stop --timeout 340

# should report strict model failures after the final native turn
curl --fail-with-body --silent --show-error http://127.0.0.1:4010/proof/diagnostics
```
