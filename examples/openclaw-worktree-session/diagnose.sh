#!/bin/sh
phase=$1
state=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)/.temp
printf 'worktree %s: %s failed (exit %s)\n' "$phase" "$2" "$3"
if test -s "$state/worktree-$phase.git"; then
  cat "$state/worktree-$phase.git"
fi
if test -s "$state/worktree-$phase.failed-step"; then
  printf 'probe failed at: '
  cat "$state/worktree-$phase.failed-step"
elif test -s "$state/worktree-$phase.receipt"; then
  echo 'probe wrote its verification receipt'
elif test -s "$state/worktree-$phase.current-step"; then
  printf 'last probe step started: '
  cat "$state/worktree-$phase.current-step"
elif grep -Fxq "$phase" "$state/worktree-probe-invocations" 2>/dev/null; then
  echo 'probe started without a receipt or recorded failure'
else
  echo 'no probe invocation recorded'
fi
curl -fsS --max-time 3 http://127.0.0.1:4010/proof/evidence |
  jq '{strictMissCount, finalResponseCount, execResponses: [.tools[]? | select(.name == "exec") | .callResponseCount]}'
# The mock returns HTTP 500 with structured diagnostics for an unmatched request.
curl -sS --max-time 3 http://127.0.0.1:4010/proof/diagnostics |
  jq --arg call "call_worktree_$phase" '
    # Emit only known OpenClaw exec messages. Tool output can contain credentials.
    def execOutcome:
      if type != "string" then "unclassified"
      elif contains("Command still running (session ") then "still-running"
      else
        [scan("Command (?:" + ([
          "timed out after [0-9]{1,6} seconds\\.", "timed out waiting for output\\.", "timed out\\.",
          "aborted by signal (?:SIG[A-Z0-9]{1,10}|[0-9]{1,3})", "aborted before exit code was captured",
          "exited with code [0-9]{1,3}"
        ] | join("|")) + ")")] | last // "unclassified"
      end;
    {requests: [.requests[]? | {
      status, matched, systemPrompt: .checks.systemPrompt, expectedCall: $call,
      resultMarker: .checks.resultMarkers[$call],
      execOutcomes: [.results[]?
        | select((.callId // "") | test("^" + $call + "(_fc[-_][A-Za-z0-9_-]+)?$"))
        | .content | execOutcome]
    }]}'
