# Native Dispatch Enrollment Example

Require owner consent and keep the same device identity while enrollment is deferred.
When the Gateway becomes available, enroll that device and verify that its credential
works after a restart.

## What Belongs Here

- Unattended refusal before effects and read-only missing-credential inspection.
- Offline identity retention, successful enrollment, reuse, and device-only connectivity across restart.

## What Does Not Belong Here

- Foundational installation and unsupported-review compatibility: [OS install](../os-install/README.md).
- Hosted issue discovery, model behavior, and scheduler controls: [intake](../openclaw-issue-intake/README.md) and [scheduling](../openclaw-notifications-scheduling/README.md).

## Notes

- Run on macOS and Ubuntu because Keychain and Secret Service are distinct native storage boundaries.
- A local GitHub CLI fixture supplies synthetic identity responses. Enrollment, consent, storage, and restart are real; no hosted secret or provider request is needed.
- The paused workflow has no allowed actors. Successful enrollment must reuse the device retained by the unavailable-Gateway attempt.

## Setup

```bash
# should prepare the packed plugin and native credential backend
chmod +x "$GITHUB_WORKSPACE/examples/os-dispatch-enrollment/provider/gh"
openclaw-setup \
  --workspace "$TMPDIR/main" \
  --agent-system "$AGENT_SYSTEM_PACKAGE" \
  --needs-secret-service
```

## Testing

```bash
# should refuse unattended enrollment for a declared issue workflow before making changes
export OPENCLAW_PATH_BOOTSTRAPPED=1 PATH="$GITHUB_WORKSPACE/examples/os-dispatch-enrollment/provider:$PATH"
cd "$GITHUB_WORKSPACE/examples/os-dispatch-enrollment/data"
if output=$(openclaw agent-system install --non-interactive --json); then exit 1; fi
printf '%s\n' "$output" | jq -e '.code == "session-dispatch-approval-required"'

# should report missing enrollment without issuing credentials
export OPENCLAW_PATH_BOOTSTRAPPED=1 PATH="$GITHUB_WORKSPACE/examples/os-dispatch-enrollment/provider:$PATH"
cd "$GITHUB_WORKSPACE/examples/os-dispatch-enrollment/data"
if output=$(openclaw agent-system doctor --json); then exit 1; fi
printf '%s\n' "$output" | jq -e 'any(.findings[]; .code == "session-dispatch-credential-missing")'

# should retain the device and defer enrollment and scheduling while offline
export OPENCLAW_PATH_BOOTSTRAPPED=1 PATH="$GITHUB_WORKSPACE/examples/os-dispatch-enrollment/provider:$PATH"
cd "$GITHUB_WORKSPACE/examples/os-dispatch-enrollment/data"
install_status=0
openclaw agent-system install --yes --json >"$TMPDIR/enrollment-partial.json" || install_status=$?
test "$install_status" -eq 2
jq -e '.status == "partial" and any(.outcomes[]; .code == "session-dispatch-enrollment-deferred" and .status == "deferred") and any(.outcomes[]; .code == "automation-sync-deferred" and .status == "deferred")' "$TMPDIR/enrollment-partial.json"

# should start the gateway for owner-consented device enrollment
export OPENCLAW_PATH_BOOTSTRAPPED=1 PATH="$GITHUB_WORKSPACE/examples/os-dispatch-enrollment/provider:$PATH"
if ! openclaw-gateway start; then
  gateway_log=$(openclaw-gateway log-path)
  gateway_redactor="$(dirname "$(command -v openclaw-gateway)")/lib/redact-stream.mjs"
  tail -n 120 "$gateway_log" | node "$gateway_redactor" >&2 || true
  exit 1
fi

# should enroll a paused issue workflow with no allowed actors
set -o pipefail
export OPENCLAW_PATH_BOOTSTRAPPED=1 PATH="$GITHUB_WORKSPACE/examples/os-dispatch-enrollment/provider:$PATH"
cd "$GITHUB_WORKSPACE/examples/os-dispatch-enrollment/data"
OPENCLAW_DEBUG=1 openclaw agent-system install --yes --json | tee "$TMPDIR/enrollment-install.json"
jq -e 'any(.outcomes[]; .code == "session-dispatch-enrolled") and any(.outcomes[]; .code == "intake-activated") and any(.outcomes[]; .stepId == "github-issue-assignment" and .status == "skipped" and (.code == "automation-model-auth-missing" or .code == "automation-model-unavailable" or .code == "automation-model-readiness-unresolved"))' "$TMPDIR/enrollment-install.json"
retained_device=$(jq -er '.outcomes[] | select(.code == "session-dispatch-enrollment-deferred") | .message | capture("device (?<id>[a-f0-9]{64})").id' "$TMPDIR/enrollment-partial.json")
jq -e --arg device "$retained_device" 'any(.outcomes[]; .code == "session-dispatch-enrolled" and (.message | contains($device)))' "$TMPDIR/enrollment-install.json"
openclaw agent-system automations list --json | jq -e '.status == "aligned" and any(.jobs[]; .id == "github-issue-assignment" and .nativeId == null and any(.findings[]; .status == "skipped" and (.code == "automation-model-auth-missing" or .code == "automation-model-unavailable" or .code == "automation-model-readiness-unresolved")))'

# should reuse enrollment without another explicit consent or bootstrap
export OPENCLAW_PATH_BOOTSTRAPPED=1 PATH="$GITHUB_WORKSPACE/examples/os-dispatch-enrollment/provider:$PATH"
cd "$GITHUB_WORKSPACE/examples/os-dispatch-enrollment/data"
openclaw agent-system install --non-interactive --json | jq -e 'any(.outcomes[]; .code == "session-dispatch-unchanged")'

# should retain device-only connectivity across a gateway restart
export OPENCLAW_PATH_BOOTSTRAPPED=1 PATH="$GITHUB_WORKSPACE/examples/os-dispatch-enrollment/provider:$PATH"
openclaw-gateway stop --timeout 340
openclaw-gateway start
cd "$GITHUB_WORKSPACE/examples/os-dispatch-enrollment/data"
openclaw agent-system doctor --json | jq -e 'any(.findings[]; .code == "session-dispatch-ready")'
```
