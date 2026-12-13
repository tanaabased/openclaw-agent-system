---
name: agent-system-github-cli
description: "Run GitHub CLI operations with the active agent's isolated credential and operation policy in OpenClaw and standalone Codex."
license: MIT
metadata:
  type: integration
  owner: tanaab
  tags:
    - tanaab
    - integration
    - github
  openclaw:
    emoji: '🐙'
    homepage: 'https://github.com/tanaabased/openclaw-agent-system/tree/main/skills/github-cli'
    requires:
      bins:
        - gh
    install:
      - id: brew
        kind: brew
        formula: gh
        bins:
          - gh
        label: Install GitHub CLI (brew)
---

# Agent System GitHub CLI

## Overview

In standalone Codex with `github` configured, use `agent-system tool gh -- <args>` from the invoking directory. Install also exposes `gh` by name. Stop on managed authorization or credential failure. The workflow below covers OpenClaw.

Use `agent_system_github` for GitHub work when the active agent manifest contains `github`. It applies the agent's operation policy, then runs the trusted `gh` executable with that agent's Agent System environment, selected token, and isolated generated config.

## When to Use

- Work with GitHub repositories, issues, pull request inspection, checks, releases, Actions, or API queries. Outside managed tasks, use this skill for ordinary pull request creation and updates too.
- Use the active agent's declared GitHub identity instead of Gateway-wide credentials.
- Prefer this integration over `exec`, direct `gh`, HTTP, SDKs, or unrelated GitHub integrations.

## When Not to Use

- In a managed issue chat, route requests to open or update the task’s PR, including draft requests, to [Task Implementation](../task-implementation/SKILL.md#workflow) before pushing. Use managed delivery for publication, linking, native attachment, and the PR card. Don’t substitute `gh pr create` or `gh pr edit`.
- If the operator requests a new draft and managed delivery has no draft option, explain the limitation before publishing. Don’t open a ready PR instead. If a PR already exists, reconcile or link that PR rather than creating another.
- Use [Git CLI](../git-cli/SKILL.md) for local working-tree and branch operations, commits, and pushes outside managed delivery.
- Do not use this skill when the active agent manifest does not configure `github`.
- Do not use it to manage GitHub authentication, aliases, extensions, or Agent System's generated config.

## Prerequisites

- The active agent has a valid Agent System manifest with `github` configured.
- `gh` is installed; the plugin skill metadata provides the Homebrew install hint.
- The completed Agent System environment contains the configured token binding or fallback `GH_TOKEN` or `GITHUB_TOKEN`.

## Inputs

Pass ordinary noninteractive `gh` arguments in `argv`. Use `stdin` only for ordinary command input whose contents are safe for the selected operation and keep it below 64 KiB. Never pass a token in arguments or stdin.

```json
{ "argv": ["api", "user", "--jq", ".login"] }
```

```json
{ "argv": ["repo", "view", "owner/repo", "--json", "name,description,url"] }
```

```json
{ "argv": ["pr", "checks", "42", "--repo", "owner/repo"] }
```

Prefer `--json` with `--jq`, or `gh api` with `--jq`, for targeted output.

For an issue's closing PRs use `issue view <number> --repo <owner/repo> --json number,url,closedByPullRequestsReferences`, not `linkedPullRequests`. Closing references are not every mention or link.

## Outputs

The native tool returns structured `exitCode`, `stdout`, `stderr`, and `truncated` fields. Report the GitHub result without exposing or guessing the selected credential.

For JSON queries, check the command result before decoding `stdout`. Parse the
command envelope only if it is text. Check the projected shape before selecting
nested fields; missing or truncated evidence is not an empty result. Use `--jq`
to bound the projection rather than slicing JSON before parsing.

## Failure Handling

- Treat a nonzero `exitCode` and returned `stderr` as the underlying `gh` failure.
- Report missing tool, missing credential, manifest binding, or configured-username mismatch errors directly.
- Treat an Agent System denial as final for the current manifest: report the policy reason and required manifest change instead of waiting for an interactive decision.
- Do not work around containment failures with `exec`, direct HTTP, another integration, or a different GitHub identity.
- Agent System applies `github.policy.releases` before credentials load. GitHub token permissions, repository roles, organization policy, and rulesets remain authoritative for remote operations, so use least-privilege credentials.

## Workflow

1. Confirm the request is GitHub work and the active agent configures the integration.
2. Choose the narrowest noninteractive `gh` command and targeted output flags.
3. Invoke `agent_system_github` with only ordinary command arguments and optional bounded input.
4. Check `exitCode`, use `stdout` as the result, and surface concise failure details from `stderr`.

## Bundled Resources

- `agents/openai.yaml`: Codex-facing display metadata and default prompt.
- [Small GitHub icon](./assets/icon-small.svg) and [large GitHub icon](./assets/icon-large.svg): Codex interface marks.

## Validation

- Confirm the tool used the active agent rather than a model-supplied identity.
- Confirm no token or secret reference appears in arguments, stdin, results, or the response.
- For identity-sensitive work, rely on Agent System's configured-username preflight and report mismatches without retrying under another account.
