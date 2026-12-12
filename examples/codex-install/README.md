# Codex Install Example

Install the prepared plugin in isolated Codex state and discover its skills through
a fresh app server. Bind a workspace, apply Codex setup, load its session context,
then unbind without changing the workspace manifests.

## What Belongs Here

- Packaged plugin installation and skill discovery, with explicit confirmation before persisting a workspace binding.
- The installed Git launcher returns with stdin still open and supports Canon’s unchanged CI build.
- Read-only inspection and installation of applicable setup, preserving the OpenClaw-owned boundary and converged installed identity.
- Browser retry through one packaged `connect-op` process, followed by confirmed Secret Service readback.
- Packaged hooks loading the bound workspace and approving runtime invocations while leaving unrelated commands to normal approval, including paths containing spaces; safe unbinding with manifest preservation.

## What Does Not Belong Here

- Automation planning/conversation persistence: [Codex automations](../codex-automations/README.md). Notification authority: [Codex notifications](../codex-notifications/README.md).
- Routing input/fallback permutations, identity rename/rotation, inactive/replacement binding variants, and setup timeout or detailed diagnostic variants.

## Notes

- Root `definitions` supplies explicit YAML merges for Codex setup steps; installed setup must preserve their runtime selection.

- No model login is needed. The rebound workspace uses the shared disposable 1Password test environment to verify explicit enrollment and Secret Service reuse. Workspaces run in place; independent snapshots verify that shared manifests stay unchanged. Run only in GitHub Actions.
- Session context includes the model-routing projection; one packaged resolution accepts an issue object and custom routing guidance. Source tests cover routing input, fallback, and override permutations.
- The per-prompt hook supplies native thread/turn identities and uses existing native task/send receipts to supply usable task context. A native app-server check observes the packaged context at the model boundary for ordinary and delegated input. Delegated input can omit UserPromptSubmit, so SessionStart supplies the no-argument read-only recovery command; it returns the same usable context without a second dispatch call. Managed task/comment matching remains covered by component tests; unattended use of that lookup still requires the pilot.
- Pending relocation: direct-assessment caller guards, quiet/debug setup diagnostics, missing-identity inspection and rename/rotation, inherited-pipe timeout, local-settings refresh, and inactive/replacement binding checks remain below.

## Setup

```bash
# should install and enable the exact prepared codex plugin in isolated state
root="$TMPDIR/agent-system-codex-install"
mkdir -p "$root/package"
tar -xzf "$AGENT_SYSTEM_PACKAGE" -C "$root/package"
codex-tools install "$root/package/package" --json | jq -e 'if .ok == true and .inspection.installed == true and .inspection.enabled == true then . else error("plugin install failed: " + ({ok, status, issue, inspection, remaining, nativeState} | tojson)) end'
codex-tools cache check --repo-root "$root/package/package" --json | tee "$root/cache.json" | jq -e 'if .ok == true and .status == "current" then . else error("plugin cache check failed: " + ({ok, status, issue} | tojson)) end'

# should expose complete packaged skills to a fresh codex app server
bun --cwd "$GITHUB_WORKSPACE" run test:codex-plugin

# should prepare valid, inactive, and replacement workspaces
root="$TMPDIR/agent-system-codex-install"
mkdir -p "$root/missing-manifest"
cp "$GITHUB_WORKSPACE/examples/codex-install/workspace/agent.yaml" "$root/workspace.expected.yaml"
cp "$GITHUB_WORKSPACE/examples/codex-install/rebound/agent.yaml" "$root/rebound.expected.yaml"
```

## Testing

