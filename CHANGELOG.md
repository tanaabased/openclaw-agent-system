## {{ UNRELEASED_VERSION }} - [{{ UNRELEASED_DATE }}]({{ UNRELEASED_LINK }})

### Bug Fixes

- Fixed stuck PR publication after GitHub denied push access. Older deliveries support operator-confirmed retries without advancing existing branches. [#952](https://github.com/tanaabased/openclaw-agent-system/pull/952)

## v0.10.0 - [November 21, 2026](https://github.com/tanaabased/openclaw-agent-system/releases/tag/v0.10.0)

### New Features

- Added `agent.pet` for a workspace pet sprite sheet separate from the agent avatar. [#758](https://github.com/tanaabased/openclaw-agent-system/pull/758)
- Added `automations[].display-name` and `group` to label and organize jobs and their persistent chats. [#543](https://github.com/tanaabased/openclaw-agent-system/pull/543) [#547](https://github.com/tanaabased/openclaw-agent-system/pull/547)
- Added `count` and `until` to end recurring standalone Codex schedules after a chosen number of occurrences or at a deadline. [#752](https://github.com/tanaabased/openclaw-agent-system/pull/752)
- Added `github.issue-pickup` to select and self-assign eligible issues on a schedule in Codex and OpenClaw. [#559](https://github.com/tanaabased/openclaw-agent-system/pull/559) [#595](https://github.com/tanaabased/openclaw-agent-system/pull/595)
- Added `github.routing` rules for automated assignments and pickup by repository, workflow, installation, or swarm. [#596](https://github.com/tanaabased/openclaw-agent-system/pull/596) [#598](https://github.com/tanaabased/openclaw-agent-system/pull/598) [#600](https://github.com/tanaabased/openclaw-agent-system/pull/600) [#609](https://github.com/tanaabased/openclaw-agent-system/pull/609) [#613](https://github.com/tanaabased/openclaw-agent-system/pull/613)
- Added label patterns, exclusions, issue types, milestones, and scoped limits to issue pickup across repositories and namespaces. [#541](https://github.com/tanaabased/openclaw-agent-system/pull/541) [#624](https://github.com/tanaabased/openclaw-agent-system/pull/624) [#655](https://github.com/tanaabased/openclaw-agent-system/pull/655) [#718](https://github.com/tanaabased/openclaw-agent-system/pull/718) [#719](https://github.com/tanaabased/openclaw-agent-system/pull/719) [#720](https://github.com/tanaabased/openclaw-agent-system/pull/720)
- Added `loadManifest` from `@tanaab/openclaw-agent-system/manifest` for Node.js and TypeScript consumers. [#738](https://github.com/tanaabased/openclaw-agent-system/pull/738)
- Added model and effort selection for automations, including built-in GitHub jobs and existing managed Codex chats. [#560](https://github.com/tanaabased/openclaw-agent-system/pull/560) [#647](https://github.com/tanaabased/openclaw-agent-system/pull/647)
- Added reusable YAML anchors and merges in workspace manifests, overlays, and included configuration. [#745](https://github.com/tanaabased/openclaw-agent-system/pull/745)
- Added structured report cards for OpenClaw command automations reporting to a saved chat. [#582](https://github.com/tanaabased/openclaw-agent-system/pull/582) [#617](https://github.com/tanaabased/openclaw-agent-system/pull/617) [#626](https://github.com/tanaabased/openclaw-agent-system/pull/626)
- Extended `$agent-system-task-launch` to continue a same-repository PR on its existing branch. [#521](https://github.com/tanaabased/openclaw-agent-system/pull/521)
- Extended `$agent-system-task-retirement` to clean up an explicitly selected unmanaged native chat. [#523](https://github.com/tanaabased/openclaw-agent-system/pull/523)

### Improvements

- Allowed authorized GitHub replies independent of task ownership, including inline replies to individual comments in a grouped review. [#686](https://github.com/tanaabased/openclaw-agent-system/pull/686) [#733](https://github.com/tanaabased/openclaw-agent-system/pull/733)
- Allowed same-agent Install and Doctor calls during authorized OpenClaw automation runs and from managed worktrees. [#570](https://github.com/tanaabased/openclaw-agent-system/pull/570) [#607](https://github.com/tanaabased/openclaw-agent-system/pull/607)
- Changed `$agent-system-task-implementation` to default to local work and publish a PR only when that scope is requested for direct use. [#684](https://github.com/tanaabased/openclaw-agent-system/pull/684)
- Changed manual issue launches to start independent tasks immediately. Retrying the same launch recovers the original attempt. [#668](https://github.com/tanaabased/openclaw-agent-system/pull/668)
- Extended OpenClaw cold-install readiness to 90 seconds and clarified session creation failures. [#571](https://github.com/tanaabased/openclaw-agent-system/pull/571)
- Identified whether OpenClaw helper subprocesses failed to bind the agent or to load credentials. [#735](https://github.com/tanaabased/openclaw-agent-system/pull/735)
- Included issue pickup in notification reset and identified the schedule still awaiting restoration after an interruption. [#640](https://github.com/tanaabased/openclaw-agent-system/pull/640) [#779](https://github.com/tanaabased/openclaw-agent-system/pull/779)
- Kept planning, feedback, and post-PR discussion in the native issue chat. Task updates can publish without a saved assessment. [#645](https://github.com/tanaabased/openclaw-agent-system/pull/645) [#646](https://github.com/tanaabased/openclaw-agent-system/pull/646) [#649](https://github.com/tanaabased/openclaw-agent-system/pull/649) [#690](https://github.com/tanaabased/openclaw-agent-system/pull/690)
- Made Doctor identify affected jobs by scheduler name, distinguish repairs from run failures, and omit routine pickup outcomes. [#574](https://github.com/tanaabased/openclaw-agent-system/pull/574) [#709](https://github.com/tanaabased/openclaw-agent-system/pull/709) [#746](https://github.com/tanaabased/openclaw-agent-system/pull/746) [#750](https://github.com/tanaabased/openclaw-agent-system/pull/750) [#753](https://github.com/tanaabased/openclaw-agent-system/pull/753) [#781](https://github.com/tanaabased/openclaw-agent-system/pull/781)
- Made healthy issue chats usable even when another task record needs repair. [#690](https://github.com/tanaabased/openclaw-agent-system/pull/690)
- Made manual OpenClaw intake discover eligible assignments during refresh. [#732](https://github.com/tanaabased/openclaw-agent-system/pull/732)
- Preserved command output in native run history and used the selected model to format persistent-chat reports in OpenClaw and hosted Codex. [#558](https://github.com/tanaabased/openclaw-agent-system/pull/558) [#582](https://github.com/tanaabased/openclaw-agent-system/pull/582) [#590](https://github.com/tanaabased/openclaw-agent-system/pull/590) [#593](https://github.com/tanaabased/openclaw-agent-system/pull/593)
- Reduced the instruction text stored in automation requests while keeping full run instructions available at execution. [#736](https://github.com/tanaabased/openclaw-agent-system/pull/736)
- Reported storage pressure before new admissions can crowd out ongoing work and reclaimed retired task history. [#569](https://github.com/tanaabased/openclaw-agent-system/pull/569)
- Standardized blockquoted card headings, linked mentions in local replies, and preserved long task cards and their display order. [#708](https://github.com/tanaabased/openclaw-agent-system/pull/708) [#714](https://github.com/tanaabased/openclaw-agent-system/pull/714) [#722](https://github.com/tanaabased/openclaw-agent-system/pull/722) [#788](https://github.com/tanaabased/openclaw-agent-system/issues/788)

### Bug Fixes

- Fixed backup restore to publish the workspace and its captured database together, preventing partially restored destinations. [#779](https://github.com/tanaabased/openclaw-agent-system/pull/779)
- Fixed closed issues, stale retirement blockers, and ended helpers holding up cleanup or intake capacity. [#594](https://github.com/tanaabased/openclaw-agent-system/pull/594) [#682](https://github.com/tanaabased/openclaw-agent-system/pull/682) [#766](https://github.com/tanaabased/openclaw-agent-system/pull/766) [#778](https://github.com/tanaabased/openclaw-agent-system/pull/778)
- Fixed Codex automation recovery after native job deletion, migration leftovers, reused job IDs, and sidebar group changes. [#547](https://github.com/tanaabased/openclaw-agent-system/pull/547) [#587](https://github.com/tanaabased/openclaw-agent-system/pull/587) [#760](https://github.com/tanaabased/openclaw-agent-system/pull/760) [#762](https://github.com/tanaabased/openclaw-agent-system/pull/762) [#764](https://github.com/tanaabased/openclaw-agent-system/pull/764)
- Fixed Codex automation settings updates getting stuck and isolated pending intake work by automation. [#560](https://github.com/tanaabased/openclaw-agent-system/pull/560) [#562](https://github.com/tanaabased/openclaw-agent-system/pull/562) [#563](https://github.com/tanaabased/openclaw-agent-system/pull/563)
- Fixed failed issue-chat creation and interrupted handoffs so retries can recover work in both runtimes. [#571](https://github.com/tanaabased/openclaw-agent-system/pull/571) [#680](https://github.com/tanaabased/openclaw-agent-system/pull/680) [#703](https://github.com/tanaabased/openclaw-agent-system/pull/703) [#768](https://github.com/tanaabased/openclaw-agent-system/pull/768)
- Fixed GitHub feedback attribution across native submissions and removed internal publication markers from incoming feedback. [#717](https://github.com/tanaabased/openclaw-agent-system/pull/717) [#734](https://github.com/tanaabased/openclaw-agent-system/pull/734) [#744](https://github.com/tanaabased/openclaw-agent-system/pull/744)
- Fixed idle Codex chats losing task access or holding capacity after a handoff. [#571](https://github.com/tanaabased/openclaw-agent-system/pull/571)
- Fixed issue-chat titles losing uppercase, duplicating prefixes, or rejecting punctuation. [#540](https://github.com/tanaabased/openclaw-agent-system/pull/540) [#546](https://github.com/tanaabased/openclaw-agent-system/pull/546) [#553](https://github.com/tanaabased/openclaw-agent-system/pull/553)
- Fixed OpenClaw command jobs failing after runner timezone drift and isolated safety-disabled jobs during reconciliation. [#779](https://github.com/tanaabased/openclaw-agent-system/pull/779) [#780](https://github.com/tanaabased/openclaw-agent-system/pull/780) [#781](https://github.com/tanaabased/openclaw-agent-system/pull/781)
- Fixed ordinary chats showing managed-task errors and verified OpenClaw issue worktrees failing shell preflight. [#725](https://github.com/tanaabased/openclaw-agent-system/pull/725) [#787](https://github.com/tanaabased/openclaw-agent-system/pull/787)
- Fixed PR announcement recovery and stopped showing a pending announcement before publication had started. [#608](https://github.com/tanaabased/openclaw-agent-system/pull/608) [#629](https://github.com/tanaabased/openclaw-agent-system/pull/629) [#690](https://github.com/tanaabased/openclaw-agent-system/pull/690) [#770](https://github.com/tanaabased/openclaw-agent-system/pull/770)
- Preserved open tasks after unassignment and kept independent issue operations moving during retries. [#606](https://github.com/tanaabased/openclaw-agent-system/pull/606) [#610](https://github.com/tanaabased/openclaw-agent-system/pull/610) [#680](https://github.com/tanaabased/openclaw-agent-system/pull/680)

### Deprecations

- Removed support for the old managed task and reply records. Existing installations with those records require a clean start. [#690](https://github.com/tanaabased/openclaw-agent-system/pull/690)
- Replaced `github.allowed-repository-owners` with ordered `github.routing` rules. Update existing manifests before Install. [#596](https://github.com/tanaabased/openclaw-agent-system/pull/596)

### Notes

- Added `overrides.codex.environment` for manifest consumers. The standalone Codex scheduler reports unsupported environment selections. [#740](https://github.com/tanaabased/openclaw-agent-system/pull/740)
- Changed Codex binding to use workspace-owned guidance for account-default setup. [16e768b](https://github.com/tanaabased/openclaw-agent-system/commit/16e768bc7f3127af66fdc3e7d9a2ab3488af3e75)
- Changed prompt automations to inherit the configured `models.default`. Review the effective model and effort before Install. [#560](https://github.com/tanaabased/openclaw-agent-system/pull/560)
- Changed standalone Codex to apply automation updates directly. Creating a finite or timezone-qualified schedule still opens a review card. [#562](https://github.com/tanaabased/openclaw-agent-system/pull/562) [#752](https://github.com/tanaabased/openclaw-agent-system/pull/752)
- Made ClawHub publication best effort so a registry failure can no longer fail the release workflow. [#518](https://github.com/tanaabased/openclaw-agent-system/issues/518)
- Raised the minimum OpenClaw version and the OpenClaw-hosted Codex plugin prerequisite to `2026.11.6`. [#784](https://github.com/tanaabased/openclaw-agent-system/pull/784)

## v0.9.2 - [October 28, 2026](https://github.com/tanaabased/openclaw-agent-system/releases/tag/v0.9.2)

- Changed the smaller ClawHub fallback archive to upload directly instead of using forced staging. [#518](https://github.com/tanaabased/openclaw-agent-system/issues/518)
- Fixed standalone Codex to honor the shared global `cleanup.graceMinutes` setting instead of a fixed 60-minute grace. [#522](https://github.com/tanaabased/openclaw-agent-system/issues/522)

## v0.9.1 - [October 28, 2026](https://github.com/tanaabased/openclaw-agent-system/releases/tag/v0.9.1)

### Compatibility

- Changed standalone Codex cleanup to a fixed 60-minute grace period. [#519](https://github.com/tanaabased/openclaw-agent-system/pull/519)
- Moved OpenClaw cleanup grace to `plugins.entries.agent-system.config.cleanup.graceMinutes`; removed global `config.yaml`. [#519](https://github.com/tanaabased/openclaw-agent-system/pull/519)

### New Features

- Added explicit fresh managed issue tasks and same-repository PR adoption in Codex and OpenClaw. [#517](https://github.com/tanaabased/openclaw-agent-system/pull/517)
- Added managed-task PR rebinding while preserving local work and the existing PR. [#517](https://github.com/tanaabased/openclaw-agent-system/pull/517)
- Added replacement recovery for stranded tasks, preserving predecessor chats, checkouts, and assessments. [#517](https://github.com/tanaabased/openclaw-agent-system/pull/517)

### Improvements

- Added retained routing skill and guidance details to private assessment cards. [#514](https://github.com/tanaabased/openclaw-agent-system/pull/514)
- Made `github.schema-version` optional, defaulting workflow declarations to `3`. [#513](https://github.com/tanaabased/openclaw-agent-system/pull/513)

### Developer Notes

- Added `--debug` fixture-cleanup diagnostics on stderr while preserving JSON output. [#515](https://github.com/tanaabased/openclaw-agent-system/pull/515)
- Added conditional ClawHub publication fallback excluding generated source maps. [#520](https://github.com/tanaabased/openclaw-agent-system/pull/520)

## v0.9.0 - [October 27, 2026](https://github.com/tanaabased/openclaw-agent-system/releases/tag/v0.9.0)

### Compatibility

- Changed the default `github.issue-assignment.mode` to `auto`; select `plan` to assess without automatic implementation. [#386](https://github.com/tanaabased/openclaw-agent-system/pull/386)
- Raised the minimum OpenClaw version and shared `@openclaw/codex` prerequisite to `2026.10.6`. [#474](https://github.com/tanaabased/openclaw-agent-system/pull/474)
- Removed legacy notification-state decoding and repair; pre-reset history requires the documented reset path before upgrading. [#436](https://github.com/tanaabased/openclaw-agent-system/pull/436)
- Renamed task and reply skills; explicit old skill IDs have no aliases. See [Upgrading](./UPGRADING.md#skill-names). [#498](https://github.com/tanaabased/openclaw-agent-system/pull/498)
- Replaced V1/V2 GitHub workflow configuration with `github.schema-version: 3`; removed legacy tools and migration commands. [#328](https://github.com/tanaabased/openclaw-agent-system/pull/328) [#443](https://github.com/tanaabased/openclaw-agent-system/pull/443)
- Reserved `github.review-request` configuration without independent review execution; supported issue workflows remain available. [#334](https://github.com/tanaabased/openclaw-agent-system/pull/334) [#437](https://github.com/tanaabased/openclaw-agent-system/pull/437)
- Updated supported Node.js versions to `>=24.22.1 <25 || >=26.12.1`. [#474](https://github.com/tanaabased/openclaw-agent-system/pull/474)

### New Features

- Added `agent.local.yaml` overlays for machine-local workspace configuration. [#288](https://github.com/tanaabased/openclaw-agent-system/pull/288)
- Added `agent.yaml` automations with native OpenClaw scheduling and app-assisted Codex prompt scheduling. [#194](https://github.com/tanaabased/openclaw-agent-system/issues/194) [#195](https://github.com/tanaabased/openclaw-agent-system/issues/195) [#196](https://github.com/tanaabased/openclaw-agent-system/issues/196)
- Added direct issue assessment, implementation, and GitHub replies through the active agent's configured task skills. [#438](https://github.com/tanaabased/openclaw-agent-system/pull/438) [#450](https://github.com/tanaabased/openclaw-agent-system/pull/450) [#455](https://github.com/tanaabased/openclaw-agent-system/pull/455)
- Added manual task launch without assignment or schedule activation, plus explicit managed-task retirement. [#464](https://github.com/tanaabased/openclaw-agent-system/pull/464) [#433](https://github.com/tanaabased/openclaw-agent-system/pull/433)
- Added `models.routing` skill and guidance customization for initial model selection in OpenClaw and Codex. [#478](https://github.com/tanaabased/openclaw-agent-system/issues/478)
- Added named, persistent automation conversations in OpenClaw and Codex. [#229](https://github.com/tanaabased/openclaw-agent-system/issues/229)
- Added native Codex hook approval support, including optional execution approval for recognized Agent System runtime calls. [#472](https://github.com/tanaabased/openclaw-agent-system/pull/472) [#474](https://github.com/tanaabased/openclaw-agent-system/pull/474)
- Added `openclaw agent-system automations` commands to inspect, sync, run, and read native job history. [#197](https://github.com/tanaabased/openclaw-agent-system/issues/197)
- Added `openclaw agent-system backup prune` and conservative cleanup of incomplete owned backup artifacts. [#198](https://github.com/tanaabased/openclaw-agent-system/issues/198) [#338](https://github.com/tanaabased/openclaw-agent-system/pull/338)
- Added Plan, Work, and Auto issue workflows in OpenClaw and Codex, with approved issue and linked-PR feedback. [#305](https://github.com/tanaabased/openclaw-agent-system/pull/305) [#327](https://github.com/tanaabased/openclaw-agent-system/pull/327) [#335](https://github.com/tanaabased/openclaw-agent-system/pull/335) [#341](https://github.com/tanaabased/openclaw-agent-system/pull/341) [#437](https://github.com/tanaabased/openclaw-agent-system/pull/437)
- Added portable repository checkout locations through `git.worktrees.repositories.working-directory`. [#248](https://github.com/tanaabased/openclaw-agent-system/issues/248)
- Added recoverable notification reset and optional purge, with explicit local scope and preserved GitHub issues and assignments. [#420](https://github.com/tanaabased/openclaw-agent-system/pull/420) [#430](https://github.com/tanaabased/openclaw-agent-system/pull/430)

### Improvements

- Aligned CLI status, progress, and failure presentation while keeping diagnostics on stderr and JSON results intact. [#230](https://github.com/tanaabased/openclaw-agent-system/pull/230) [#243](https://github.com/tanaabased/openclaw-agent-system/pull/243) [#492](https://github.com/tanaabased/openclaw-agent-system/pull/492)
- Applied live workflow policy to retained tasks and continued authorized implementation without another routine stage approval. [#371](https://github.com/tanaabased/openclaw-agent-system/pull/371) [#410](https://github.com/tanaabased/openclaw-agent-system/pull/410)
- Bound working journal size by expiring historical detail while preserving unfinished work and duplicate-prevention records. [#497](https://github.com/tanaabased/openclaw-agent-system/pull/497)
- Enabled managed-agent collaboration by default while retaining operator grants. [#220](https://github.com/tanaabased/openclaw-agent-system/issues/220) [#231](https://github.com/tanaabased/openclaw-agent-system/issues/231)
- Hardened manifest include reads and terminated credential-helper descendants on timeout. [#498](https://github.com/tanaabased/openclaw-agent-system/pull/498)
- Improved Install diagnostics for partial progress, Gateway failures, and enrollment readiness. [#231](https://github.com/tanaabased/openclaw-agent-system/issues/231) [#442](https://github.com/tanaabased/openclaw-agent-system/pull/442) [#458](https://github.com/tanaabased/openclaw-agent-system/pull/458) [#482](https://github.com/tanaabased/openclaw-agent-system/pull/482)
- Kept complete assessments in task chats and published concise issue summaries and PR announcements. [#354](https://github.com/tanaabased/openclaw-agent-system/pull/354) [#353](https://github.com/tanaabased/openclaw-agent-system/pull/353) [#401](https://github.com/tanaabased/openclaw-agent-system/pull/401)
- Limited shared `@openclaw/codex` installation requirements to agents using the Codex runtime. [#214](https://github.com/tanaabased/openclaw-agent-system/issues/214) [#217](https://github.com/tanaabased/openclaw-agent-system/issues/217)
- Preserved installation identities across reinstalls; kept assignment claim election inactive. [#408](https://github.com/tanaabased/openclaw-agent-system/pull/408)
- Prevented managed GitHub commands from removing the active agent's own issue assignment. [#387](https://github.com/tanaabased/openclaw-agent-system/pull/387)
- Retired undeclared automation ownership after verified native job deletion, without silently recreating retired IDs. [#490](https://github.com/tanaabased/openclaw-agent-system/pull/490)
- Rewired notification commands to inspect saved workflow state and request native automation runs. [#326](https://github.com/tanaabased/openclaw-agent-system/issues/326)
- Supported stable GoG versions `>=0.42.0 <1.0.0` while retaining the reviewed command and flag surface. [#197](https://github.com/tanaabased/openclaw-agent-system/issues/197)

### Bug Fixes

- Fixed authorized revisions after completed implementation and preserved operator-selected task models. [#502](https://github.com/tanaabased/openclaw-agent-system/pull/502) [#463](https://github.com/tanaabased/openclaw-agent-system/pull/463)
- Fixed backup pruning depending on current workspace inputs or full restore verification. [#496](https://github.com/tanaabased/openclaw-agent-system/pull/496) [#498](https://github.com/tanaabased/openclaw-agent-system/pull/498)
- Fixed Codex intake and managed handoffs retaining obsolete Node.js executable paths after host upgrades. [#504](https://github.com/tanaabased/openclaw-agent-system/pull/504)
- Fixed Codex session hooks failing when the plugin path contains spaces.
- Fixed compromised private-state locks crashing the Gateway. [#234](https://github.com/tanaabased/openclaw-agent-system/pull/234)
- Fixed denied assignments blocking unrelated intake and kept summary-only refusals separate from implementation. [#435](https://github.com/tanaabased/openclaw-agent-system/pull/435) [#457](https://github.com/tanaabased/openclaw-agent-system/pull/457)
- Fixed implicit model fallback inheritance while preserving configured fallback lists. [#222](https://github.com/tanaabased/openclaw-agent-system/issues/222)
- Fixed OpenClaw PR delivery when reviewer identities were not cached. [#443](https://github.com/tanaabased/openclaw-agent-system/pull/443)
- Fixed retirement blocked by unavailable OpenClaw sessions or closed-issue checkout changes, retaining native preservation checks. [#414](https://github.com/tanaabased/openclaw-agent-system/pull/414) [#484](https://github.com/tanaabased/openclaw-agent-system/pull/484)
- Fixed safe validation explanations being replaced by generic tool rejection messages. [#15](https://github.com/tanaabased/openclaw-agent-system/issues/15)
- Fixed stepped cron day constraints being lost during OpenClaw schedule projection. [#498](https://github.com/tanaabased/openclaw-agent-system/pull/498)
- Isolated new assignment branches from previous attempts and recovered uncertain delivery through retained receipts. [#462](https://github.com/tanaabased/openclaw-agent-system/pull/462) [#412](https://github.com/tanaabased/openclaw-agent-system/pull/412)
- Rejected incomplete assessment source data before recording a result. [#470](https://github.com/tanaabased/openclaw-agent-system/pull/470)
- Rejected unsupported notification retirement waits and timeouts above `2147483` seconds before polling or timer overflow. [#328](https://github.com/tanaabased/openclaw-agent-system/pull/328)

### Developer Notes

- Added recorded CLI responses and provenance checks for deterministic mock-model fixtures. [#199](https://github.com/tanaabased/openclaw-agent-system/issues/199)
- Separated unit, component, OS, static, and opt-in stress checks; added `bun run validate` for the ordinary validation suite. [#445](https://github.com/tanaabased/openclaw-agent-system/pull/445) [#498](https://github.com/tanaabased/openclaw-agent-system/pull/498)

## v0.8.0 - [September 29, 2026](https://github.com/tanaabased/openclaw-agent-system/releases/tag/v0.8.0)

### New Features

- Added `openclaw agent-system backup restore` command to restore verified backups into a fresh directory. [#175](https://github.com/tanaabased/openclaw-agent-system/issues/175)
- Added `openclaw agent-system backup` commands to create and verify private per-agent workspace archives. [#173](https://github.com/tanaabased/openclaw-agent-system/issues/173)

### Improvements

- Added [`agent-system-google-cli`](./skills/google-cli/SKILL.md) skill for an agent's managed Google operations. [#172](https://github.com/tanaabased/openclaw-agent-system/issues/172)
- Added [`agent_system_github_task_pr`](https://github.com/tanaabased/openclaw-agent-system/blob/v0.8.0/channels/github/ADVANCED.md#agent_system_github_task_pr) tool for issue-owned PR publication and follow-up handoff. [#180](https://github.com/tanaabased/openclaw-agent-system/issues/180)
- Added [`agent_system_google`](./tools/google/README.md#agent_system_google) tool with verified per-agent OAuth and an encrypted keyring. [#172](https://github.com/tanaabased/openclaw-agent-system/issues/172)
- Added [`setup-agent`](./MANIFEST.md#setup) configuration for agent-bound setup, with deprecated `setup` fallback. [#172](https://github.com/tanaabased/openclaw-agent-system/issues/172)
- Added [`setup-host`](./MANIFEST.md#setup) configuration for dependencies needed before agent reconciliation. [#172](https://github.com/tanaabased/openclaw-agent-system/issues/172)
- Added `--skip-setup-host` and `--skip-setup-agent` install options to control install setup phases independently. [#188](https://github.com/tanaabased/openclaw-agent-system/issues/188)
- Added contextual [`gog`](./tools/google/README.md#gog-and-agent_system_gog) shim and strict `AGENT_SYSTEM_GOG` launcher. [#172](https://github.com/tanaabased/openclaw-agent-system/issues/172)
- Added local YAML file references for `setup-host` and `setup-agent` declarations. [#168](https://github.com/tanaabased/openclaw-agent-system/issues/168)
- Added the agent's compacted OpenClaw database snapshot to backups, with explicit absent and omitted coverage. [#174](https://github.com/tanaabased/openclaw-agent-system/issues/174)
- Aligned public pull request handoff cards with their private session presentation. [#191](https://github.com/tanaabased/openclaw-agent-system/pull/191)
- Assigned delivery PRs to the admitted assigning actor by default, with configurable assignees and review requests. [#169](https://github.com/tanaabased/openclaw-agent-system/issues/169)
- Raised the default setup command timeout from five to ten minutes. [#172](https://github.com/tanaabased/openclaw-agent-system/issues/172)

### Bug Fixes

- Fixed completed task PR handoffs still reporting a pending `handoffStatus`. [#187](https://github.com/tanaabased/openclaw-agent-system/issues/187)
- Fixed existing agent-owned task PRs failing to establish their issue conversation handoff. [#183](https://github.com/tanaabased/openclaw-agent-system/issues/183)
- Fixed local Codex plugin reinstalls by updating `@tanaab/codex-tools` to `1.0.3`. [codex-tools#39](https://github.com/tanaabased/codex-tools/pull/39)
- Fixed pull request review history pagination output during delivery checks. [#186](https://github.com/tanaabased/openclaw-agent-system/pull/186)
- Reported missing tool executables consistently in Doctor and tool execution. [#170](https://github.com/tanaabased/openclaw-agent-system/issues/170)

## v0.7.0 - [September 26, 2026](https://github.com/tanaabased/openclaw-agent-system/releases/tag/v0.7.0)

### Compatibility

- Raised the minimum OpenClaw version to `2026.9.5`; built and tested against `2026.9.6`. [#132](https://github.com/tanaabased/openclaw-agent-system/issues/132) [#134](https://github.com/tanaabased/openclaw-agent-system/pull/134) [#164](https://github.com/tanaabased/openclaw-agent-system/pull/164)

### New Features

- Added a standalone Codex plugin with explicit workspace binding, shared skills, and trusted context refresh. [#138](https://github.com/tanaabased/openclaw-agent-system/issues/138) [#139](https://github.com/tanaabased/openclaw-agent-system/issues/139) [#145](https://github.com/tanaabased/openclaw-agent-system/pull/145) [#149](https://github.com/tanaabased/openclaw-agent-system/pull/149)
- Added agent-bound `setup` steps with runtime filters, install confirmation, and check-only Doctor findings. [#64](https://github.com/tanaabased/openclaw-agent-system/issues/64) [#137](https://github.com/tanaabased/openclaw-agent-system/pull/137)
- Added chat-approved Install and Doctor tools with single-use consent bound to the active workspace and manifest. [#143](https://github.com/tanaabased/openclaw-agent-system/issues/143) [#144](https://github.com/tanaabased/openclaw-agent-system/pull/144)
- Added manifest-managed memory search providers, agent-bound secret references, and readiness diagnostics. [#106](https://github.com/tanaabased/openclaw-agent-system/issues/106) [#107](https://github.com/tanaabased/openclaw-agent-system/pull/107)
- Added per-agent GitHub issue-work limits with durable queueing and visible capacity. [#117](https://github.com/tanaabased/openclaw-agent-system/issues/117) [#136](https://github.com/tanaabased/openclaw-agent-system/pull/136)
- Added runtime-aware Doctor and Install skills for OpenClaw lifecycle management and standalone Codex setup. [#140](https://github.com/tanaabased/openclaw-agent-system/issues/140) [#141](https://github.com/tanaabased/openclaw-agent-system/issues/141) [#155](https://github.com/tanaabased/openclaw-agent-system/pull/155) [#156](https://github.com/tanaabased/openclaw-agent-system/pull/156)
- Added shared model and effort routing for OpenClaw and Codex, preserving overrides and reporting unresolved selections. [#142](https://github.com/tanaabased/openclaw-agent-system/issues/142) [#158](https://github.com/tanaabased/openclaw-agent-system/issues/158) [#157](https://github.com/tanaabased/openclaw-agent-system/pull/157) [#160](https://github.com/tanaabased/openclaw-agent-system/pull/160)
- Allowed self-assignment when the agent's verified GitHub identity is explicitly approved. [#125](https://github.com/tanaabased/openclaw-agent-system/issues/125) [#129](https://github.com/tanaabased/openclaw-agent-system/pull/129)

### Bug Fixes

- Allowed action references, scoped packages, and GitHub mentions in publications; surfaced publication failures privately. [#126](https://github.com/tanaabased/openclaw-agent-system/issues/126) [#130](https://github.com/tanaabased/openclaw-agent-system/pull/130)
- Allowed bare `git` and `gh` shims to use host executables outside agent scope while keeping managed launchers bound. [#148](https://github.com/tanaabased/openclaw-agent-system/issues/148) [#150](https://github.com/tanaabased/openclaw-agent-system/pull/150)
- Allowed setup to clone into missing declared local repository paths using the agent's Git/GitHub identity. [#161](https://github.com/tanaabased/openclaw-agent-system/issues/161) [#162](https://github.com/tanaabased/openclaw-agent-system/pull/162)
- Fixed Codex setup timeouts and cancellation when a parent exits while descendants still hold output pipes open. [#140](https://github.com/tanaabased/openclaw-agent-system/issues/140) [#159](https://github.com/tanaabased/openclaw-agent-system/pull/159)
- Fixed Doctor rejecting available models when OpenClaw omits the `missing` flag. [#120](https://github.com/tanaabased/openclaw-agent-system/issues/120) [#121](https://github.com/tanaabased/openclaw-agent-system/pull/121)
- Fixed linked-install memory credentials on OpenClaw `2026.9.5` by using the discovered plugin root and matching SDK. [#132](https://github.com/tanaabased/openclaw-agent-system/issues/132) [#134](https://github.com/tanaabased/openclaw-agent-system/pull/134)
- Fixed source-linked memory secret resolution and prevented unrelated embedding probes from reporting readiness. [#108](https://github.com/tanaabased/openclaw-agent-system/issues/108) [#109](https://github.com/tanaabased/openclaw-agent-system/pull/109)
- Fixed standalone Codex skills to use native Git and GitHub commands without advertising OpenClaw-only capabilities. [#139](https://github.com/tanaabased/openclaw-agent-system/issues/139) [#153](https://github.com/tanaabased/openclaw-agent-system/pull/153)
- Made pull-request card references clickable and kept GitHub item links repository-explicit. [#123](https://github.com/tanaabased/openclaw-agent-system/issues/123) [#127](https://github.com/tanaabased/openclaw-agent-system/pull/127)
- Preserved Codex PATH baselines across installs; added `--rebuild-codex-path` for explicit replacement. [#151](https://github.com/tanaabased/openclaw-agent-system/issues/151) [#152](https://github.com/tanaabased/openclaw-agent-system/pull/152)

### Improvements

- Added `status` as an alias for `openclaw agent-system doctor`. [#111](https://github.com/tanaabased/openclaw-agent-system/issues/111) [#114](https://github.com/tanaabased/openclaw-agent-system/pull/114)
- Exposed managed launchers through child-scoped `AGENT_SYSTEM_GIT` and `AGENT_SYSTEM_GH` bindings. [#147](https://github.com/tanaabased/openclaw-agent-system/issues/147) [#154](https://github.com/tanaabased/openclaw-agent-system/pull/154)
- Named new issue branches from public issue numbers and bounded titles while preserving worktree recovery. [#110](https://github.com/tanaabased/openclaw-agent-system/issues/110) [#115](https://github.com/tanaabased/openclaw-agent-system/pull/115)
- Raised Doctor and Install skill tool-call budgets to ten minutes for OpenClaw-hosted Codex. [#167](https://github.com/tanaabased/openclaw-agent-system/pull/167)
- Raised incoming GitHub comments to 8,000 characters by default, configurable through `githubNotifications.maxCommentCharacters`. [#124](https://github.com/tanaabased/openclaw-agent-system/issues/124) [#128](https://github.com/tanaabased/openclaw-agent-system/pull/128)
- Split CLI, manifest, global configuration, Codex, and GitHub channel references into focused guides. [#159](https://github.com/tanaabased/openclaw-agent-system/pull/159)
- Tightened Work guidance to require justified changes and avoid redundant documentation and tests. [#112](https://github.com/tanaabased/openclaw-agent-system/issues/112) [#113](https://github.com/tanaabased/openclaw-agent-system/pull/113)

### Developer Notes

- Added `bun run sync` to reconcile source dependencies, rebuild, and verify the memory secret provider. [#122](https://github.com/tanaabased/openclaw-agent-system/issues/122) [#131](https://github.com/tanaabased/openclaw-agent-system/pull/131)
- Added bounded standalone Codex setup diagnostics under `RUNNER_DEBUG=1`. [#165](https://github.com/tanaabased/openclaw-agent-system/issues/165) [#166](https://github.com/tanaabased/openclaw-agent-system/pull/166)
- Migrated CI and releases to shared Tanaab actions with independent repository, npm, and ClawHub publishers. [#118](https://github.com/tanaabased/openclaw-agent-system/issues/118) [#119](https://github.com/tanaabased/openclaw-agent-system/pull/119)
- Pinned release preparation to the triggering commit across publication jobs. [#159](https://github.com/tanaabased/openclaw-agent-system/pull/159)

## v0.6.0 - [September 13, 2026](https://github.com/tanaabased/openclaw-agent-system/releases/tag/v0.6.0)

### New Features

- Added `operator-owner` access for approved GitHub actors, with optional session owner, color, and group setup. [#74](https://github.com/tanaabased/openclaw-agent-system/pull/74) [#81](https://github.com/tanaabased/openclaw-agent-system/issues/81) [#84](https://github.com/tanaabased/openclaw-agent-system/pull/84)
- Added complexity-based GitHub issue routing with saved model and effort selections and brief private selection notes. [#86](https://github.com/tanaabased/openclaw-agent-system/issues/86) [#92](https://github.com/tanaabased/openclaw-agent-system/pull/92)
- Added configurable in-memory 1Password caching with Gateway status and flush commands. [#88](https://github.com/tanaabased/openclaw-agent-system/issues/88)
- Added manifest model defaults and complexity tiers with installation and readiness checks. [#85](https://github.com/tanaabased/openclaw-agent-system/issues/85)
- Added per-agent GitHub identity for OpenClaw tools. [#67](https://github.com/tanaabased/openclaw-agent-system/issues/67)

### Improvements

- Distinguished 1Password and GitHub rate limits from authentication failures. [#87](https://github.com/tanaabased/openclaw-agent-system/issues/87) [#100](https://github.com/tanaabased/openclaw-agent-system/pull/100)
- Improved Doctor and Install with component-first tables, status-only color, wrapped text, and attention-first Doctor ordering. [#80](https://github.com/tanaabased/openclaw-agent-system/issues/80) [#83](https://github.com/tanaabased/openclaw-agent-system/pull/83)
- Improved OpenClaw discovery of the GitHub notification channel. [#70](https://github.com/tanaabased/openclaw-agent-system/pull/70)
- Moved Install notices below results with clearer severity and remediation. [#89](https://github.com/tanaabased/openclaw-agent-system/issues/89)
- Updated OpenClaw compatibility to 2026.9.2 or newer, with development on 2026.9.3. [#55](https://github.com/tanaabased/openclaw-agent-system/issues/55) [#67](https://github.com/tanaabased/openclaw-agent-system/issues/67)

### Bug Fixes

- Fixed busy GitHub issues blocking new assignments and independent issue execution. [#71](https://github.com/tanaabased/openclaw-agent-system/issues/71) [#73](https://github.com/tanaabased/openclaw-agent-system/pull/73)
- Fixed conversation-hook access diagnosis and install repair; required trusted prompt selection before Gateway turns. [#76](https://github.com/tanaabased/openclaw-agent-system/issues/76)
- Fixed first-turn model routing provenance and allowed permitted native fallbacks to continue work. [#102](https://github.com/tanaabased/openclaw-agent-system/issues/102)
- Fixed issue-routing permission checks, install repair, and prepared-assignment recovery. [#97](https://github.com/tanaabased/openclaw-agent-system/issues/97)
- Fixed managed GitHub worktrees to reuse configured SSH authentication. [#67](https://github.com/tanaabased/openclaw-agent-system/issues/67)
- Fixed missing manifest warnings in `notifications` commands without contaminating JSON output. [#105](https://github.com/tanaabased/openclaw-agent-system/pull/105)
- Fixed unfinished handoffs running for closed delivery pull requests; reopening resumes them. [#79](https://github.com/tanaabased/openclaw-agent-system/pull/79)
- Included manifest models in the agent selection allowlist without broadening other agents or global defaults. [#99](https://github.com/tanaabased/openclaw-agent-system/issues/99)
- Isolated GitHub reply turns per conversation and deferred acknowledgments until durable session recording. [#75](https://github.com/tanaabased/openclaw-agent-system/issues/75)
- Preserved unseen delivery pull-request comments and revision receipts across handoff retries. [#72](https://github.com/tanaabased/openclaw-agent-system/issues/72)
- Stopped Doctor from blocking on model authentication or runtime health; unavailable models still warn. [#93](https://github.com/tanaabased/openclaw-agent-system/issues/93)

## v0.5.3 - [August 27, 2026](https://github.com/tanaabased/openclaw-agent-system/releases/tag/v0.5.3)

### Bug Fixes

- Fixed approved GitHub issue and pull request comments to publish ordinary final responses instead of requiring `agent_system_github_reply`. [#62](https://github.com/tanaabased/openclaw-agent-system/pull/62)
- Fixed queued GitHub comments to publish up to two approved replies serially per polling reconciliation. [#62](https://github.com/tanaabased/openclaw-agent-system/pull/62)
- Fixed unsafe GitHub comment responses to publish a deterministic safe notice instead of being silently withheld. [#62](https://github.com/tanaabased/openclaw-agent-system/pull/62)

## v0.5.2 - [August 26, 2026](https://github.com/tanaabased/openclaw-agent-system/releases/tag/v0.5.2)

### New Features

- Added `agent-system-github-update` for publishing missing material progress from an issue's private session. [#58](https://github.com/tanaabased/openclaw-agent-system/pull/58)
- Added `guided` mode to prepare assignments and wait for explicit direction before implementation. [#58](https://github.com/tanaabased/openclaw-agent-system/pull/58)
- Added provider-verified `agent-system-github` retirement that archives inactive sessions and removes only clean managed worktrees. [#53](https://github.com/tanaabased/openclaw-agent-system/issues/53) [#56](https://github.com/tanaabased/openclaw-agent-system/pull/56)
- Added `pull-request-opened` handoffs that keep delivery pull requests in the issue-owned session and route replies to their exact source. [#57](https://github.com/tanaabased/openclaw-agent-system/pull/57)
- Added `work` mode delivery from assignment through planning, implementation, validation, push, and pull-request creation. [#48](https://github.com/tanaabased/openclaw-agent-system/pull/48)
- Updated `agent-system-github` replies with attributed cards, GitHub-flavored Markdown, and provider-verified commenter mentions. [#46](https://github.com/tanaabased/openclaw-agent-system/pull/46)

### Bug Fixes

- Fixed `agent-system-github` worktree recovery after verified GitHub repository renames. [#51](https://github.com/tanaabased/openclaw-agent-system/pull/51) [big-test-bucket#316](https://github.com/tanaabased/big-test-bucket/issues/316)
- Fixed `pull-request-opened` retries to preserve stable provider identity and completed handoffs. [#57](https://github.com/tanaabased/openclaw-agent-system/pull/57)
- Fixed `work` continuation to use trusted lifecycle state instead of model-authored headings. [#48](https://github.com/tanaabased/openclaw-agent-system/pull/48)

## v0.4.0 - [August 22, 2026](https://github.com/tanaabased/openclaw-agent-system/releases/tag/v0.4.0)

### New Features

- Added direct GitHub pull-request assignment intake with verified head metadata and logical retirement. [#34](https://github.com/tanaabased/openclaw-agent-system/pull/34)
- Added lifecycle-owned GitHub assignment intake with issue worktree preparation and neutral `prepared` checkpoints. [#17](https://github.com/tanaabased/openclaw-agent-system/pull/17) [#37](https://github.com/tanaabased/openclaw-agent-system/issues/37) [#42](https://github.com/tanaabased/openclaw-agent-system/pull/42)
- Added redacted `notifications status` and semantic `notifications wait` commands for durable intake inspection. [#42](https://github.com/tanaabased/openclaw-agent-system/pull/42)
- Added trusted issue-comment conversations with private session responses and reauthorized GitHub replies. [#37](https://github.com/tanaabased/openclaw-agent-system/issues/37) [#42](https://github.com/tanaabased/openclaw-agent-system/pull/42)
- Bound registered command-launcher descendants, including `git` and `gh`, to active OpenClaw and Codex agents with fail-closed admission. [#23](https://github.com/tanaabased/openclaw-agent-system/pull/23)

### Bug Fixes

- Fixed GitHub notification baselines, inbound status, and retirement without deleting managed worktrees. [#17](https://github.com/tanaabased/openclaw-agent-system/pull/17) [#19](https://github.com/tanaabased/openclaw-agent-system/pull/19) [#21](https://github.com/tanaabased/openclaw-agent-system/issues/21)
- Fixed managed Codex config to set `allow_login_shell = false` and warn when user-managed config omits it. [#25](https://github.com/tanaabased/openclaw-agent-system/pull/25)
- Fixed managed command launchers to preserve bounded redirected standard input. [#29](https://github.com/tanaabased/openclaw-agent-system/pull/29)
- Fixed notification CLI and lifecycle logging so one-shot JSON commands terminate with clean stdout. [#28](https://github.com/tanaabased/openclaw-agent-system/pull/28) [#42](https://github.com/tanaabased/openclaw-agent-system/pull/42)
- Fixed the Node 26 development baseline to compile against matching Node 26 type definitions. [#42](https://github.com/tanaabased/openclaw-agent-system/pull/42)

### Notes

- Consolidated Leia setup and diagnostics under `examples/.bin` and focused installed coverage on the issue lifecycle. [#42](https://github.com/tanaabased/openclaw-agent-system/pull/42)
- Reorganized GitHub channel source around lifecycle, intake, conversation, publication, provider, routing, state, and runtime owners. [#42](https://github.com/tanaabased/openclaw-agent-system/pull/42)
- Reorganized root source around `agent`, `api`, `core`, `credentials`, `environment`, `manifest`, and `paths` owners. [#42](https://github.com/tanaabased/openclaw-agent-system/pull/42)
- Split GitHub target design, presentation components, and shipped behavior across focused channel documentation. [#42](https://github.com/tanaabased/openclaw-agent-system/pull/42)
- Updated notification state to schema 4, separating intake state from conversation and publication receipts. [#37](https://github.com/tanaabased/openclaw-agent-system/issues/37) [#42](https://github.com/tanaabased/openclaw-agent-system/pull/42)

## v0.3.0 - [August 13, 2026](https://github.com/tanaabased/openclaw-agent-system/releases/tag/v0.3.0)

### New Features

- Added the `agent-system-github` channel for OpenClaw. [#7](https://github.com/tanaabased/openclaw-agent-system/pull/7)

## v0.2.3 - [August 12, 2026](https://github.com/tanaabased/openclaw-agent-system/releases/tag/v0.2.3)

### New Features

- Added default-deny `github.policy.releases` protection for GitHub CLI and REST release mutations. [#13](https://github.com/tanaabased/openclaw-agent-system/pull/13)
- Narrowed Git policy to deny force pushes and remote-ref deletion by default while allowing other recognized operations. [#13](https://github.com/tanaabased/openclaw-agent-system/pull/13)

### Notes

- Removed broad Git and GitHub risk categories in favor of controls for specific provider-authorization gaps. [#13](https://github.com/tanaabased/openclaw-agent-system/pull/13)

## v0.2.2 - [August 12, 2026](https://github.com/tanaabased/openclaw-agent-system/releases/tag/v0.2.2)

### New Features

- Allowed clean managed-worktree removal without enabling destructive Git deletion policy. [#12](https://github.com/tanaabased/openclaw-agent-system/pull/12)

### Bug Fixes

- Allowed trusted operator Git commands to run in manifest-declared local repositories while preserving native-tool containment. [#10](https://github.com/tanaabased/openclaw-agent-system/pull/10)
- Fixed manifest-derived tool access across both per-agent allowlists and blocked installs on explicit deny conflicts. [#9](https://github.com/tanaabased/openclaw-agent-system/pull/9)
- Updated policy denials to identify the controlling field and required operator change. [#12](https://github.com/tanaabased/openclaw-agent-system/pull/12)

### Notes

- Removed transport-dependent `ask` policy decisions in favor of explicit `allow` and `deny` settings with migration diagnostics. [#12](https://github.com/tanaabased/openclaw-agent-system/pull/12)

## v0.2.1 - [August 11, 2026](https://github.com/tanaabased/openclaw-agent-system/releases/tag/v0.2.1)

### New Features

- Added agent-command guardrails and `doctor` diagnostics for cross-agent identity and operator-surface exposure. [#6](https://github.com/tanaabased/openclaw-agent-system/pull/6)
- Updated managed worktrees to use one deterministic branch and path for each repository and work id. [#6](https://github.com/tanaabased/openclaw-agent-system/pull/6)

### Bug Fixes

- Fixed managed repositories to refresh remotes only when creating a worktree while leaving configured local repositories untouched. [#6](https://github.com/tanaabased/openclaw-agent-system/pull/6)

### Notes

- Added dedicated Leia scenarios for managed worktrees and agent-command security boundaries. [#6](https://github.com/tanaabased/openclaw-agent-system/pull/6)
- Refactored plugin startup into capability-owned Git and GitHub composition with focused unit tests. [#6](https://github.com/tanaabased/openclaw-agent-system/pull/6)

## v0.2.0 - [August 10, 2026](https://github.com/tanaabased/openclaw-agent-system/releases/tag/v0.2.0)

### New Features

- Added direct 1Password secret references for named environment values. [#5](https://github.com/tanaabased/openclaw-agent-system/pull/5)
- Added the Agent System-managed [`git`](./tools/git/README.md) tool. [#5](https://github.com/tanaabased/openclaw-agent-system/pull/5)

### Bug Fixes

- Fixed Git private-key path containment, packaged shim resolution, managed-worktree manifest discovery, and policy handling for hazardous commands and raw worktree mutations. [#5](https://github.com/tanaabased/openclaw-agent-system/pull/5)

### Notes

- Added a reusable packaged launcher for Agent System command shims. [#5](https://github.com/tanaabased/openclaw-agent-system/pull/5)

## v0.1.1 - [August 9, 2026](https://github.com/tanaabased/openclaw-agent-system/releases/tag/v0.1.1)

- Initial release delivery

## v0.1.0 - [August 9, 2026](https://github.com/tanaabased/openclaw-agent-system/releases/tag/v0.1.0)

- Initial payload delivery
