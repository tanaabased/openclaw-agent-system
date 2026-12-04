# Codex

The standalone Codex plugin binds your Codex profile to an agent workspace so you can
use its [GitHub notification and issue workflow](./channels/github/README.md), from
assignment and assessment through implementation and PR delivery.

- [Plugin Installation](#plugin-installation)
- [Workspace Setup](#workspace-setup)
- [Hook Trust](#hook-trust)
- [Workspace Binding](#workspace-binding)
- [Skills](#skills)
- [Additional Usage](#additional-usage)

## Plugin Installation

Install through [Codex Tools](https://github.com/tanaabased/codex-tools) without a global CLI installation:

```sh
# preview registration and installation.
npx --yes @tanaab/codex-tools install npm:@tanaab/openclaw-agent-system --dry-run --json

# install the plugin.
npx --yes @tanaab/codex-tools install npm:@tanaab/openclaw-agent-system
```

Run **Agent System Codex Binding** in Codex and confirm your workspace. Binding
installs `agent-system` in your selected directory and saves its absolute path.
Codex Doctor runs that launcher directly. If execution fails, follow its repair
guidance. If only GUI PATH omits its directory, Codex can still run it.

For Terminal name lookup, run `command -v agent-system` in your Terminal. If it
finds nothing or points elsewhere, put your launcher directory first in your
Terminal PATH. Codex Doctor marks Terminal lookup as not checked.

The shell command uses `codex` and Node on PATH. It follows the enabled plugin in
`CODEX_HOME`, which defaults to `~/.codex`. From any directory, run:

```sh
agent-system doctor --json
```

Use `agent-system --help` for commands and per-command help. If Terminal Doctor
could not check sidebar placement, run Agent System Doctor in Codex to verify it.
Use Agent System Install in Codex for confirmed drift, not for a skipped placement check.

### Run a declared CLI

[Declare the executable and its environment names](./MANIFEST.md#tools), then run
`agent-system install`. From the bound project or another directory, invoke it by
ID with [`agent-system tool`](./CLI.md#agent-system-tool), for example
`agent-system tool netlify -- status`. The child runs in the
invoking directory. Relative executable paths resolve from the bound workspace.

Declaring `git`, `github`, or `google` in `agent.yaml` enables the corresponding
`git`, `gh`, or `gog` command. Install places the profile shim directory first on
the Codex shell PATH. Open a fresh shell after Install. Inside the bound workspace
or a verified worktree the command uses the agent's identity and policy. In a
confirmed host directory it uses the host executable and account. An uncertain
binding, policy denial, or credential failure stops the call. Use
`agent-system tool gh -- api user` when the operation requires the managed account.

To use these short names from your own terminal, optionally prepend the
directory shown in Install's `declared-tools` row to PATH:

```sh
export PATH="/absolute/path/from/install:$PATH"
```

The same entry works after plugin updates. If your Codex profile or project sets its own
`PATH`, add the directory there or invoke the shim by absolute path. Each shim
uses its profile's current binding, including when Codex is closed. Use the
explicit tool command for IDs `node` and `codex`, which the launcher needs on PATH.

<a id="development"></a>

For source installation and cache refresh, see [Codex development](./DEVELOPMENT.md#codex).

## Workspace Setup

Clone the agent workspace you want to use, or use an existing checkout. For example,
[Me](https://github.com/pirog/me) is a Codex profile workspace:

```sh
mkdir -p ~/tanaab
git clone https://github.com/pirog/me.git ~/tanaab/me
cd ~/tanaab/me

# copy the absolute path for the binding prompt.
pwd -P
```

Open the checkout as a local project in the Codex app, or run `codex` there.
Use the desktop app when applying native automations. Repository automations use
your host Git and GitHub credentials.

<a id="runtime-execution-approval"></a>

## Hook Trust

Before binding, use `/hooks` in Codex CLI with the same profile to
[review and trust](https://learn.chatgpt.com/docs/hooks#review-and-trust-hooks)
the installed Agent System hooks:

- **SessionStart** loads the trusted workspace binding and runtime context when a
  chat starts or resumes.
- **UserPromptSubmit** refreshes the current task context when you send a prompt
  in a managed issue chat.
- **PermissionRequest** is optional. Trusting it delegates execution approval for
  recognized direct Agent System runtime calls, including their request data and
  commands introduced by later plugin updates. The runtime still checks task
  authorization and operator-only requirements; the hook does not independently
  assess those decisions. External declared commands keep native shell approval.

Other commands and app tools keep their native approval behavior. Existing workflow
denials and provider protections still apply. Disable PermissionRequest through
`/hooks` to restore ordinary approval. See the
[native hook contract](https://learn.chatgpt.com/docs/hooks#permissionrequest) for
its behavior and [`debug`](./MANIFEST.md#debug) for diagnostic logging.

> [!IMPORTANT]
> Open a new chat after approving hooks. Plugin installation alone does not grant trust.

## Workspace Binding

In the new chat, use the workspace's absolute path:

```text
Use $agent-system-codex-binding to bind this plugin to /absolute/path/to/tanaab/me.
```

Confirm the binding, then open a new chat and run:

```text
Use $agent-system-install to initialize this installation and apply declared setup.
Then use $agent-system-doctor to check readiness.
```

Install runs [setup steps that select Codex](./MANIFEST.md#setup) and updates
native automations. Doctor inspects readiness without changing settings or running jobs.

If the bound manifest declares a 1Password Environment or a `from-op` value,
Doctor checks access and Install reuses a valid token. For a missing or rejected
token, open **Connect 1Password** in the Install chat. The temporary local page
shows the workspace and resources. Paste your service-account token or choose
to import `OP_SERVICE_ACCOUNT_TOKEN` if Install inherited it. Agent System
checks access, saves the token in macOS login Keychain or Linux Secret Service,
and checks access again from storage. If offered, choose **Enter token again**
within your original five-minute window. **Cancel** discards your entry;
**Finish and return to chat** ends enrollment and keeps completed setup. If
stored access remains inconclusive after saving, Install stops without offering
another attempt. Return to chat for your final Doctor report. Scheduled installs
report missing access and leave enrollment to you.

In unattended CI, bind the workspace first, then enroll explicitly before Install:

```sh
agent-system credentials set op --from-env
env -u OP_SERVICE_ACCOUNT_TOKEN agent-system install
```

`--from-env` reads `OP_SERVICE_ACCOUNT_TOKEN` by default;
pass an environment variable name after it to select a different one. Use
`--stdin` instead to read from standard input, or omit both options for a masked
terminal prompt. Enrollment needs an available OS credential store in the runner
session. Install does not import tokens from the job environment.

To add account-default setup, have your bound workspace's root `AGENTS.md` point to
its setup guide. Codex Binding follows that guide after binding and when you request
account-default updates. See [Me's setup guide](https://github.com/pirog/me/blob/main/references/account-binding.md)
for an example; your workspace defines its own profiles and account choices.

Install creates a persistent installation UUID and readable name. Reinstalling or
rebinding preserves them. Ask Codex to “rename this instance to office-laptop” to
change its name. For a copied installation, explicitly request UUID rotation;
rotation detaches old assignment claims without transferring active work. See
[runtime ownership](./channels/github/CONFIG.md#runtimes).

## Skills

- [Codex Binding](./skills/codex-binding/SKILL.md) — Inspect, bind, replace, or remove this installation's workspace binding.

See the [shared skill inventory](./README.md#skills) for the other skills.

> [!NOTE]
> Standalone Codex uses its native worktree lifecycle. Git, GitHub CLI, and Google
> CLI use the profile-bound commands described in [shell setup](#run-a-declared-cli).

<a id="github-notification-policy"></a>
<a id="issue-feedback"></a>
<a id="auto-mode"></a>
<a id="work-mode"></a>
<a id="pull-request-delivery"></a>
<a id="model-routing"></a>
<a id="repository-automations"></a>
<a id="ownership-and-recovery"></a>
<a id="workflow-recovery"></a>
<a id="intake-approval-recovery"></a>
<a id="reset-and-retirement"></a>
<a id="additional-setup"></a>

## Additional Usage

| Use case                                      | Guide                                                                                                                                                                                                                   |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub assignments, feedback, and PR delivery | [GitHub Notifications setup](./channels/github/README.md#install) and [workflow examples](./channels/github/README.md#usage).                                                                                           |
| Recurring repository work                     | [Automation declarations](./MANIFEST.md#automations) and [Codex support and limitations](./MANIFEST.md#codex-execution-and-ownership).                                                                                  |
| Model selection for new work                  | [Model profiles](./MANIFEST.md#models) and the [Model Routing tool](./tools/model-routing/README.md#agent_system_model_routing).                                                                                        |
| Interrupted issue work                        | Continue in the existing issue chat using the [chat guidance](./channels/github/README.md#chatting). Follow its retained recovery instructions; preserve work and uncertain attempts, and never bypass a native denial. |
| Resetting intake or retiring a task           | Use [Notifications Reset](./skills/notifications-reset/SKILL.md) from an operator chat, or [Task Retirement](./skills/task-retirement/SKILL.md) for one task.                                                           |

### Acknowledge a confirmed feedback mismatch

If Issue Assignments keeps reporting `feedback-send-unresolved` for feedback
that reached the right chat with changed text, run this from a terminal using the
Codex profile that handled the send. Pass the exact GitHub comment or review link,
not just the issue or pull request URL.

```sh
agent-system acknowledge-feedback 'https://github.com/owner/repo/pull/42#pullrequestreview-123'
```

The command needs one matching retained attempt and native history confirming the
changed text reached its intended chat. If the attempt is ambiguous or the history
doesn't confirm a mismatch, leave it for reconciliation. Acknowledgment removes
only that attempt from future scan warnings and queued counts. It keeps the original
record, doesn't mark it delivered, and neither resends feedback nor authorizes a reply.

<a id="issue-assessment"></a>

### Register repositories for GitHub work

Managed GitHub work requires a saved local project for each repository. Dispatch uses
[configured repository locations](./tools/git/worktree/README.md#gitworktrees), or
reuses a matching saved project. If neither exists, it prepares a stable base checkout;
Codex creates a separate worktree for the issue.

When asked to register a repository, add the reported checkout as the primary folder
of one saved local Codex project. The next scheduled run verifies it and resumes work.
A new repository needs this one-time step before assignments can start unattended.

Keep the repository at its saved path while an assignment is being prepared. If you
changed the path settings, restore them before resuming. Recover interrupted clones
at their original location. Do not create replacement projects
or chats to clear a blocker.
