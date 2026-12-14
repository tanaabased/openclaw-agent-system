# OpenClaw Notification Scheduling Example

Pause and resume the notification job through native controls and manifest settings.
Verify that its ID, routing, channel readiness, and dispatch enrollment are preserved.

## What Belongs Here

- Native scheduler enable/disable controls for the installed notification job.
- Independent saved schedules for the assignment and review jobs.
- A real due-time condition completing quietly without starting the prompt payload.
- Manifest pause/resume through Install without another dispatch enrollment.
- Unchanged job identities and routing, with the channel remaining enabled while scheduling is paused.

## What Does Not Belong Here

- Pickup enrollment and assignment handoff: [Issue pickup](../openclaw-issue-pickup/README.md).
- Issue admission, concurrent assessment, and duplicate prevention: [intake](../openclaw-issue-intake/README.md).
- Assignment failures and authority: [assignment policy](../openclaw-issue-assignment-policy/README.md). Generic prompt/command scheduling: [automations](../openclaw-automation-command/README.md).

## Notes

- Direct installed commands need one GitHub identity and native dispatch enrollment, without creating issues, PRs, worktrees, SSH registrations, or model turns.
- Repository routing denies all assignments so concurrent CI fixtures cannot become work for this scheduling-only agent.
- Setup, first Install, and scheduling assertions share one fail-fast block. Failed installation retains its output and automation inspection, then stops before dependent checks. CI enables bounded, redacted native rejection evidence for that first attempt.
- All scheduler and Gateway state belongs to the ephemeral runner.
- The final check waits for the native schedule, not a forced payload run. Controlled delayed-read and checkpoint/resumption coverage lives in the source component tests; this example verifies the installed condition and native quiet outcome.

## Testing

```bash
# should install and verify pause and resume of the same notification job
set -euo pipefail
openclaw-setup --workspace "$TMPDIR/main" --agent-system "$AGENT_SYSTEM_PACKAGE" --needs-secret-service
openclaw-aimock prepare --scenario openclaw-issue-pickup
receiver_node=$(GH_TOKEN="$GH_TOKEN_TANAABOT" gh api user --jq 'select(.login == "tanaabot") | .node_id')
sed -e "s|__RECEIVER_NODE_ID__|$receiver_node|g" "$GITHUB_WORKSPACE/examples/openclaw-notifications-scheduling/tanaabot/agent.yaml" > "$TMPDIR/notification-agent.yaml"
mv "$TMPDIR/notification-agent.yaml" "$GITHUB_WORKSPACE/examples/openclaw-notifications-scheduling/tanaabot/agent.yaml"
OPENCLAW_LOG_LEVEL=info openclaw-gateway start
cd "$GITHUB_WORKSPACE/examples/openclaw-notifications-scheduling/tanaabot"
install_status=0
OPENCLAW_DEBUG=1 openclaw agent-system install --yes --json > "$TMPDIR/scheduling-install.json" 2> "$TMPDIR/scheduling-install.stderr" || install_status=$?
cat "$TMPDIR/scheduling-install.json" "$TMPDIR/scheduling-install.stderr"
if test "$install_status" -ne 0; then
  list_status=0
  openclaw agent-system automations list --json > "$TMPDIR/scheduling-install-jobs.json" || list_status=$?
  printf 'automation inspection after failed install exited %s\n' "$list_status" >&2
  cat "$TMPDIR/scheduling-install-jobs.json" >&2
  exit "$install_status"
fi
jq -e 'any(.outcomes[]; .code == "session-dispatch-enrolled") and any(.outcomes[]; .code == "intake-activated")' "$TMPDIR/scheduling-install.json"
openclaw agent-system notifications wait --for baseline-ready --timeout 30 --json | jq -e '.status == "completed"'
cd "$GITHUB_WORKSPACE/examples/openclaw-notifications-scheduling/tanaabot"
openclaw agent-system automations list --json > "$TMPDIR/intake-before-pause.json"
native=$(jq -er '.jobs[] | select(.id == "github-issue-assignment") | .nativeId' "$TMPDIR/intake-before-pause.json")
review_native=$(jq -er '.jobs[] | select(.id == "github-review-request") | .nativeId' "$TMPDIR/intake-before-pause.json")
openclaw cron get "$native" --json | jq -e '.schedule.everyMs == 86400000'
openclaw cron get "$review_native" --json | jq -e '.schedule.kind == "cron" and .schedule.tz == "UTC" and (.schedule.expr | startswith("0 9,12 "))'
openclaw cron edit "$native" --disable --json | jq -e '.enabled == false'
openclaw cron edit "$native" --enable --json | jq -e '.enabled == true'
cp agent.yaml "$TMPDIR/intake-active-agent.yaml"
sed 's/  issue-assignment:/  issue-assignment:\n    paused: true/' "$TMPDIR/intake-active-agent.yaml" > agent.yaml
openclaw agent-system install --yes --json | jq -e 'all(.outcomes[]; .code != "session-dispatch-enrolled")'
openclaw agent-system automations list --json | jq -e --arg id "$native" 'any(.jobs[]; .id == "github-issue-assignment" and .nativeId == $id and .nativeEnabled == false)'
openclaw config get channels.agent-system-github --json | jq -e '.accounts["scheduling-tanaabot"].enabled == true'
cp "$TMPDIR/intake-active-agent.yaml" agent.yaml
openclaw agent-system install --yes --json | jq -e 'all(.outcomes[]; .code != "session-dispatch-enrolled")'
openclaw agent-system automations list --json | jq -e --arg id "$native" 'any(.jobs[]; .id == "github-issue-assignment" and .nativeId == $id and .nativeEnabled == true)'
jq -S '[.jobs[] | {id, nativeId, routing}]' "$TMPDIR/intake-before-pause.json" > "$TMPDIR/intake-identities-before.json"
openclaw agent-system automations list --json | jq -S '[.jobs[] | {id, nativeId, routing}]' | diff - "$TMPDIR/intake-identities-before.json"
```

```bash
# should complete a scheduled condition quietly without forcing its payload
cd "$GITHUB_WORKSPACE/examples/openclaw-notifications-scheduling/tanaabot"
sed 's/  issue-assignment:/  issue-assignment:\n    schedule: every 1 minute/' "$TMPDIR/intake-active-agent.yaml" > agent.yaml
openclaw agent-system install --yes --json | jq -e 'all(.outcomes[]; .code != "session-dispatch-enrolled")'
openclaw agent-system automations list --json > "$TMPDIR/scheduled-condition-job.json"
native=$(jq -er '.jobs[] | select(.id == "github-issue-assignment") | .nativeId' "$TMPDIR/scheduled-condition-job.json")
due=$(openclaw cron get "$native" --json | jq -er 'select(.schedule.everyMs == 60000) | .state.nextRunAtMs')
node "$GITHUB_WORKSPACE/examples/openclaw-notifications-scheduling/wait-condition.mjs" "$native" "$due"
cp "$TMPDIR/intake-active-agent.yaml" agent.yaml
openclaw agent-system install --yes --json | jq -e 'all(.outcomes[]; .code != "session-dispatch-enrolled")'
```

## Cleanup

```bash
# should quiesce the isolated gateway
openclaw-gateway stop --timeout 340
```
