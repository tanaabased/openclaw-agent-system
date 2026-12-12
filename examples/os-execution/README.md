# Native Execution Example

Run real shell and PTY commands on macOS and Linux, preserving manifest PATH, arguments, stdin, exit status, and managed identity after a directory change while rejecting cross-agent execution.

## What Belongs Here

- Actual native process/terminal behavior through the installed execution boundary.
- Workspace paths containing spaces and identity/containment after changing directory.
- A denied context retains its specific diagnostic through the installed launcher without producing an identity.
- Separate shell, PTY, and declared-shim probes, each requiring its probe's completed receipt.

## What Does Not Belong Here

- Runtime-specific hosted Codex execution: [runtimes](../openclaw-runtimes/README.md). Interactive approvals belong to [lifecycle approvals](../openclaw-lifecycle-approvals/README.md).
- Provider transport, model interpretation, scheduler behavior, and exhaustive command-form permutations.

## Notes

- Strict AIMock selects three fixed OpenClaw exec calls; the Gateway, shell, terminal, and managed Git launcher run normally without a live model or provider credentials.
- Workspaces are copied because paths containing spaces are part of the contract. The probe emits success only after checking the actual child process and rejected cross-agent invocation.
- Each probe has its own 300-second command limit within a 360-second turn. The shim does not share the identity probe’s time budget. Polls collect the original command; they never rerun it. Cron is disabled so maintenance cannot consume mock exchanges.
- Cleanup stops the provider and fails on strict mock misses, retaining bounded probe results for diagnosis.

## Setup

```bash
# should prepare the packed plugin and strict native execution fixture
openclaw-setup \
  --workspace "$TMPDIR/main" \
  --agent-system "$AGENT_SYSTEM_PACKAGE" \
  --yolo
openclaw-aimock prepare --scenario os-execution
openclaw config set cron.enabled false --strict-json

# should install two isolated workspaces beneath a path containing spaces
mkdir -p "$TMPDIR/os execution"
cp -R "$GITHUB_WORKSPACE/examples/os-execution/source" "$TMPDIR/os execution/source"
cp -R "$GITHUB_WORKSPACE/examples/os-execution/peer" "$TMPDIR/os execution/peer"
cd "$TMPDIR/os execution/source"
pwd -P > .fixture-expected-cwd
openclaw agent-system install
cd "$TMPDIR/os execution/peer"
openclaw agent-system install

# should run a declared executable with its selected value through the installed cli
cd "$TMPDIR/os execution/source"
openclaw as tool declared-probe -- declared | grep -Fx declared-child-ready

# should start the gateway with the installed native execution agents
openclaw-gateway start
```

## Testing

```bash
# should retain the same declared tool identity with the gateway available
cd "$TMPDIR/os execution/source"
openclaw as tool declared-probe -- declared | grep -Fx declared-child-ready

# should preserve path arguments stdin exit status and identity through a native shell
openclaw agent \
  --agent os-execution \
  --session-key agent:os-execution:os-execution-pipe \
  --message-file "$GITHUB_WORKSPACE/examples/os-execution/pipe.md" \
  --timeout 360
grep -Fx verified "$TMPDIR/os execution/source/pipe.result"

# should preserve the same agent execution boundary through a native pty
openclaw agent \
  --agent os-execution \
  --session-key agent:os-execution:os-execution-pty \
  --message-file "$GITHUB_WORKSPACE/examples/os-execution/pty.md" \
  --timeout 360
grep -Fx verified "$TMPDIR/os execution/source/pty.result"

# should run the installed declared shim from a native shell without exporting the selected value
openclaw agent \
  --agent os-execution \
  --session-key agent:os-execution:os-execution-shim \
  --message-file "$GITHUB_WORKSPACE/examples/os-execution/shim.md" \
  --timeout 360
grep -Fx verified "$TMPDIR/os execution/source/shim.result"

# should complete all three authored commands without mock misses
curl --fail-with-body --silent --show-error http://127.0.0.1:4010/proof/evidence | tee "$TMPDIR/os-execution-evidence.json"
jq -e '.scenario == "os-execution" and .strictMissCount == 0 and any(.tools[]; .name == "exec" and .callResponseCount == 3) and any(.tools[]; .name == "process" and .callResponseCount <= 192)' "$TMPDIR/os-execution-evidence.json"
```

## Cleanup

```bash
# should stop the background gateway cleanly
openclaw-gateway stop --timeout 340

# should report mock failures and stop the strict model cleanly
cleanup_status=0
curl --fail-with-body --silent --show-error http://127.0.0.1:4010/proof/diagnostics > "$TMPDIR/os-execution-diagnostics.json" || cleanup_status=$?
openclaw-aimock stop || cleanup_status=$?
cat "$TMPDIR/os-execution-diagnostics.json"
jq -e '.failed == false' "$TMPDIR/os-execution-diagnostics.json" || cleanup_status=$?
test "$cleanup_status" -eq 0
```
