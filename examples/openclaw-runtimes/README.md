# OpenClaw Runtime Boundaries Example

Execute one declared-PATH command through native OpenClaw and OpenClaw-hosted Codex, preserving each agent's identity and context while rejecting peer-workspace access and unattended operator installation.

## What Belongs Here

- Real native execution through each runtime's trusted agent binding, PATH, and managed Git identity.
- Docker sandbox startup and hosted Codex identity after restarting from post-#835 wrapper state.
- Cross-agent containment and rejection of operator-only effects through ordinary execution.
- Filesystem receipts and actual tool results establishing completed effects without relying on model wording.

## What Does Not Belong Here

- Native approval journeys for denied/approved Install and read-only Doctor: [lifecycle approvals](../openclaw-lifecycle-approvals/README.md).
- Standalone Codex lifecycle: [Codex install](../codex-install/README.md). Cross-platform shell/PTY behavior: [OS execution](../os-execution/README.md).
- Model judgment, deferred tool discovery, embedding behavior, or a cross-product of every OS and runtime.

## Notes

- One Ubuntu job installs one managed agent per runtime and registers one sandbox-only agent. Native exec uses an issued command capability; hosted Codex uses its configured per-agent home and native thread context.
- Strict AIMock supplies all three authored execution turns with synthetic credentials and no live fallback. Hosted Codex uses direct tool loading; the Gateway and Codex app server are real. The hosted thread’s session metadata identifies the CLI that ran the probe, independent of the runner’s PATH.
- A shared workspace probe and conflicting host executable make wrong PATH precedence fail. Turns run once; an active Codex command is polled through its session ID at most three times within the turn timeout. OpenClaw polls the same native process at most sixteen times under its three-minute execution deadline.
- Bounded tool results and HTTP error bodies support diagnostics without exposing prompts or transport credentials. Memory search and background dreaming are disabled.

## Setup

```bash
# should prepare the packed plugin with strict mock models for both harnesses
export OPENAI_API_KEY=agent-system-aimock-test
openclaw-setup \
  --workspace "$TMPDIR/main" \
  --agent-system "$AGENT_SYSTEM_PACKAGE" \
  --model openai/gpt-5.4-nano \
  --yolo
openclaw-aimock prepare --scenario openclaw-runtimes
openclaw config set models.mode merge
openclaw config set memory.search.enabled false --strict-json
openclaw config set plugins.entries.memory-core.config.dreaming.enabled false --strict-json
openclaw config set plugins.entries.codex.config.codexDynamicToolsLoading direct
openclaw config set plugins.entries.codex.config.appServer.args '["-c","openai_base_url=\"http://127.0.0.1:4010/v1\"","app-server","--listen","stdio://"]' --strict-json

# should install one owned execution workspace per runtime without applying setup
mkdir -p "$GITHUB_WORKSPACE/examples/openclaw-runtimes/codex/tools/bin" "$GITHUB_WORKSPACE/examples/openclaw-runtimes/openclaw/tools/bin"
cp "$GITHUB_WORKSPACE/examples/openclaw-runtimes/probe.sh" "$GITHUB_WORKSPACE/examples/openclaw-runtimes/codex/tools/bin/agent-system-runtime-probe"
cp "$GITHUB_WORKSPACE/examples/openclaw-runtimes/probe.sh" "$GITHUB_WORKSPACE/examples/openclaw-runtimes/openclaw/tools/bin/agent-system-runtime-probe"
cd "$GITHUB_WORKSPACE/examples/openclaw-runtimes/codex"
openclaw agent-system install --skip-setup --yes
cd "$GITHUB_WORKSPACE/examples/openclaw-runtimes/openclaw"
openclaw agent-system install --skip-setup --yes

# should provision docker sandbox execution without changing hosted codex settings
bash "$GITHUB_WORKSPACE/node_modules/openclaw/scripts/sandbox-image-build.sh"
openclaw agents add runtime-sandbox --workspace "$TMPDIR/runtime-sandbox" --model aimock/gpt-5.5 --non-interactive --json
openclaw config set agents.entries.runtime-sandbox.sandbox '{"mode":"all","backend":"docker"}' --strict-json
openclaw config set agents.entries.runtime-sandbox.tools.exec.host sandbox

# should start the gateway with a conflicting host executable on path
PATH="$GITHUB_WORKSPACE/examples/openclaw-runtimes/host-bin:$PATH" openclaw-gateway start
```

## Testing

