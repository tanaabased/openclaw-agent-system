# Codex Automations Example

Plan automation updates through the packaged Codex runtime and create a conversation
for each job with its selected execution settings. Verify that later processes reuse
those same conversations.

## What Belongs Here

- Digest-bound plans for native automation actions without private scheduler-file writes, including isolation from another installation’s damaged ownership payload.
- Packaged removal, verified-deletion retirement, and replacement of missing current jobs, with explicit saved-state fixtures rather than desktop scheduler execution.
- Real app-server conversation creation, selected model/permission readback, and attributed setup history without model generation.
- Fresh-process resumption and shared profile changes preserving conversation identity, permissions, and durable model/effort settings.
- Recovery after native chat archive: inspect replacement need without writing, replace only affected chat, and plan its paused schedule.

## What Does Not Belong Here

- Plugin installation and workspace lifecycle: [Codex install](../codex-install/README.md). Notification activation and workflow authority: [Codex notifications](../codex-notifications/README.md).
- Pending-write cancellation/lost-response recovery and exhaustive unsupported occurrence/history diagnostics.
- Actual desktop scheduler mutation, scheduled execution, or native desktop-tool behavior; the headless checks do not establish those outcomes.

## Notes

- Pickup rename (native desktop acceptance): run normal Install with `github.issue-pickup` enabled. Verify declaration `github-issue-pickup`, native name `📥 ISSUE PICKUP` and default chat `ISSUE PICKUP`, unchanged scan schedule, and repeat Install without duplicates. Find the old schedule by prompt marker `codex:<scope>:github-project-pickup` and manually delete only that schedule. With an explicit shared chat ID, pause/delete the old schedule before Install. Source components exercise replacement enrollment and the same-chat refusal; this headless scenario does not prove desktop cutover.

- Native desktop acceptance: with a verified automation chat held by the desktop, change its model and schedule. Sync must save the schedule while reporting the pending model and preserving the chat. For an idle chat, Install must prepare one native configuration-only turn carrying the requested model and effort. Verify that the turn invokes no tools, fresh saved-settings inspection converges, and repeated Install sends no additional turn. Active chats wait without interruption; denied or uncertain writes are not retried. Component tests cover denied, uncertain, conflicting and unreadable settings without permitting schedule writes.

