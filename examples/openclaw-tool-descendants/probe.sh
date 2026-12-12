#!/bin/sh
set -eu

case "$1" in
  setup)
    phase=setup
    git_command=git
    github_command=gh
    ;;
  automation)
    phase=automation
    git_command=agent-system-git
    github_command=agent-system-gh
    ;;
  *) exit 2 ;;
esac

printf '%s\n' authority > "$phase.stage"
test -n "$AGENT_SYSTEM_EXEC_AUTHORITY"
printf '%s\n' isolation > "$phase.stage"
test -z "${GH_TOKEN_TANAABOT:-}"
test -z "${GH_TOKEN:-}"
printf '%s\n' launchers > "$phase.stage"
# The identity and open-stdin checks are independent cold launcher invocations.
"$git_command" var GIT_AUTHOR_IDENT > "$phase.git" &
author_pid=$!
"$github_command" api user --jq .login > "$phase.github" &
github_pid=$!
failed=0
if ! node ../../scripts/assert-open-git-stdin.mjs "$git_command" agent.yaml; then
  printf '%s\n' stdin >> "$phase.stage"
  printf '%s: bound git open-stdin check failed\n' "$phase" >&2
  failed=1
fi
if ! wait "$author_pid"; then
  printf '%s\n' author >> "$phase.stage"
  printf '%s: bound git author check failed\n' "$phase" >&2
  failed=1
fi
if ! wait "$github_pid"; then
  printf '%s\n' github >> "$phase.stage"
  printf '%s: bound github identity check failed\n' "$phase" >&2
  failed=1
fi
test "$failed" = 0
printf 'completed\n' >> "$phase.runs"
touch "$phase.complete"
