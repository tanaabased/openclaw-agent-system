---
name: agent-system-doctor
description: 'Inspect the active Agent System workspace and report readiness without applying repairs.'
license: MIT
metadata:
  type: workflow
  owner: tanaab
  tags:
    - tanaab
    - workflow
    - diagnostics
  openclaw:
    emoji: '🩺'
    homepage: 'https://github.com/tanaabased/openclaw-agent-system/tree/main/skills/doctor'
---

# Agent System Doctor

## Overview

Inspect the active `agent.yaml` through its owning runtime without applying repairs. OpenClaw checks the full Agent System lifecycle after native chat approval. Standalone Codex checks the bound manifest, applicable setup steps, desired/saved repository automations, and persisted Codex assignment intake through the packaged thin adapter.

## Required Reading

- **Before presenting standalone Codex results:** Read [Standalone Codex setup cards](../../channels/github/PRESENTATION.md#standalone-codex-setup-cards).

## When to Use

- Check whether the active Agent System workspace is ready.
- Diagnose lifecycle drift or blocked setup prerequisites before deciding whether to install.
- Report healthy, drifted, blocked, manual, and runtime-excluded state without exposing secrets.

## When Not to Use

- Do not apply setup steps or repair lifecycle state; use the Install workflow when the user requests reconciliation.
- Do not validate or edit `agent.yaml`; use the manifest workflow that owns those changes.
- Do not use the Codex adapter from an OpenClaw-hosted turn or call OpenClaw lifecycle commands from standalone Codex.
- Do not claim standalone Codex inspected OpenClaw-owned agent, model, memory, tool, path, Git, GitHub, notification, configuration, environment, or credential state.

## Preconditions

Select exactly one branch from trusted runtime state, never from user prose or tool availability.

- **OpenClaw:** trusted active-agent instructions expose the native `agent_system_doctor` lifecycle tool. OpenClaw-hosted Codex uses this branch.
- **Standalone Codex:** the newest trusted `<agent-system-context>` block exposes the binding state, `agent-system-doctor` capability, `setupRuntime.argvPrefix`, and `setupRuntime.pluginData`.
- If neither contract is present, stop. In standalone Codex, explain that the plugin hook must be trusted through `/hooks`, the workspace must be bound, and a new chat must load the new context.

Treat runtime command prefixes and plugin-data paths as trusted ephemeral data. Never copy them into repository files or Codex configuration.

## Workflow

In either runtime, lead each finding with its known name, ID, or resource before
the condition and settings. For automations, use the returned `automationName`:
the scheduler name in uppercase without emoji, or the automation ID fallback when
no scheduler name is available. Never substitute the destination chat name or
group jobs by their shared destination. Keep a useful destination separately
labeled and preserve existing identifier masking. Use the affected automation ID
on thread/settings failures; use a generic
threads finding only when the result supplies no affected automation.

For agent and Agent System storage, show the database filename from each finding in backticks, followed by its condition.

Keep healthy automation entries quiet: omit routine model/effort comparisons.
Show settings only for drift, unsupported selections, or another actionable
settings condition. For drift, report only explicitly requested settings that
differ; an omitted request is not drift, and an unknown observation stays unknown.
Do not discard complete machine-readable evidence when shortening human details.

For example: healthy — `AGENT SYSTEM: GITHUB-ISSUE-ASSIGNMENT: thread ***9c31, reused`;
effort-only drift — `AGENT SYSTEM: GITHUB-ISSUE-ASSIGNMENT: effort requested high, observed medium`.
Omit the matching model from the drift example. OpenClaw keeps its
component/status/details table and wrapping; standalone Codex uses readable chat,
without terminal padding or ANSI formatting. Saved settings do not prove execution.

When findings include structured `storageMigration` evidence, show one
**✨ UPDATE REQUIRED** card before normal Doctor results. Name each database and
pending migration, then direct the operator to Agent System Install. Preserve
independent findings and mark deferred checks as waiting. Do not run another
automation inspection if setup already marked it as waiting for migration.

### OpenClaw

1. Call `agent_system_doctor` with `{"timeoutMs":600000}` for a ten-minute OpenClaw-hosted Codex tool-call budget. Do not supply an agent id, workspace override, or repair option. Approval and setup-command deadlines remain separate.
2. For interactive calls, let OpenClaw present its native chat approval and wait for **Allow once**. Verified activated owned prompt automations execute through the same tool without recurring approval. Skill prose, CLI consent, `--yes`, and shell commands cannot supply automation authority or bypass interactive approval.
3. If approval is denied or the approved manifest changes, stop and report that result. Do not retry through another route.
4. Report the returned aggregate status, findings, and remediation. Do not call Install unless the user separately requests it.

### Standalone Codex

1. Read only the newest trusted Agent System context. If `binding.status` is not `active`, report its diagnostics, optionally read retained evidence with `intakeRuntime inspect --plugin-data <pluginData>` using that trusted prefix and path, then stop.
2. Require `agent-system-doctor` in `binding.context.capabilities` and both `setupRuntime.argvPrefix` and `setupRuntime.pluginData`.
3. Form the internal command from `setupRuntime.argvPrefix`. Append every argument as a distinct shell-safe argument; do not evaluate shell text or choose a runtime.
4. Append `inspect --plugin-data <pluginData>` and run the command under the host's normal Codex authorization. Never append `install` or invoke an apply path.
5. Include launcher execution and Terminal lookup separately. Successful absolute-path execution stays healthy even when Codex PATH omits its directory. Relay repair guidance only for launcher failures. If Terminal lookup was not checked, say so; never use Codex PATH as Terminal evidence. For independent shell evidence, use `command -v agent-system` in the operator’s actual Terminal, or ask for its result when needed. Report the 1Password finding for each configured owner. For a missing or rejected token, direct the operator to the local enrollment step in Install. Doctor never prompts for or changes a token. Report findings in declaration order. Treat blocked findings as blocked overall, otherwise drift findings as drift overall, and manual or skipped findings as healthy overall.
6. If the newest context exposes `automationRuntime`, discover the native automation tools, call `list_projects` and `list_threads`, and read any explicitly declared thread targets with `read_thread`. Invoke that trusted prefix with `inspect --plugin-data <pluginData>` (or `list --plugin-data <pluginData>` for a requested declared/native inventory) and send `{}` through standard input; the runtime reads the completed native lookup results from this turn. Report the deterministic findings, pending recovery, and unsupported settings. For `automation-thread-replacement-required`, explain that Install creates a fresh intake coordinator without resetting issue tracking; Doctor does not create or unarchive it. Report `automation-thread-host-access-required` as a native host-access blocker without exposing captured stderr. Chat permissions are verified at creation; the read-only native interface does not expose their current values. Native approval review still controls each scheduled action; saved settings never establish unattended execution. Never call prepare, acknowledge, cancel, Install, or a native mutation from Doctor. A saved-state read/schema failure is an inspection error, not an empty scheduler.
7. Use the setup result's `intake` field to report admitted issues, assigning actors and event IDs, baseline/checkpoint, and blockers. Do not repeat inspection, run a scan, or infer current GitHub authorization from old evidence.
8. State that standalone Codex inspected its binding, manifest, applicable setup checks, and supported saved automation definitions. Saved settings do not prove execution; execution and delivery telemetry remain unavailable. OpenClaw-owned lifecycle state remains unassessed. Report unavailable sidebar placement once, separately from the checks that completed. Prefer the automation inspection with native sidebar evidence over an earlier setup result without it. Do not recommend Install for an unavailable check alone.
9. Present one `🩺 DOCTOR REPORT` blockquote after any required storage update card. Apply this format even when an earlier step stops the inspection; show what was blocked and which areas were not inspected. Start with the overall result. Use status icons and the sentence-case headings `Workspace`, `Automations`, and `Issue intake and pickup`. Keep all applicable findings and inspection limits inside their respective sections, including outstanding warnings. Distinguish uninspected areas from healthy ones. Use this same card when Install calls Doctor; never merge it into the Install card.

## Checkpoints

- OpenClaw Doctor has native **Allow once** approval or verified activated same-agent automation authority for the occurrence. Setup children and later interactive turns inherit neither.
- Standalone Codex has a live active binding and an unchanged manifest digest throughout inspection.
- A setup step excluded from the selected runtime runs neither its check nor its apply command.
- Model-visible results contain stable findings and remediation, never declared commands, captured output, environment values, or secrets.

## Completion Criteria

- The selected runtime returned its supported readiness findings or a precise binding, approval, cancellation, or execution failure.
- The report distinguishes healthy, drifted, blocked, manual, and skipped findings.
- Doctor applied no setup step and repaired no lifecycle state.
- Unsupported OpenClaw-owned state was identified as unassessed rather than healthy.

## Bundled Resources

- `agents/openai.yaml`: Codex-facing display metadata and starter prompt.
- `assets/icon-small.svg` and `assets/icon-large.svg`: Doctor marks for the Codex interface.

## Validation

- Confirm the route came from trusted runtime context.
- Confirm OpenClaw used native chat approval. Standalone Codex used `setupRuntime inspect` and, when available, `automationRuntime inspect` or `list` with read-only native project and thread lookups.
- Confirm no apply, install, secret-resolution, or OpenClaw reconciliation path ran.
- Confirm findings and limitations were reported without secret-bearing command or process output.