- The finite named-zone declaration maps to a native timezone-qualified recurrence with `COUNT=3`. The saved-state roundtrip proves anchor retention through the packaged adapter, not native execution or exhaustion. Codex direct creation does not accept `DTSTART`, so a new timezone-qualified or finite schedule prepares a native review card and waits for verified saved settings. Timezone edits to existing schedules use direct updates. Native timing limitations are documented in [Codex automations](../../MANIFEST.md#codex-execution-and-ownership).
- Native invocation acceptance: call `list_projects`, `list_threads`, and any required `read_thread` in the operator chat, then use `{}` for plan, threads-sync, prepare and acknowledge. Verify that copied inventories, digests and receipts are rejected and that an uncertain native save is reconciled from the original preparation plus saved state. A newer failed lookup must not reuse an older successful inventory.
- Sidebar inventories and responses below are explicit headless operator fixtures without a native caller; native sidebar behavior requires desktop verification. Lookup inventories are explicit fixtures. `list` and `sync` inspect or plan native app actions; they do not write scheduler files. `threads-sync` creates/resumes real conversations through `codex app-server` under installation authorization and a fresh digest.
- Native readback checks `auto_review`, `on-request`, and `workspace-write`. No model generation or provider credentials are used; run only in GitHub Actions.
- Pending relocation: prepare/cancel retains a pending journal until verification and permits cancellation only while the failed target is unchanged. Pending creates also require no new native IDs; an unmarked job may be a partial create.
- Lost-response recovery may acknowledge the exact saved pending definition without another create; further writes need a fresh plan. Older journals retain whole-scheduler cancellation checks in source coverage.
- Pending relocation: explicit `automation-run-now-unsupported` and `automation-history-unavailable` checks remain below.
- Reviewed native request/response and saved-state captures in the repository's [fixtures directory](../../fixtures/) retain separate provenance; constructed failures are identified in source tests. They do not replace installed desktop verification.
- Cutover uses a separate disposable home and workspace. The scenario's fixture saver simulates desktop saves from prepared requests; only the packaged runtime plans, journals, and acknowledges them. Failure permutations stay in component coverage.

## Setup

```bash
# should install and enable the exact prepared codex plugin in isolated state
root="$TMPDIR/agent-system-codex-automations"
mkdir -p "$root/package"
tar -xzf "$AGENT_SYSTEM_PACKAGE" -C "$root/package"
codex-tools install "$root/package/package" --json | jq -e '.ok == true and .inspection.installed == true and .inspection.enabled == true'
codex-tools cache check --repo-root "$root/package/package" --json | tee "$root/cache.json" | jq -e '.ok == true and .status == "current"'
```

## Testing

```bash
# should plan automation sync through the packed runtime without native scheduler writes
root="$TMPDIR/agent-system-codex-automations"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/dist/codex/codex-runtime.js"
workspace=$(cd "$GITHUB_WORKSPACE/examples/codex-automations/automation" && pwd -P)
node "$runtime" binding bind --plugin-data "$root/automation-data" --workspace "$workspace" --confirm
node "$runtime" setup install --plugin-data "$root/automation-data" \
  | jq -e '.status == "requires-native-app-sync"'
node "$GITHUB_WORKSPACE/examples/codex-automations/unrelated-ledger-fixture.mjs" "$root/automation-data" "$workspace" "$root/other-codex-home"
jq -n --arg workspace "$workspace" '{projects:{schemaVersion:2,projects:[{projectId:"fixture-project",projectKind:"local",hostId:"local",path:$workspace}]}}' > "$root/automation-input.json"
node "$runtime" automations plan --plugin-data "$root/automation-data" < "$root/automation-input.json" \
  | tee "$root/automation-plan.json" \
  | jq -e '.status == "requires-native-app-sync" and .actions[0].mode == "create" and (.actions[0].expected.rrule | startswith("DTSTART;TZID=America/New_York:")) and (.actions[0].expected.rrule | endswith(";COUNT=3")) and .actions[0].expected.projectId == "fixture-project" and .actions[0].expected.status == "PAUSED"'
test ! -d "$CODEX_HOME/automations"

# should expose list sync and explicit occurrence gaps through the installed runtime
root="$TMPDIR/agent-system-codex-automations"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/dist/codex/codex-runtime.js"
node "$runtime" automations --help | grep -F 'run-now'
node "$runtime" automations list --plugin-data "$root/automation-data" < "$root/automation-input.json" | jq -e '.jobs[0].id == "review" and .jobs[0].nativeId == null'
node "$runtime" automations sync --plugin-data "$root/automation-data" < "$root/automation-input.json" | jq -e '.status == "requires-native-app-sync"'
if printf '%s\n' '{"id":"review"}' | node "$runtime" automations run --plugin-data "$root/automation-data" > "$root/run-gap.json"; then exit 1; fi
jq -e '.code == "automation-run-now-unsupported" and .manualTask.schedulerOccurrence == false and .manualTask.history == "separate-task"' "$root/run-gap.json"
if printf '%s\n' '{"id":"review"}' | node "$runtime" automations runs --plugin-data "$root/automation-data" > "$root/history-gap.json"; then exit 1; fi
jq -e '.code == "automation-history-unavailable" and .telemetry.execution == "unavailable"' "$root/history-gap.json"
test ! -d "$CODEX_HOME/automations"

# should prepare timezone creation for review without writing a native schedule
root="$TMPDIR/agent-system-codex-automations"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/dist/codex/codex-runtime.js"
digest=$(jq -r .digest "$root/automation-plan.json")
jq --arg digest "$digest" '. + {digest:$digest}' "$root/automation-input.json" > "$root/prepare-input.json"
node "$runtime" automations prepare --plugin-data "$root/automation-data" < "$root/prepare-input.json" \
  | tee "$root/finite-prepared.json" | jq -e '.status == "prepared" and .request.mode == "suggested_create" and (.request.rrule | startswith("DTSTART;TZID=America/New_York:")) and .request.status == "PAUSED"'
if node "$runtime" automations acknowledge --plugin-data "$root/automation-data" < "$root/prepare-input.json" 2> "$root/review-pending.json"; then exit 1; fi
jq -e '.code == "automation-review-pending"' "$root/review-pending.json"
test ! -d "$CODEX_HOME/automations"

# should create durable conversations with selected models and verified auto review
root="$TMPDIR/agent-system-codex-automations"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/dist/codex/codex-runtime.js"
node "$runtime" binding bind --plugin-data "$root/threads-data" --workspace "$GITHUB_WORKSPACE/examples/codex-automations/threads" --confirm
node "$runtime" setup install --plugin-data "$root/threads-data" | jq -e '.status == "requires-native-app-sync"'
node "$GITHUB_WORKSPACE/scripts/codex-sidebar-fixture.mjs" "$runtime" "$root/threads-data" "$root/sidebar-input.json" | tee "$root/threads-created.json" | jq -e '.status == "verified" and ([.threads[].id] | unique | length) == 2'
node "$runtime" automations plan --plugin-data "$root/threads-data" < "$root/sidebar-input.json" | tee "$root/threads-plan.json" | jq -e '.status == "requires-native-app-sync" and ([.actions[].expected.targetThreadId] | unique | length) == 2 and all(.actions[]; .expected.kind == "heartbeat")'

# should restore a deleted sidebar group while retaining conversation identities and model settings
root="$TMPDIR/agent-system-codex-automations"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/dist/codex/codex-runtime.js"
jq '.nativeInventory.sections |= map(select(.name != "AGENT SYSTEM"))' "$root/sidebar-input.json" > "$root/sidebar-deleted.json"
mv "$root/sidebar-deleted.json" "$root/sidebar-input.json"
node "$GITHUB_WORKSPACE/scripts/codex-sidebar-fixture.mjs" "$runtime" "$root/threads-data" "$root/sidebar-input.json" > "$root/threads-reused.json"
jq -S '.threads | map_values(.id)' "$root/threads-created.json" > "$root/threads-ids.json"
jq -S '.threads | map_values(.id)' "$root/threads-reused.json" | diff - "$root/threads-ids.json"
jq -e 'any(.nativeInventory.sections[]; .name == "agent system" and .itemKeys == []) and any(.nativeInventory.sections[]; .name == "AGENT SYSTEM" and (.itemKeys | length) == 2)' "$root/sidebar-input.json"
test ! -d "$CODEX_HOME/automations"

# should update shared profile effort without replacing either conversation
root="$TMPDIR/agent-system-codex-automations"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/dist/codex/codex-runtime.js"
node --input-type=module -e 'import fs from "node:fs"; import {parse,stringify} from "yaml"; const path=process.env.GITHUB_WORKSPACE+"/examples/codex-automations/threads/agent.yaml"; const manifest=parse(fs.readFileSync(path,"utf8")); manifest.models.default.effort="high"; fs.writeFileSync(path,stringify(manifest));'
node "$runtime" automations inspect --plugin-data "$root/threads-data" < "$root/sidebar-input.json" | jq -e 'any(.findings[]; .id == "check-builds" and .code == "automation-thread-model-drift" and .settings.requested.effort == "high" and .settings.observed.effort == "medium" and .settings.requested.model == .settings.observed.model)'
node "$GITHUB_WORKSPACE/scripts/codex-sidebar-fixture.mjs" "$runtime" "$root/threads-data" "$root/sidebar-input.json" > "$root/threads-updated.json"
jq -S '.threads | map_values(.id)' "$root/threads-updated.json" | diff - "$root/threads-ids.json"
jq -e 'all(.threads[]; .settings.requested.model == "gpt-6-luna" and .settings.observed.model == "gpt-6-luna" and .settings.requested.effort == "high" and .settings.observed.effort == "high")' "$root/threads-updated.json"
node "$GITHUB_WORKSPACE/scripts/codex-sidebar-fixture.mjs" "$runtime" "$root/threads-data" "$root/sidebar-input.json" > "$root/threads-cold.json"
jq -S '.threads' "$root/threads-updated.json" > "$root/threads-settings.json"
jq -S '.threads' "$root/threads-cold.json" | diff - "$root/threads-settings.json"
test ! -d "$CODEX_HOME/automations"

# should replace only confirmed archived managed chat and keep its schedule paused
root="$TMPDIR/agent-system-codex-automations"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/dist/codex/codex-runtime.js"
workspace=$(cd "$GITHUB_WORKSPACE/examples/codex-automations/threads" && pwd -P)
archived=$(jq -er '.threads["check-builds"].id' "$root/threads-cold.json")
bun "$GITHUB_WORKSPACE/examples/codex-automations/archive-thread.mjs" "$workspace" "$archived" archive
node "$runtime" automations inspect --plugin-data "$root/threads-data" < "$root/sidebar-input.json" | jq -e '.status == "requires-native-app-sync" and any(.findings[]; .id == "check-builds" and .code == "automation-thread-replacement-required")'
node "$GITHUB_WORKSPACE/scripts/codex-sidebar-fixture.mjs" "$runtime" "$root/threads-data" "$root/sidebar-input.json" > "$root/threads-replacement.json"
replacement=$(jq -er --arg archived "$archived" '.threads["check-builds"].id | select(. != $archived)' "$root/threads-replacement.json")
node "$runtime" automations plan --plugin-data "$root/threads-data" < "$root/sidebar-input.json" | jq -e --arg replacement "$replacement" '[.actions[] | select(.manifestId == "check-builds") | .expected | {status, targetThreadId}] == [{status: "PAUSED", targetThreadId: $replacement}]'
node "$GITHUB_WORKSPACE/scripts/codex-sidebar-fixture.mjs" "$runtime" "$root/threads-data" "$root/sidebar-input.json" > "$root/threads-after-recovery.json"
jq -e --arg replacement "$replacement" --arg peer "$(jq -er '.threads["review-prs"].id' "$root/threads-cold.json")" '.threads["check-builds"].id == $replacement and .threads["review-prs"].id == $peer' "$root/threads-after-recovery.json"
bun "$GITHUB_WORKSPACE/examples/codex-automations/archive-thread.mjs" "$workspace" "$archived" verify

# should retain the saved finite rule across fresh process synchronization
root="$TMPDIR/agent-system-codex-automations"
runtime="$(jq -r .cachePath "$root/cache.json")/dist/codex/codex-runtime.js"
workspace=$(cd "$GITHUB_WORKSPACE/examples/codex-automations/automation" && pwd -P)
node "$GITHUB_WORKSPACE/examples/codex-automations/save-automation-fixture.mjs" "$root/finite-prepared.json" "$workspace" "$CODEX_HOME" finite-review
node "$runtime" automations acknowledge --plugin-data "$root/automation-data" < "$root/prepare-input.json" | jq -e '.status == "verified"'
node "$runtime" automations plan --plugin-data "$root/automation-data" < "$root/automation-input.json" | jq -e '.status == "aligned" and .actions == []'

# should establish an owned active cutover fixture through packaged prepare and readback
root="$TMPDIR/agent-system-codex-automations"
runtime="$(jq -r .cachePath "$root/cache.json")/dist/codex/codex-runtime.js"
export CODEX_HOME="$root/cutover-home"
mkdir -p "$CODEX_HOME"
cp -R "$GITHUB_WORKSPACE/examples/codex-automations/cutover" "$root/cutover-workspace"
workspace="$root/cutover-workspace"
node "$runtime" binding bind --plugin-data "$root/cutover-data" --workspace "$workspace" --confirm
node "$runtime" setup install --plugin-data "$root/cutover-data" | jq -e '.status == "requires-native-app-sync"'
jq -n --arg workspace "$workspace" '{projects:{schemaVersion:2,projects:[{projectId:"fixture-project",projectKind:"local",hostId:"local",path:$workspace}]}}' > "$root/cutover-input.json"
node "$runtime" automations plan --plugin-data "$root/cutover-data" < "$root/cutover-input.json" | jq --slurpfile inputs "$root/cutover-input.json" '$inputs[0] + {digest:.digest}' > "$root/cutover-prepare.json"
node "$runtime" automations prepare --plugin-data "$root/cutover-data" < "$root/cutover-prepare.json" | tee "$root/cutover-prepared.json" | jq -e '.request.status == "ACTIVE" and .request.mode == "create"'
node "$GITHUB_WORKSPACE/examples/codex-automations/save-automation-fixture.mjs" "$root/cutover-prepared.json" "$workspace" "$CODEX_HOME" cutover-old
node "$runtime" automations acknowledge --plugin-data "$root/cutover-data" < "$root/cutover-prepare.json" | jq -e '.status == "verified"'

# should pause a removed declaration through verified saved state
root="$TMPDIR/agent-system-codex-automations"
runtime="$(jq -r .cachePath "$root/cache.json")/dist/codex/codex-runtime.js"
export CODEX_HOME="$root/cutover-home"
node --input-type=module -e 'import fs from "node:fs"; import YAML from "yaml"; const path=process.argv[1]; const manifest=YAML.parse(fs.readFileSync(path,"utf8")); manifest.automations=[]; fs.writeFileSync(path,YAML.stringify(manifest));' "$root/cutover-workspace/agent.yaml"
node "$runtime" automations plan --plugin-data "$root/cutover-data" < "$root/cutover-input.json" | tee "$root/cutover-plan.json" | jq -e '(.actions | length) == 1 and .actions[0].manifestId == "nightly-refresh" and .actions[0].removed == true'
jq --slurpfile inputs "$root/cutover-input.json" '$inputs[0] + {digest:.digest}' "$root/cutover-plan.json" > "$root/cutover-prepare.json"
node "$runtime" automations prepare --plugin-data "$root/cutover-data" < "$root/cutover-prepare.json" | tee "$root/cutover-prepared.json" | jq -e '.request.mode == "update" and .request.id == "cutover-old" and .request.status == "PAUSED"'
if node "$runtime" automations acknowledge --plugin-data "$root/cutover-data" < "$root/cutover-prepare.json" 2> "$root/cutover-unpaused.json"; then exit 1; fi
jq -e '.code == "automation-readback-diverged"' "$root/cutover-unpaused.json"
node "$GITHUB_WORKSPACE/examples/codex-automations/save-automation-fixture.mjs" "$root/cutover-prepared.json" "$root/cutover-workspace" "$CODEX_HOME" cutover-old
node "$runtime" automations acknowledge --plugin-data "$root/cutover-data" < "$root/cutover-prepare.json" | jq -e '.status == "verified"'

# should retire the deleted native job and retain its ownership history
root="$TMPDIR/agent-system-codex-automations"
runtime="$(jq -r .cachePath "$root/cache.json")/dist/codex/codex-runtime.js"
export CODEX_HOME="$root/cutover-home"
rm "$CODEX_HOME/automations/cutover-old/automation.toml"
touch "$CODEX_HOME/automations/.run-jitter-salt"
node "$runtime" automations plan --plugin-data "$root/cutover-data" < "$root/cutover-input.json" | jq -e '.status == "blocked" and .actions == [] and any(.findings[]; .id == "nightly-refresh" and .code == "automation-retirement-pending")'
node "$runtime" automations sync --plugin-data "$root/cutover-data" < "$root/cutover-input.json" | jq -e '.status == "aligned" and any(.jobs[]; .id == "nightly-refresh" and .retired == true and .nativeId == "cutover-old" and .nativeStatus == null)'

# should create a new job without reviving retired ownership
root="$TMPDIR/agent-system-codex-automations"
runtime="$(jq -r .cachePath "$root/cache.json")/dist/codex/codex-runtime.js"
export CODEX_HOME="$root/cutover-home"
node --input-type=module -e 'import fs from "node:fs"; import YAML from "yaml"; const manifest=YAML.parse(fs.readFileSync(process.argv[1],"utf8")); manifest.automations[0].id="update"; fs.writeFileSync(process.argv[2],YAML.stringify(manifest));' "$GITHUB_WORKSPACE/examples/codex-automations/cutover/agent.yaml" "$root/cutover-workspace/agent.yaml"
node "$runtime" automations plan --plugin-data "$root/cutover-data" < "$root/cutover-input.json" | tee "$root/cutover-replacement.json" | jq -e '(.actions | length) == 1 and .actions[0].manifestId == "update" and .actions[0].mode == "create"'
jq --slurpfile inputs "$root/cutover-input.json" '$inputs[0] + {digest:.digest}' "$root/cutover-replacement.json" > "$root/cutover-prepare.json"
node "$runtime" automations prepare --plugin-data "$root/cutover-data" < "$root/cutover-prepare.json" | tee "$root/cutover-prepared.json" | jq -e '.request.status == "ACTIVE"'
node "$GITHUB_WORKSPACE/examples/codex-automations/save-automation-fixture.mjs" "$root/cutover-prepared.json" "$root/cutover-workspace" "$CODEX_HOME" cutover-new
node "$runtime" automations acknowledge --plugin-data "$root/cutover-data" < "$root/cutover-prepare.json" | jq -e '.status == "verified"'
node "$runtime" automations plan --plugin-data "$root/cutover-data" < "$root/cutover-input.json" | jq -e '.status == "aligned" and .actions == []'
node "$runtime" automations sync --plugin-data "$root/cutover-data" < "$root/cutover-input.json" | jq -e '.status == "aligned" and (.jobs | length) == 2 and any(.jobs[]; .id == "nightly-refresh" and .retired == true and .nativeId == "cutover-old" and .nativeStatus == null) and any(.jobs[]; .id == "update" and .nativeId == "cutover-new" and .nativeStatus == "ACTIVE")'

# should complete a target migration with a replacement before deleting the paused copy
root="$TMPDIR/agent-system-codex-automations"
runtime="$(jq -r .cachePath "$root/cache.json")/dist/codex/codex-runtime.js"
export CODEX_HOME="$root/cutover-home"
workspace="$root/cutover-workspace"
node --input-type=module -e 'import fs from "node:fs"; import YAML from "yaml"; const path=process.argv[1]; const manifest=YAML.parse(fs.readFileSync(path,"utf8")); manifest.automations[0].overrides.codex={target:{thread:"cutover-thread"}}; fs.writeFileSync(path,YAML.stringify(manifest));' "$workspace/agent.yaml"
jq --arg workspace "$workspace" '.threads=[{schemaVersion:1,thread:{id:"cutover-thread",kind:"codex",hostId:"local",cwd:$workspace,status:{type:"idle"}}}] | .nativeInventory={schemaVersion:4,unavailableHosts:[],unavailableSources:[],sections:[{sectionId:"cutover-section",name:"AGENT SYSTEM",itemKeys:["codex:thread:local:cutover-thread"]}]}' "$root/cutover-input.json" > "$root/migration-input.json"
for native_id in cutover-new cutover-heartbeat; do
  node "$runtime" automations plan --plugin-data "$root/cutover-data" < "$root/migration-input.json" | jq --slurpfile inputs "$root/migration-input.json" -e 'select(.status == "requires-native-app-sync") | $inputs[0] + {digest:.digest}' > "$root/migration-prepare.json"
  node "$runtime" automations prepare --plugin-data "$root/cutover-data" < "$root/migration-prepare.json" > "$root/migration-prepared.json"
  node "$GITHUB_WORKSPACE/examples/codex-automations/save-automation-fixture.mjs" "$root/migration-prepared.json" "$workspace" "$CODEX_HOME" "$native_id"
  node "$runtime" automations acknowledge --plugin-data "$root/cutover-data" < "$root/migration-prepare.json" | jq -e '.status == "verified"'
done

# should restore one paused job under its retired native id and reject conflicting readback
root="$TMPDIR/agent-system-codex-automations"
runtime="$(jq -r .cachePath "$root/cache.json")/dist/codex/codex-runtime.js"
export CODEX_HOME="$root/cutover-home"
workspace="$root/cutover-workspace"
node --input-type=module -e 'import fs from "node:fs"; import YAML from "yaml"; const path=process.argv[1]; const manifest=YAML.parse(fs.readFileSync(path,"utf8")); manifest.automations[0].enabled=false; fs.writeFileSync(path,YAML.stringify(manifest));' "$workspace/agent.yaml"
rm "$CODEX_HOME/automations/cutover-new/automation.toml" "$CODEX_HOME/automations/cutover-heartbeat/automation.toml"
node "$runtime" automations inspect --plugin-data "$root/cutover-data" < "$root/migration-input.json" | jq -e '.status == "blocked" and any(.findings[]; .code == "automation-retirement-pending" and .nativeId == "cutover-new")'
node "$runtime" automations sync --plugin-data "$root/cutover-data" < "$root/migration-input.json" | jq --slurpfile inputs "$root/migration-input.json" -e 'select(.status == "requires-native-app-sync" and (.actions | length) == 1 and .actions[0].manifestId == "update" and .actions[0].mode == "create" and any(.findings[]; .code == "automation-retired" and .nativeId == "cutover-new")) | $inputs[0] + {digest:.digest}' > "$root/restore-prepare.json"
node "$runtime" automations prepare --plugin-data "$root/cutover-data" < "$root/restore-prepare.json" | tee "$root/restore-prepared.json" | jq -e '.request.mode == "create" and .request.status == "PAUSED"'
jq '.request.status = "ACTIVE"' "$root/restore-prepared.json" > "$root/restore-conflict-prepared.json"
node "$GITHUB_WORKSPACE/examples/codex-automations/save-automation-fixture.mjs" "$root/restore-conflict-prepared.json" "$workspace" "$CODEX_HOME" cutover-new
if node "$runtime" automations acknowledge --plugin-data "$root/cutover-data" < "$root/restore-prepare.json" 2> "$root/restore-conflict.json"; then exit 1; fi
jq -e '.code == "automation-readback-diverged"' "$root/restore-conflict.json"
node "$GITHUB_WORKSPACE/examples/codex-automations/save-automation-fixture.mjs" "$root/restore-prepared.json" "$workspace" "$CODEX_HOME" cutover-new
node "$runtime" automations plan --plugin-data "$root/cutover-data" < "$root/migration-input.json" | jq --slurpfile plan "$root/restore-prepare.json" -e '.pendingDigest == $plan[0].digest and .actions == []'
node "$runtime" automations acknowledge --plugin-data "$root/cutover-data" < "$root/restore-prepare.json" | jq -e '.status == "verified" and .nativeId == "cutover-new"'
node "$runtime" automations sync --plugin-data "$root/cutover-data" < "$root/migration-input.json" | jq -e '.status == "aligned" and .actions == [] and any(.jobs[]; .id == "update" and .nativeId == "cutover-new" and .nativeStatus == "PAUSED")'

# should delete the former binding's saved job before planning its replacement
root="$TMPDIR/agent-system-codex-automations"
runtime="$(jq -r .cachePath "$root/cache.json")/dist/codex/codex-runtime.js"
export CODEX_HOME="$root/cutover-home"
workspace="$root/next-workspace"
mkdir "$workspace"
cp "$GITHUB_WORKSPACE/examples/codex-automations/cutover/agent.yaml" "$workspace/agent.yaml"
node --input-type=module -e 'import fs from "node:fs"; import YAML from "yaml"; const path=process.argv[1]; const manifest=YAML.parse(fs.readFileSync(path,"utf8")); manifest.agent.id="next-agent"; fs.writeFileSync(path,YAML.stringify(manifest));' "$workspace/agent.yaml"
node "$runtime" binding bind --plugin-data "$root/cutover-data" --workspace "$workspace" --confirm
jq --arg workspace "$workspace" '.projects.projects[0].path=$workspace' "$root/cutover-input.json" > "$root/rebind-input.json"
node "$runtime" setup install --plugin-data "$root/cutover-data" | jq -e '.status == "requires-native-app-sync"'
node "$runtime" automations plan --plugin-data "$root/cutover-data" < "$root/rebind-input.json" | jq --slurpfile inputs "$root/rebind-input.json" -e 'select([.actions[] | {mode,id}] == [{mode:"delete",id:"cutover-new"}]) | $inputs[0] + {digest:.digest}' > "$root/rebind-prepare.json"
node "$runtime" automations prepare --plugin-data "$root/cutover-data" < "$root/rebind-prepare.json" | jq -e '.request == {mode:"delete",id:"cutover-new"}'
rm "$CODEX_HOME/automations/cutover-new/automation.toml"
node "$runtime" automations acknowledge --plugin-data "$root/cutover-data" < "$root/rebind-prepare.json" | jq -e '.status == "verified"'
mv "$root/cutover-data/agent-system-storage/codex-cutover-example.sqlite" "$root/previous.sqlite"
echo 'offline fixture' > "$root/cutover-data/agent-system-storage/codex-cutover-example.sqlite"
node "$runtime" automations plan --plugin-data "$root/cutover-data" < "$root/rebind-input.json" | jq -e '[.actions[] | {mode,manifestId}] == [{mode:"create",manifestId:"nightly-refresh"}]'

```
