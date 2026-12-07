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

test -n "$AGENT_SYSTEM_EXEC_AUTHORITY"
test -z "${GH_TOKEN_TANAABOT:-}"
test -z "${GH_TOKEN:-}"
"$git_command" var GIT_AUTHOR_IDENT > "$phase.git"
if ! node ../../scripts/assert-open-git-stdin.mjs "$git_command" agent.yaml; then
  printf '%s: bound git open-stdin check failed\n' "$phase" >&2
  exit 1
fi
if ! "$github_command" api user --jq .login > "$phase.github"; then
  printf '%s: bound github identity check failed\n' "$phase" >&2
  exit 1
fi
printf 'completed\n' >> "$phase.runs"
touch "$phase.complete"
