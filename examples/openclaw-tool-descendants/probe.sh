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
# Keep the three cold launcher checks separate so a failure identifies its owner.
printf '%s\n' author > "$phase.stage"
"$git_command" var GIT_AUTHOR_IDENT > "$phase.git"
printf '%s\n' github > "$phase.stage"
"$github_command" api user --jq .login > "$phase.github"
printf '%s\n' stdin > "$phase.stage"
node ../../scripts/assert-open-git-stdin.mjs "$git_command" agent.yaml
printf 'completed\n' >> "$phase.runs"
touch "$phase.complete"