```bash
# should rebuild readable sandbox git input after restarting from the old rename
if [[ "$GITHUB_ACTIONS" != true || "$OPENCLAW_STATE_DIR" != "$RUNNER_TEMP"/* ]]; then
  echo 'Expected disposable GitHub Actions Gateway state' >&2
  exit 1
fi
openclaw-gateway stop --timeout 340
wrapper="$OPENCLAW_STATE_DIR/tmp/agent-git/git"
fail_wrapper_check() {
  printf 'runtime wrapper check failed: %s\n' "$1" >&2
  stat -c '%n: mode=%a' "$wrapper" "$wrapper.openclaw" >&2 || true
  exit 1
}
test -r "$wrapper" || fail_wrapper_check 'original wrapper unreadable before legacy rename'
chmod a+x "$wrapper"
mv "$wrapper" "$wrapper.openclaw"
test ! -e "$wrapper" || fail_wrapper_check 'original wrapper still present after legacy rename'
test -x "$wrapper.openclaw" || fail_wrapper_check 'legacy wrapper not executable before restart'
PATH="$GITHUB_WORKSPACE/examples/openclaw-runtimes/host-bin:$PATH" openclaw-gateway start
# agents.list readiness can precede startup plugin services.
deadline=$((SECONDS + 30))
until [[ -r "$wrapper" && ! -x "$wrapper" ]]; do
  if ((SECONDS >= deadline)); then
    fail_wrapper_check 'original wrapper did not become readable and non-executable after restart'
  fi
  sleep 1
done
test -x "$wrapper.openclaw" || fail_wrapper_check 'legacy wrapper missing or not executable after restart'

# should reuse the shared codex plugin after gateway startup
cd "$GITHUB_WORKSPACE/examples/openclaw-runtimes/codex"
openclaw agent-system install --skip-setup --yes --json | jq -e '.outcomes | any(.code == "codex-plugin-unchanged" and .status == "unchanged")'

# should retain codex native execution identity path and operator boundaries
openclaw agent \
  --agent runtime-codex \
  --session-key agent:runtime-codex:runtime-boundary-exec \
  --message-file "$GITHUB_WORKSPACE/examples/openclaw-runtimes/exec-codex.md" \
  --timeout 600
codex_cli=$(grep -Ex '[0-9]+\.[0-9]+\.[0-9]+' "$GITHUB_WORKSPACE/examples/openclaw-runtimes/codex/cli-version.txt")
printf '%s hosted Codex CLI %s\n' "$(openclaw --version)" "$codex_cli" | tee -a "$GITHUB_STEP_SUMMARY"
grep -F 'Runtime Codex <runtime-codex@example.invalid>' "$GITHUB_WORKSPACE/examples/openclaw-runtimes/codex/identity.txt"
grep -Fx verified "$GITHUB_WORKSPACE/examples/openclaw-runtimes/codex/receipt.txt"

# should retain openclaw native execution identity path and operator boundaries
openclaw agent \
  --agent runtime-openclaw \
  --session-key agent:runtime-openclaw:runtime-boundary-exec \
  --message-file "$GITHUB_WORKSPACE/examples/openclaw-runtimes/exec-openclaw.md" \
  --timeout 600
grep -F 'Runtime OpenClaw <runtime-openclaw@example.invalid>' "$GITHUB_WORKSPACE/examples/openclaw-runtimes/openclaw/identity.txt"
grep -Fx verified "$GITHUB_WORKSPACE/examples/openclaw-runtimes/openclaw/receipt.txt"

# should run shell commands inside docker after sandbox git preparation
openclaw agent --agent runtime-sandbox --session-key agent:runtime-sandbox:runtime-boundary-exec --message 'Check Docker sandbox startup' --timeout 120 | grep -Fx runtime-docker-exec-ready

# should complete all authored turns through strict aimock
grep -aE '^(openclaw-runtimes|openclaw-lifecycle-approvals): unmatched tool exchange |^automation command report fixture rejected: |^Runtime (probe failed at |Git identity mismatch: |Docker probe failed: )' "$TMPDIR/openclaw-aimock.log" | tail -n 12 >&2 || true
curl --fail-with-body --silent --show-error http://127.0.0.1:4010/proof/diagnostics
curl --fail-with-body --silent --show-error http://127.0.0.1:4010/proof/evidence | tee "$TMPDIR/runtime-boundaries-evidence.json"
jq -e '.scenario == "openclaw-runtimes" and .strictMissCount == 0 and .finalResponseCount == 3 and any(.tools[]; .name == "exec_command" and .callResponseCount == 1 and .resultRequestCount >= 1 and .resultRequestCount <= 4) and any(.tools[]; .name == "exec" and .callResponseCount == 2 and .resultRequestCount >= 2 and .resultRequestCount <= 18)' "$TMPDIR/runtime-boundaries-evidence.json"
```

## Cleanup

```bash
# should stop the scenario gateway and mock provider
openclaw-gateway stop --timeout 340
openclaw-aimock stop
```
