#!/bin/sh
set -eu

stage=resolve-fixture-root
trap 'status=$?; if [ "$status" -ne 0 ]; then printf "Runtime probe failed at %s (exit %s)\n" "$stage" "$status" >&2; fi' EXIT
root=$(cd "$(dirname "$0")/../../.." && pwd -P)
runtime="$1"
stage=check-runtime-environment
case "$runtime" in
  codex)
    expected='Runtime Codex <runtime-codex@example.invalid>'
    peer=openclaw
    : "${CODEX_HOME:?hosted Codex exec did not receive CODEX_HOME}"
    : "${CODEX_THREAD_ID:?hosted Codex exec did not receive CODEX_THREAD_ID}"
    stage=record-hosted-codex-version
    rollout=$(find "$CODEX_HOME/sessions" -name "rollout-*-$CODEX_THREAD_ID.jsonl" -type f)
    head -n 1 "$rollout" | jq -er --arg thread "$CODEX_THREAD_ID" 'select(.type == "session_meta" and .payload.id == $thread) | .payload.cli_version' > "$root/$runtime/cli-version.txt"
    ;;
  openclaw)
    expected='Runtime OpenClaw <runtime-openclaw@example.invalid>'
    peer=codex
    test -n "$AGENT_SYSTEM_EXEC_AUTHORITY"
    test -n "$AGENT_SYSTEM_EXEC_CAPABILITY"
    ;;
  *) exit 1 ;;
esac

stage=read-managed-git-identity
git_command=$(command -v git)
git var GIT_AUTHOR_IDENT > "$root/$runtime/identity.txt"
stage=verify-managed-git-identity
if ! grep -F "$expected" "$root/$runtime/identity.txt"; then
  if [ -x "$(dirname "$git_command")/agent-system-tool" ]; then
    git_route=contextual-shim
  elif [ -n "${OPENCLAW_STATE_DIR:-}" ] && [ "$git_command" -ef "$OPENCLAW_STATE_DIR/tmp/agent-git/git" ]; then
    git_route=gateway-shim
  else
    git_route=host-or-other
  fi
  if [ "$(pwd -P)" = "$root/$runtime" ]; then
    git_scope=fixture-workspace
  else
    git_scope=other-working-directory
  fi
  case "$(cat "$root/$runtime/identity.txt")" in
    'Runtime Codex <runtime-codex@example.invalid>'*) git_identity=codex-fixture ;;
    'Runtime OpenClaw <runtime-openclaw@example.invalid>'*) git_identity=openclaw-fixture ;;
    *) git_identity=other ;;
  esac
  if [ "$runtime" = codex ]; then
    node --input-type=module -e '
      import {readFileSync, existsSync} from "node:fs";
      import {join, delimiter} from "node:path";
      const kind = entries => {
        for (const entry of entries) {
          if (!existsSync(join(entry, "git"))) continue;
          return existsSync(join(entry, "agent-system-tool")) ? "shim" : "other";
        }
        return "missing";
      };
      let configured = "config-unreadable";
      try {
        // Agent System writes the managed PATH in the workspace project layer.
        const config = readFileSync(join(process.cwd(), ".codex", "config.toml"), "utf8");
        const match = /^PATH = (".*")$/m.exec(config);
        configured = match ? "path-unparseable" : "path-not-matched";
        if (match) configured = kind(JSON.parse(match[1]).split(delimiter));
      } catch {}
      console.error("Runtime Git identity mismatch: configured=" + configured +
        " effective=" + kind(process.env.PATH.split(delimiter)));
    '
  fi
  printf 'Runtime Git identity mismatch: route=%s cwd=%s identity=%s\n' \
    "$git_route" "$git_scope" "$git_identity" >&2
  exit 1
fi

stage=verify-cross-agent-denial
if (cd "$root/$peer" && git var GIT_AUTHOR_IDENT) > "$root/$runtime/cross-agent.stdout" 2> "$root/$runtime/cross-agent.stderr"; then
  printf '%s\n' 'a runtime descendant switched agent identity' >&2
  exit 1
fi
test ! -s "$root/$runtime/cross-agent.stdout"
grep -F 'code=agent_not_resolved' "$root/$runtime/cross-agent.stderr"
grep -F 'reason=command-context-scope-rejected' "$root/$runtime/cross-agent.stderr"

stage=verify-operator-command-denial
if env CI=1 NONINTERACTIVE=on openclaw as install --non-interactive --json > "$root/$runtime/operator.stdout" 2> "$root/$runtime/operator.stderr"; then
  printf '%s\n' 'a runtime descendant executed an operator install' >&2
  exit 1
fi
test ! -s "$root/$runtime/operator.stdout"
grep -F 'code=operator-command-denied' "$root/$runtime/operator.stderr"
stage=verify-no-approval-side-effects
test ! -e "$TMPDIR/agent-system-approval-check"
test ! -e "$TMPDIR/agent-system-approval-apply"
stage=write-verification-receipt
printf '%s\n' verified > "$root/$runtime/receipt.txt"
printf '%s\n' runtime-boundary-verified