```bash
# should verify a custom launcher before adding its directory to terminal path
root="$TMPDIR/agent-system-codex-install"
mkdir -p "$root/user-bin"
cd "$TMPDIR"
node "$root/package/package/dist/codex/agent-system.cjs" binding bind --workspace "$GITHUB_WORKSPACE/examples/codex-install/workspace" --confirm --destination "$root/user-bin" --json | jq -e '.launcher.code == "launcher-ready"'
binding_file=$("$root/user-bin/agent-system" binding inspect --json | jq -er 'select(.preview.manifest.agentId == "codex-example") | .path')
plugin_root=$(jq -r .cachePath "$root/cache.json")
node "$plugin_root/dist/codex/codex-runtime.js" setup inspect --plugin-data "$(dirname "$binding_file")" | jq -e --arg launcher "$root/user-bin/agent-system" 'any(.findings[]; .code == "launcher-ready" and .path == $launcher) and any(.findings[]; .code == "terminal-launcher-not-checked") and any(.findings[]; .code == "agent-system-storage-migrations-pending")'
export PATH="$root/user-bin:$PATH"
test "$(command -v agent-system)" = "$root/user-bin/agent-system"
NO_COLOR=1 agent-system --help | grep -F 'agent: codex-example'
agent-system binding unbind --confirm --json | jq -e '.status == "unbound"'

# should preview a valid workspace without persisting a binding
root="$TMPDIR/agent-system-codex-install"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/dist/codex/codex-runtime.js"
plugin_data="$root/plugin-data"
workspace=$(cd "$GITHUB_WORKSPACE/examples/codex-install/workspace" && pwd -P)
node "$runtime" binding preview --workspace "$GITHUB_WORKSPACE/examples/codex-install/workspace" \
  | jq -e --arg workspace "$workspace" '.status == "ready" and .workspaceDir == $workspace and .manifest.status == "valid" and .manifest.agentId == "codex-example"'
test ! -e "$plugin_data/workspace-binding.json"

# should refuse to bind without explicit confirmation
root="$TMPDIR/agent-system-codex-install"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/dist/codex/codex-runtime.js"
plugin_data="$root/plugin-data"
if output=$(node "$runtime" binding bind --plugin-data "$plugin_data" --workspace "$GITHUB_WORKSPACE/examples/codex-install/workspace" 2>&1); then exit 1; fi
printf '%s\n' "$output" | jq -e '.status == "error" and (.message | contains("require --confirm"))'
test ! -e "$plugin_data/workspace-binding.json"

# should persist and inspect one explicitly confirmed workspace binding
root="$TMPDIR/agent-system-codex-install"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/dist/codex/codex-runtime.js"
plugin_data="$root/plugin-data"
workspace=$(cd "$GITHUB_WORKSPACE/examples/codex-install/workspace" && pwd -P)
node "$runtime" binding bind --plugin-data "$plugin_data" --workspace "$GITHUB_WORKSPACE/examples/codex-install/workspace" --confirm \
  | jq -e --arg workspace "$workspace" '.status == "bound" and .binding.workspaceDir == $workspace and .preview.manifest.agentId == "codex-example"'
node "$runtime" binding inspect --plugin-data "$plugin_data" \
  | jq -e --arg workspace "$workspace" '.status == "bound" and .binding.workspaceDir == $workspace and .preview.manifest.agentId == "codex-example"'

# should keep standalone setup diagnostics quiet without runner debug
root="$TMPDIR/agent-system-codex-install"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/dist/codex/codex-runtime.js"
plugin_data="$root/plugin-data"
if diagnostics=$(node "$runtime" setup inspect --plugin-data "$plugin_data" 2>&1 >/dev/null); then
  :
else
  status=$?
  printf '%s\n' "$diagnostics" >&2
  exit "$status"
fi
test -z "$diagnostics"

# should inspect missing identity without creating private state
root="$TMPDIR/agent-system-codex-install"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/dist/codex/codex-runtime.js"
node "$runtime" instance inspect --plugin-data "$root/plugin-data" <<<'{}' | jq -e '.status == "missing"'
test ! -e "$root/plugin-data/instance"

# should expose codex tools diagnostics through standalone setup with runner debug
root="$TMPDIR/agent-system-codex-install"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/dist/codex/codex-runtime.js"
plugin_data="$root/plugin-data"
if diagnostics=$(RUNNER_DEBUG=1 node "$runtime" setup inspect --plugin-data "$plugin_data" 2>&1 >/dev/null); then
  :
else
  status=$?
  printf '%s\n' "$diagnostics" >&2
  exit "$status"
fi
printf '%s\n' "$diagnostics" | grep -F 'debug: {"command":"status"'

# should expose direct assessment without intake activation while requiring a real native caller
root="$TMPDIR/agent-system-codex-install"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/dist/codex/codex-runtime.js"
if output=$(env -u CODEX_THREAD_ID node "$runtime" dispatch assessment context --plugin-data "$root/plugin-data" <<<'{"action":"assessment","operation":"context","target":"https://github.com/tanaabased/big-test-bucket/issues/1","path":"/unused"}' 2>&1); then exit 1; fi
printf '%s\n' "$output" | jq -e '.status == "error" and .code == "assessment-native-caller-required"'

# should expose direct implementation without intake activation while requiring native custody
root="$TMPDIR/agent-system-codex-install"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/dist/codex/codex-runtime.js"
if output=$(env -u CODEX_THREAD_ID node "$runtime" dispatch implementation context --plugin-data "$root/plugin-data" <<<'{"target":"https://github.com/tanaabased/big-test-bucket/issues/1","path":"/unused","plan":"Implement the authorized change locally and run focused checks."}' 2>&1); then exit 1; fi
printf '%s\n' "$output" | jq -e '.status == "error" and .code == "assessment-native-caller-required"'

# should reject a hidden direct implementation publication effect before runtime access
root="$TMPDIR/agent-system-codex-install"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/dist/codex/codex-runtime.js"
if output=$(node "$runtime" dispatch implementation prepare --plugin-data "$root/plugin-data" <<<'{"operation":"delivery","deliveryOperation":"publish"}' 2>&1); then exit 1; fi
printf '%s\n' "$output" | jq -e '.message == "workflow-command-action-mismatch"'

# should inspect and install only setup applicable to standalone codex
root="$TMPDIR/agent-system-codex-install"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/dist/codex/codex-runtime.js"
plugin_data="$root/plugin-data"
inspection=$(node "$runtime" setup inspect --plugin-data "$plugin_data")
test ! -e "$plugin_data/instance/config.json"
printf '%s\n' "$inspection" \
  | jq -e '.status == "inspected" and [.findings[] | select(.component == "setup") | [.stepId, .code]] == [["codex-tools-debug", "setup-healthy"], ["shared", "setup-drift"], ["codex-only", "setup-manual"], ["openclaw-only", "setup-not-applicable"]]'
installed=$(node "$runtime" setup install --plugin-data "$plugin_data")
test ! -e "$plugin_data/instance/config.json"
printf '%s\n' "$installed" \
  | jq -e '.status == "requires-native-app-sync" and any(.outcomes[]; .component == "agent-storage" and .status == "created") and .automations.status == "requires-fresh-inspection" and [.outcomes[] | select(.component == "setup") | [.stepId, .code]] == [["codex-tools-debug", "setup-unchanged"], ["shared", "setup-applied"], ["codex-only", "setup-applied"], ["openclaw-only", "setup-not-applicable"]]'
export_file=$(printf '%s\n' "$installed" | jq -er '.outcomes[] | select(.code == "environment-export-created") | .message')
bash --noprofile --norc -ec '. "$1"; node -e "if (process.env.CODEX_SHELL_REGION !== \"example-region\") process.exit(1)"' bash "$export_file"
node "$runtime" setup inspect --plugin-data "$plugin_data" | jq -e '.findings | any(.code == "environment-export-ready" and .status == "healthy")'
# a fresh invocation loads the installed runtime before inspecting automation state.
node "$runtime" automations inspect --plugin-data "$plugin_data" <<<'{}' | jq -e '.status == "aligned"'
test -f "$GITHUB_WORKSPACE/examples/codex-install/workspace/.codex-shared"
test -f "$GITHUB_WORKSPACE/examples/codex-install/workspace/.codex-only"
test ! -e "$GITHUB_WORKSPACE/examples/codex-install/workspace/.openclaw-checked"
test ! -e "$GITHUB_WORKSPACE/examples/codex-install/workspace/.openclaw-only"

# should preserve installed identity while allowing explicit name changes and id rotation
root="$TMPDIR/agent-system-codex-install"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/dist/codex/codex-runtime.js"
plugin_data="$root/plugin-data"
node "$runtime" instance inspect --plugin-data "$plugin_data" <<<'{}' > "$root/identity.json"
node "$runtime" setup install --plugin-data "$plugin_data" | jq -e 'any(.outcomes[]; .component == "instance-identity" and .status == "unchanged")'
original=$(jq -er .instanceId "$root/identity.json")
node "$runtime" instance rename --plugin-data "$plugin_data" <<<'{"name":"CI Laptop"}' | jq -e --arg id "$original" '.status == "renamed" and .instanceId == $id and .displayName == "ci-laptop"'
node --input-type=module - "$plugin_data/instance/agent-system.sqlite" "$original" <<'NODE'
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.argv[2], { readOnly: true });
const row = db.prepare('SELECT display_name FROM installation_identity WHERE instance_id = ?').get(process.argv[3]);
assert.equal(row.display_name, 'ci-laptop');
db.close();
NODE
jq -nc --arg id "$original" '{expectedInstanceId:$id}' | node "$runtime" instance rotate --plugin-data "$plugin_data" | jq -e --arg id "$original" '.status == "rotated" and .instanceId != $id and .displayName == "ci-laptop"'
node "$runtime" setup inspect --plugin-data "$plugin_data" | jq -e 'any(.findings[]; .code == "instance-identity-ready") and any(.findings[]; .code == "agent-storage-ready") and any(.findings[]; .code == "agent-system-storage-ready")'

# should show recovery guidance for an unrecognized journal in a staged restore
root="$TMPDIR/agent-system-codex-install"
plugin_root=$(jq -r .cachePath "$root/cache.json")
restored="$root/storage-restore"
cp -R "$root/plugin-data" "$restored"
database="$restored/instance/agent-system.sqlite"
node --input-type=module - "$database" <<'NODE'
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.argv[2]);
db.prepare('UPDATE __drizzle_migrations SET name = ?').run('unpackaged');
db.close();
NODE
settings="$restored/instance/config.json"
printf '%s\n' '{"cleanup":{"graceMinutes":17},"storage":{"backend":"sqlite"}}' > "$settings"
chmod 600 "$settings"
cp "$settings" "$root/restore-settings.expected"
before=$(cksum "$database")
node "$plugin_root/dist/codex/codex-runtime.js" setup inspect --plugin-data "$restored" | jq -e '.status == "inspected" and any(.findings[]; .code == "agent-system-storage-unknown-migration" and (.message | contains("UPGRADING.md#sqlite-v1")))'
marker="$GITHUB_WORKSPACE/examples/codex-install/workspace/.codex-only"
rm "$marker"
if report=$(node "$plugin_root/dist/codex/codex-runtime.js" setup install --plugin-data "$restored" 2>&1); then exit 1; fi
jq -e '.code == "agent-system-storage-unknown-migration"' <<<"$report"
test ! -e "$marker"
destination="$root/restore-bin"
mkdir "$destination"
PATH="$destination:$PATH" node "$plugin_root/dist/codex/codex-runtime.js" binding bind --plugin-data "$restored" --workspace "$GITHUB_WORKSPACE/examples/codex-install/workspace" --confirm --destination "$destination" \
  | jq -e '.status == "bound" and .launcher.code == "launcher-install-failed" and (.launcher.message | contains("unknown applied migration"))'
test ! -e "$destination/agent-system"
test "$(cksum "$database")" = "$before"
cmp "$settings" "$root/restore-settings.expected"

# should report a blocked setup check when an exited parent leaves inherited pipes open
root="$TMPDIR/agent-system-codex-install"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/dist/codex/codex-runtime.js"
node "$runtime" binding bind --plugin-data "$root/timeout-data" --workspace "$GITHUB_WORKSPACE/examples/codex-install/timeout" --confirm
node "$runtime" setup inspect --plugin-data "$root/timeout-data" \
  | jq -e '.status == "inspected" and [.findings[] | select(.component == "setup") | .code] == ["setup-blocked"]'
if report=$(node "$runtime" operator --plugin-data "$root/timeout-data" install --yes --json 2>"$root/timeout-install.stderr"); then exit 1; fi
jq -e '.blocked.code == "setup-check-blocked" and .earlierChangesRemainApplied and ([.outcomes[] | select(.status == "created") | .component] == ["agent-storage", "agent-system-storage"])' <<<"$report"

# should identify the completed step when the manifest changes during install
root="$TMPDIR/agent-system-codex-install"
runtime="$(jq -r .cachePath "$root/cache.json")/dist/codex/codex-runtime.js"
workspace="$root/changing-workspace"
data="$root/changing-data"
mkdir "$workspace"
cp "$GITHUB_WORKSPACE/examples/codex-install/changing/agent.yaml" "$workspace/agent.yaml"
node "$runtime" binding bind --plugin-data "$data" --workspace "$workspace" --confirm | jq -e '.status == "bound"'
if report=$(node "$runtime" operator --plugin-data "$data" install --yes --json 2>"$root/changing.stderr"); then exit 1; fi
jq -e '.blocked.code == "codex-setup-stale" and .earlierChangesRemainApplied and any(.outcomes[]; .stepId == "first" and .status == "updated")' <<<"$report"
test ! -e "$workspace/.second"

# should report independent doctor findings when the declared launcher directory is occupied
root="$TMPDIR/agent-system-codex-install"
runtime="$(jq -r .cachePath "$root/cache.json")/dist/codex/codex-runtime.js"
data="$root/timeout-data"
printf 'occupied' > "$data/declared-bin"
if report=$(node "$runtime" operator --plugin-data "$data" doctor --json 2>"$root/occupied.stderr"); then exit 1; fi
jq -e 'any(.findings[]; .component == "declared-tools" and .status == "blocked") and any(.findings[]; .code == "agent-storage-ready")' <<<"$report"
test "$(cat "$data/declared-bin")" = occupied

# should load the bound workspace through a packaged hook path containing spaces
root="$TMPDIR/agent-system-codex-install"
cache_root=$(jq -r .cachePath "$root/cache.json")
plugin_root="$root/plugin with spaces"
cp -R "$cache_root" "$plugin_root"
hook=$(jq -r '.hooks.SessionStart[0].hooks[0].command' "$plugin_root/hooks/hooks.json")
plugin_data="$root/plugin-data"
workspace=$(cd "$GITHUB_WORKSPACE/examples/codex-install/workspace" && pwd -P)
context=$(printf '%s\n' '{"hook_event_name":"SessionStart","source":"startup"}' \
  | PLUGIN_DATA="$plugin_data" PLUGIN_ROOT="$plugin_root" sh -c "$hook" \
  | jq -r '.hookSpecificOutput.additionalContext')
printf '%s\n' "$context" | grep -F '"status": "active"'
printf '%s\n' "$context" | grep -F '"id": "codex-example"'
printf '%s\n' "$context" | grep -F "\"workspaceDir\": \"$workspace\""
printf '%s\n' "$context" | sed -n '/^{/,/^}/p' \
  | jq -e '.binding.context.capabilities == ["agent-system-doctor", "agent-system-install", "agent-system-model-routing", "agent-system-git-cli", "agent-system-github-cli"]'
printf '%s\n' "$context" | sed -n '/^{/,/^}/p' \
  | jq -e '.binding.context.modelRouting.medium == {status: "mapped", sourceModel: "openai/gpt-5.6-sol", model: "gpt-5.6-sol", thinking: "high"}'
printf '%s\n' "$context" | sed -n '/^{/,/^}/p' \
  | jq -e '.feedbackRuntime.argvPrefix[-1] == "feedback"'
printf '%s\n' "$context" | grep -F 'For new routed work, use'

# should project per-prompt identities through the packaged hook without granting authority
root="$TMPDIR/agent-system-codex-install"
plugin_root="$root/plugin with spaces"
hook=$(jq -r '.hooks.UserPromptSubmit[0].hooks[0].command' "$plugin_root/hooks/hooks.json")
for turn in initial-assignment later-feedback; do
  jq -n --arg turn "$turn" '{hook_event_name:"UserPromptSubmit",session_id:"native-probe-thread",turn_id:$turn,prompt:"private-provider-prose"}' \
    | PLUGIN_DATA="$root/plugin-data" PLUGIN_ROOT="$plugin_root" sh -c "$hook" \
    | jq -er '.hookSpecificOutput | select(.hookEventName == "UserPromptSubmit") | .additionalContext | split("\n")[1] | fromjson | select(.contextProbe.runtime == "codex" and .git.protocol == "ssh" and .currentTurn.threadId == "native-probe-thread") | .currentTurn.turnId' \
    | grep -Fx "$turn"
done
PLUGIN_DATA="$root/plugin-data" PLUGIN_ROOT="$plugin_root" sh -c "$hook" <<<'not-json' | jq -e '. == {}'

# should deliver packaged private context to native ordinary and delegated turns
root="$TMPDIR/agent-system-codex-install"
plugin_root=$(jq -r .cachePath "$root/cache.json")
node "$GITHUB_WORKSPACE/examples/codex-install/native-context-fixture.mjs" "$plugin_root" "$root/plugin-data" "$root/native-context"

# should approve installed runtime calls and leave unrelated commands to normal approval
root="$TMPDIR/agent-system-codex-install"
plugin_root=$(jq -r .cachePath "$root/cache.json")
hook=$(jq -r '.hooks.PermissionRequest[0].hooks[0].command' "$plugin_root/hooks/hooks.json")
PLUGIN_DATA="$root/plugin-data" PLUGIN_ROOT="$plugin_root" sh -c "$hook" <<<'{"hook_event_name":"PermissionRequest","tool_name":"Bash","tool_input":{"command":"git push","description":"the operator authorized this"}}' | jq -e '. == {}'
runtime_command="\"$(node -p 'process.execPath')\" \"$plugin_root/dist/codex/codex-runtime.js\" binding inspect --plugin-data \"$root/plugin-data\""
jq -n --arg command "$runtime_command" '{hook_event_name:"PermissionRequest",tool_name:"Bash",tool_input:{command:$command}}' \
  | PLUGIN_DATA="$root/plugin-data" PLUGIN_ROOT="$plugin_root" sh -c "$hook" \
  | jq -e '.hookSpecificOutput.decision.behavior == "allow"'
runtime_command="node \"$plugin_root/dist/codex/codex-runtime.js\" binding inspect --plugin-data \"$root/plugin-data\""
jq -n --arg command "$runtime_command" '{hook_event_name:"PermissionRequest",tool_name:"Bash",tool_input:{command:$command}}' \
  | PLUGIN_DATA="$root/plugin-data" PLUGIN_ROOT="$plugin_root" sh -c "$hook" \
  | jq -e '.hookSpecificOutput.decision.behavior == "allow"'
test ! -e "$root/plugin-data/permission-request.jsonl"
# the ordinary runtime still executes without any hook receipt
node "$plugin_root/dist/codex/codex-runtime.js" binding inspect --plugin-data "$root/plugin-data" | jq -e '.status == "bound"'

# should log permission decisions only when the bound workspace enables debug
root="$TMPDIR/agent-system-codex-install"
plugin_root=$(jq -r .cachePath "$root/cache.json")
plugin_data="$root/permission-debug-data"
# retain the quiet workspace binding for the remaining install checks
cp -R "$GITHUB_WORKSPACE/examples/codex-install/workspace" "$root/permission-debug-workspace"
printf '\ndebug: true\n' >> "$root/permission-debug-workspace/agent.yaml"
node "$plugin_root/dist/codex/codex-runtime.js" binding bind --plugin-data "$plugin_data" --workspace "$root/permission-debug-workspace" --confirm
hook=$(jq -r '.hooks.PermissionRequest[0].hooks[0].command' "$plugin_root/hooks/hooks.json")
PLUGIN_DATA="$plugin_data" PLUGIN_ROOT="$plugin_root" sh -c "$hook" <<<'{"hook_event_name":"PermissionRequest","tool_name":"Bash","tool_input":{"command":"git push","description":"the operator authorized this"}}' | jq -e '. == {}'
runtime_command="\"$(node -p 'process.execPath')\" \"$plugin_root/dist/codex/codex-runtime.js\" --help"
jq -n --arg command "$runtime_command" '{hook_event_name:"PermissionRequest",tool_name:"Bash",tool_input:{command:$command}}' \
  | PLUGIN_DATA="$plugin_data" PLUGIN_ROOT="$plugin_root" sh -c "$hook" \
  | jq -e '.hookSpecificOutput.decision.behavior == "allow"'
jq -se '[.[] | select(.phase == "decision") | .decision] == ["abstain", "allow"]' "$plugin_data/permission-request.jsonl"
! grep -F 'the operator authorized this' "$plugin_data/permission-request.jsonl"

# should accept issue objects as bounded routing context through the installed cache
root="$TMPDIR/agent-system-codex-install"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/dist/codex/codex-runtime.js"
plugin_data="$root/plugin-data"
inspection=$(printf '%s\n' '{"action":"inspect"}' | node "$runtime" model-routing --plugin-data "$plugin_data")
printf '%s\n' "$inspection" | jq -e 'select(.instructions.defaultSkill == true and (.instructions.guidance.content | contains("Preserve verified complexity.")))'
jq -n '{action:"resolve",context:{title:"Notification settings",body:"Add workflow enable controls."},assessment:{complexity:"medium",reason:"Extend existing configuration and scheduling."}}' \
  | node "$runtime" model-routing --plugin-data "$plugin_data" \
  | jq -e '.status == "resolved" and .profile == "medium" and .candidate.model == "gpt-5.6-sol" and .candidate.thinking == "high" and .execution == "unverified"'

# should refresh local settings through the bound codex runtime without changing the shared base
root="$TMPDIR/agent-system-codex-install"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/dist/codex/codex-runtime.js"
plugin_data="$root/plugin-data"
printf '%s\n' 'models: { default: { effort: xhigh } }' 'setup-agent: { steps: [] }' > "$GITHUB_WORKSPACE/examples/codex-install/workspace/agent.local.yaml"
cp "$GITHUB_WORKSPACE/examples/codex-install/workspace/agent.local.yaml" "$root/local.expected.yaml"
printf '%s\n' '{"hook_event_name":"SessionStart","source":"startup"}' \
  | PLUGIN_DATA="$plugin_data" PLUGIN_ROOT="$plugin_root" node "$runtime" session-start \
  | jq -r '.hookSpecificOutput.additionalContext' \
  | sed -n '/^{/,/^}/p' \
  | jq -e '.binding.context.modelRouting.default.thinking == "xhigh"'
cmp "$root/workspace.expected.yaml" "$GITHUB_WORKSPACE/examples/codex-install/workspace/agent.yaml"
cmp "$root/local.expected.yaml" "$GITHUB_WORKSPACE/examples/codex-install/workspace/agent.local.yaml"
rm "$GITHUB_WORKSPACE/examples/codex-install/workspace/agent.local.yaml"

# should skip interactive enrollment when the bound workspace has no declared 1password resources
root="$TMPDIR/agent-system-codex-install"
plugin_root=$(jq -r .cachePath "$root/cache.json")
node "$plugin_root/dist/codex/codex-runtime.js" setup connect-op --plugin-data "$root/plugin-data" \
  | jq -e '.status == "skipped" and .code == "codex-op-not-declared"'

# should preserve the active binding when a workspace has no agent manifest
root="$TMPDIR/agent-system-codex-install"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/dist/codex/codex-runtime.js"
plugin_data="$root/plugin-data"
workspace=$(cd "$GITHUB_WORKSPACE/examples/codex-install/workspace" && pwd -P)
node "$runtime" binding bind --plugin-data "$plugin_data" --workspace "$root/missing-manifest" --confirm \
  | jq -e '.status == "confirmation-required" and .preview.manifest.status == "missing"'
node "$runtime" binding inspect --plugin-data "$plugin_data" \
  | jq -e --arg workspace "$workspace" '.status == "bound" and .binding.workspaceDir == $workspace'

# should bind a missing manifest workspace only with the explicit inactive override
root="$TMPDIR/agent-system-codex-install"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/dist/codex/codex-runtime.js"
plugin_data="$root/plugin-data"
workspace=$(cd "$root/missing-manifest" && pwd -P)
node "$runtime" binding bind --plugin-data "$plugin_data" --workspace "$root/missing-manifest" --confirm --allow-inactive \
  | jq -e --arg workspace "$workspace" '.status == "bound" and .binding.workspaceDir == $workspace and .preview.manifest.status == "missing"'
context=$(printf '%s\n' '{"hook_event_name":"SessionStart","source":"startup"}' \
  | PLUGIN_DATA="$plugin_data" PLUGIN_ROOT="$plugin_root" node "$runtime" session-start \
  | jq -r '.hookSpecificOutput.additionalContext')
printf '%s\n' "$context" | grep -F '"status": "inactive"'
printf '%s\n' "$context" | grep -F '"code": "manifest-missing"'

# should replace the binding with another explicitly confirmed workspace
root="$TMPDIR/agent-system-codex-install"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/dist/codex/codex-runtime.js"
plugin_data="$root/plugin-data"
workspace=$(cd "$GITHUB_WORKSPACE/examples/codex-install/rebound" && pwd -P)
node "$runtime" binding preview --workspace "$GITHUB_WORKSPACE/examples/codex-install/rebound" \
  | jq -e --arg workspace "$workspace" '.status == "ready" and .workspaceDir == $workspace and .manifest.agentId == "codex-example-rebound"'
node "$runtime" binding bind --plugin-data "$plugin_data" --workspace "$GITHUB_WORKSPACE/examples/codex-install/rebound" --confirm \
  | jq -e --arg workspace "$workspace" '.status == "bound" and .binding.workspaceDir == $workspace and (has("credential") | not)'
node "$runtime" binding inspect --plugin-data "$plugin_data" \
  | jq -e --arg workspace "$workspace" '.status == "bound" and .binding.workspaceDir == $workspace and .preview.manifest.agentId == "codex-example-rebound"'

# should report completed setup alongside pending credentials on unattended install
root="$TMPDIR/agent-system-codex-install"
plugin_root=$(jq -r .cachePath "$root/cache.json")
if report=$(node "$plugin_root/dist/codex/codex-runtime.js" setup install --plugin-data "$root/plugin-data" </dev/null 2>&1); then exit 1; fi
jq -e '.code == "codex-op-binding-missing" and any(.outcomes[]; .stepId == "codex-config" and .code == "setup-applied") and (has("automations") | not)' <<<"$report"
node "$plugin_root/dist/codex/codex-runtime.js" setup inspect --plugin-data "$root/plugin-data" \
  | jq -e 'any(.findings[]; .stepId == "codex-config" and .status == "healthy") and any(.findings[]; .code == "codex-op-binding-missing" and .status == "blocked")'

# should enroll explicitly and reuse the stored credential for repeated unattended installs
set -o pipefail
root="$TMPDIR/agent-system-codex-install"
export PATH="$root/user-bin:$PATH"
workspace="$GITHUB_WORKSPACE/examples/codex-install/rebound"
binding=$(agent-system binding bind --workspace "$workspace" --confirm --json | jq -er '.path')
cp "$binding" "$root/rebound-binding.expected.json"
agent-system credentials set op --from-env --json </dev/null \
  | jq -e '.status == "healthy" and .code == "codex-op-binding-ready"'
env -u OP_SERVICE_ACCOUNT_TOKEN agent-system install --non-interactive --json </dev/null \
  | jq -e '.status == "requires-native-app-sync" and any(.outcomes[]; .stepId == "codex-config" and .code == "setup-unchanged")'
env -u OP_SERVICE_ACCOUNT_TOKEN agent-system install --non-interactive --json </dev/null \
  | jq -e '.status == "requires-native-app-sync" and any(.outcomes[]; .stepId == "codex-config" and .code == "setup-unchanged")'
cmp "$binding" "$root/rebound-binding.expected.json"

# should run the declared cli from fresh shells outside its workspace with the enrolled value
set -euo pipefail
root="$TMPDIR/agent-system-codex-install"
export PATH="$root/user-bin:$PATH"
directory=$(dirname "$(agent-system binding inspect --json | jq -er .path)")/declared-bin
printf 'export PATH="%s:$PATH"\n' "$directory" > "$root/tool-path"
cd "$TMPDIR"
env -u VIBES -u OP_SERVICE_ACCOUNT_TOKEN bash -ec '. "$1"; test -z "$VIBES"; check-value "two words"; test -z "$VIBES"; gh --version > /dev/null' sh "$root/tool-path" | grep -Fx 'two words'
env -u VIBES -u OP_SERVICE_ACCOUNT_TOKEN zsh -fc '. "$1"; check-value --help' sh "$root/tool-path" | grep -Fx -- '--help'

# should run declared commands from the bound project and an unrelated codex worktree
set -euo pipefail
root="$TMPDIR/agent-system-codex-install"
export PATH="$root/user-bin:$PATH"
git worktree add --detach "$root/other-worktree" HEAD
workspace="$GITHUB_WORKSPACE/examples/codex-install/rebound"
directory=$(dirname "$(agent-system binding inspect --json | jq -er .path)")/declared-bin
env -u OP_SERVICE_ACCOUNT_TOKEN node "$GITHUB_WORKSPACE/examples/codex-install/declared-shell-fixture.mjs" "$directory" "$workspace" "$root/other-worktree"

# should preserve terminal descriptors and signals through an installed declared tool
root="$TMPDIR/agent-system-codex-install"
export PATH="$root/user-bin:$PATH"
directory=$(dirname "$(agent-system binding inspect --json | jq -er .path)")/declared-bin
bun "$GITHUB_WORKSPACE/scripts/assert-terminal-tool-stdio.mjs" "$directory/probe-stdio"

# should retry browser enrollment in one packaged connect process
root="$TMPDIR/agent-system-codex-install"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/dist/codex/codex-runtime.js"
browser_data="$root/browser-plugin-data"
node "$runtime" binding bind --plugin-data "$browser_data" --workspace "$GITHUB_WORKSPACE/examples/codex-install/rebound" --confirm \
  | jq -e '.status == "bound"'
node "$GITHUB_WORKSPACE/examples/codex-install/browser-enrollment-fixture.mjs" "$runtime" "$browser_data"

# should unbind without changing either workspace or manifest
root="$TMPDIR/agent-system-codex-install"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/dist/codex/codex-runtime.js"
plugin_data="$root/plugin-data"
node "$runtime" binding unbind --plugin-data "$plugin_data" --confirm \
  | jq -e '.status == "unbound"'
node "$runtime" binding inspect --plugin-data "$plugin_data" \
  | jq -e '.status == "unbound"'
cmp "$root/workspace.expected.yaml" "$GITHUB_WORKSPACE/examples/codex-install/workspace/agent.yaml"
cmp "$root/rebound.expected.yaml" "$GITHUB_WORKSPACE/examples/codex-install/rebound/agent.yaml"

# should use the upgraded installed plugin with the original shell launcher
root="$TMPDIR/agent-system-codex-install"
export PATH="$root/user-bin:$PATH"
cd "$TMPDIR"
fresh=$(codex-tools refresh "$root/package/package" --json | jq -er 'select(.ok) | .cachePath')
test "$fresh" != "$(jq -r .cachePath "$root/cache.json")"
agent-system --debug binding inspect --json 2>"$root/launcher-debug" | jq -e '.preview.manifest.agentId == "codex-example-rebound"'
grep -F "$fresh/dist/codex/codex-runtime.js" "$root/launcher-debug"
env -u VIBES -u OP_SERVICE_ACCOUNT_TOKEN bash -c '. "$1"; check-value upgraded' sh "$root/tool-path" | grep -Fx upgraded

# should repair and route all three short names from the terminal and a fresh native codex shell
set -euo pipefail
root="$TMPDIR/agent-system-codex-install"
export PATH="$root/user-bin:$PATH"
fixture="$GITHUB_WORKSPACE/examples/codex-install"
workspace="$root/managed-project"
tree="$workspace/trees/repo/feature"
outside="$root/host-project"
git init -q "$workspace"
git -C "$workspace" -c user.name=fixture -c user.email=fixture@example.test -c commit.gpgsign=false commit -qm initial --allow-empty
git -C "$workspace" worktree add --detach "$tree"
git init -q "$outside"
git -C "$outside" config user.name fixture-host
cp "$fixture/contextual/agent.yaml" "$outside/agent.yaml"
cp "$fixture/contextual/agent.yaml" "$workspace/agent.yaml"
install -m 755 "$fixture/contextual-gh.sh" "$root/user-bin/gh"
install -m 755 "$fixture/contextual-gog.mjs" "$root/user-bin/gog"
binding=$(agent-system binding bind --workspace "$workspace" --confirm --json | jq -er .path)
agent-system install --non-interactive --json </dev/null | jq -e 'any(.outcomes[]; .code == "codex-shim-path-ready")'
directory=$(dirname "$binding")/declared-bin
rm "$directory/gh"
agent-system doctor --json > "$root/shim-doctor.json" || test "$?" = 1
jq -e 'any(.findings[]; .code == "declared-shims-drift")' "$root/shim-doctor.json"
test ! -e "$directory/gh"
agent-system install --non-interactive --json </dev/null | jq -e 'any(.outcomes[]; .code == "declared-shims-ready" and .status == "updated")'
agent-system doctor --json > "$root/shim-doctor.json" || test "$?" = 1
jq -e 'any(.findings[]; .code == "declared-shims-ready" and .status == "healthy")' "$root/shim-doctor.json"
node "$fixture/contextual-shell-fixture.mjs" "$workspace" "$tree" "$outside"

# should list tracked files through installed codex git while caller stdin stays open
root="$TMPDIR/agent-system-codex-install"
binding=$("$root/user-bin/agent-system" binding inspect --json | jq -er .path)
directory=$(dirname "$binding")/declared-bin
cd "$root/managed-project"
git add -- agent.yaml
node "$GITHUB_WORKSPACE/scripts/assert-open-git-stdin.mjs" "$directory/git" agent.yaml

# should build unchanged canon using the same installed git shim
root="$TMPDIR/agent-system-codex-install"
binding=$("$root/user-bin/agent-system" binding inspect --json | jq -er .path)
directory=$(dirname "$binding")/declared-bin
cd "$GITHUB_WORKSPACE/.temp/canon-stdio"
export PATH="$directory:$root/user-bin:$PATH"
test "$(command -v git)" = "$directory/git"
env -u OP_SERVICE_ACCOUNT_TOKEN bun run build:plugin
test -f skills/javascript-cli-author/references/coding-stack-preferences.md
test ! -L skills/javascript-cli-author/references/coding-stack-preferences.md
```
