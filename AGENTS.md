# Agent System Agent Guidance

## Scope

- Keep the OpenClaw plugin entrypoint at `index.ts`; do not add a generic `src/` directory.
- Organize implementation owner-first. Keep agent identity and lifecycle in `agent/`, model-facing tool contracts and runtime in `api/`, cross-owner plugin composition in `core/`, credential storage in `credentials/`, environment resolution in `environment/`, manifest parsing and types in `manifest/`, and path projection in `paths/`. Keep one implementation file per OpenClaw subcommand in `cli/`, repository automation in `scripts/`, cross-owner function primitives in `utils/`, and flat behavior-focused specs in `test/`. Keep small owner scopes flat; add scoped `lib/` or `utils/` only when file density makes the distinction useful.
- Treat `tools/` and `channels/` as registry scopes: they contain only their named capability or provider folders, with shared code promoted to the nearest appropriate root owner rather than placed beside implementations.
- Keep every tool's model-input schema and optional manifest configuration schema as statically imported TypeScript in its owning tool folder. Keep every channel's static schema and runtime entry in its owning channel folder. Never load schema files, tools, or channels from manifest values, and do not create empty capability folders before their implementation exists.
- Keep `examples/` as general matrix-backed GitHub Actions-only Leia material and exclude it from published packages. Put shared Leia command helpers flat in `scripts/`, agent-facing guidance in `skills/`, and user-facing capability documentation beside its owning `tools/<capability>/` or `channels/<provider>/` implementation.
- Keep the Codex plugin thin: package the shared skills and their presentation assets, reuse the existing manifest and lifecycle owners, and do not create a parallel Codex runtime tree.

## Product boundary

- Treat Codex and OpenClaw as supported runtimes for shared Agent System capabilities. During issue authoring, assessment, implementation, and review, explicitly evaluate applicability to both even when an issue names only one. Record the intended behavior and verification for each applicable runtime, or a concrete reason a capability is runtime-specific; an omitted runtime is not an exclusion.
- Preserve equivalent functionality and shared setting semantics through shared owners and thin native adapters. Moving configuration to a runtime-native location must not silently remove another runtime's configurability, substitute a fixed default for its setting, or introduce independently maintained copies of a shared policy.
- Flag issue requirements that remove existing runtime parity or conflict with a shared capability before implementation. Resolve the scope with the operator instead of treating an explicit but conflicting acceptance criterion as sufficient product justification. Genuine runtime limitations remain explicit; parity does not authorize recreating host services or crossing the boundaries below.
- Treat `agent.yaml` as workspace-owned desired state, not global OpenClaw configuration, an agent biography, or a secret store.
- Treat `agent.yaml` as one shared desired-state document with deliberately runtime-owned projections. OpenClaw may reconcile the full Agent System lifecycle; standalone Codex may consume only explicitly supported portable fields through trusted thin adapters. A shared field never authorizes Codex to resolve OpenClaw credentials, mutate OpenClaw configuration, or recreate per-agent tool management.
- Passive manifest discovery may discover, validate, and cache only non-secret metadata; it must not resolve dotenv or 1Password values or mutate installed state. Bound turn-context hooks may inject retained workflow context, and execution hooks may supply opaque descendant authority through their existing owners. Explicit consumers resolve only what they need. Only `install` reconciles installation-owned configuration and enrollment; authorized runtime workflows maintain their own journals, sessions, and effect receipts.
- Do not inject the completed Agent System environment into generic OpenClaw, Codex, ACP, MCP, or third-party command tools. Agent System tools resolve declared values only after trusted agent binding; PATH projection is a separate limited capability.
- Use the configured profile shims for standalone Codex shell commands. Standalone workflow infrastructure owns its native host Git and GitHub clients. OpenClaw-hosted Codex uses OpenClaw's managed tools. Use supported host-native automations for workflows. Do not add duplicate schedulers, operator identities, lifecycle implementations, or MCP/per-tool automation wrappers that recreate OpenClaw's tool and credential management.
- Native chat owns investigation, planning, clarification, implementation, and continuation. Do not build a parallel conversation state machine. Missing progress records, assessment receipts, cards, or coordinator acknowledgments must not block otherwise authorized work.
- Reject new persistent workflow state or blocking gates unless they prevent a named wrong external action or resource loss that existing native/provider evidence cannot prevent. Preserve actual identity, authorization, destination, duplicate-effect, and resource protections. Repair unnecessary dependencies by removing them, not adding readiness handshakes, polling, or recovery journals. Apply the [workflow state constraints](./channels/github/AGENTS.md#workflow-state-and-progress) during implementation and review.
- Reuse the shared conditional transport for eligible product-owned GitHub REST reads; follow [GitHub conditional-read guidance](./channels/github/AGENTS.md#conditional-provider-reads) to preserve ETag revalidation, credential isolation, and fresh authorization.
- Treat trusted agent and workspace binding, working-directory containment, fixed executables and managed configuration, credential and signing control, managed-resource lifecycle, and authorization-before-credentials as non-configurable product invariants rather than manifest policy.
- Apply configurable tool policy before resolving credentials. Provider credentials, permissions, roles, and server-side protections are authoritative wherever they exist; Agent System policy fills specific, high-consequence capability gaps that relevant provider authorization surfaces do not consistently express.
- Treat model-facing `agent_system_*` tools as the direct agent-bound execution surface. Packaged managed launchers may also run registered Agent System command routes as Gateway-hosted descendants only when they redeem an opaque active-agent capability; reject agent selection on bound routes, and keep unbound explicit `tool` and all `credentials` routes operator-only.
- Treat preventing obvious cross-agent impersonation as a core product goal. Managed agents share an OS user, so provide practical agent-context and workspace guardrails without claiming complete isolation.
- Keep the central native-tool instruction in `before_prompt_build`, inject descendant authority through `resolve_exec_env` for native execution, verify the configured per-agent `CODEX_HOME` for OpenClaw-hosted Codex execution, and keep the high-confidence operator-command gate in `before_tool_call`. Block with an actionable native retry instead of claiming transparent cross-tool rewriting, and never log the inspected raw command.

## Model-facing invocation contracts

- Apply this contract to every Agent System model-facing tool and runtime command in both Codex and OpenClaw, including managed command descendants. The model supplies authored content and meaningful task or resource choices; execution code supplies facts already determined by the verified native invocation. Use empty input when the operation needs no additional choice.
- Supply usable current task context through supported native turn hooks. Do not replace model-transcribed IDs with a mandatory model-authored lookup sequence. A missing-hook recovery read must use the same owner, accept no invocation selectors, and return usable context directly; effects still recheck live authority.
- Exclude native caller identity, agent/workspace binding, current managed owner, and invocation-bound source or authority from model-input schemas. Do not accept overrides, even matching ones. Resolve these through existing runtime owners, separately from authored arguments; injected prompt context and model-echoed receipts are not execution authority. Reject attempted overrides before effects without treating ordinary argument correction as an authorization denial.
- Resolve known checkout, destination, configuration, and receipt metadata internally when the operation and verified invocation determine them. Keep explicit semantic selectors for real choices such as launching another issue, answering a selected comment URL, selecting a repository, or retiring another resource. A selected resource never changes the caller's identity or grants authority over that resource.
- Keep fingerprints, source revisions, publication receipts, and concurrency checks inside their owning implementation when they prevent stale or duplicate effects. Do not require the model to transcribe them as routine plumbing. Preserve the exact selected draft, source, and destination across preparation and execution; never substitute the latest record. When native evidence cannot distinguish candidates, expose the meaningful choice or report the specific limitation instead of guessing or silently falling back to unmanaged execution.
- Reuse existing bindings, native input evidence, and effect owners. Do not create a parallel context registry, workflow state machine, or persistence gate merely to hide arguments. Keep genuinely operator-only selectors and explicit binding changes at their authorized operator boundary; they are not overrides available to an ordinary bound tool.
- Verify contracts at both runtime adapters: ordinary calls succeed without internal identifiers, attempted binding overrides cannot redirect effects, concurrent or queued inputs retain exact sources, and stale, cross-agent, retired, or uncertain ownership cannot select another resource. Update callers and recovery instructions with schema changes; a tolerant optional field or prompt reminder alone does not complete this migration.

## Runtime defaults

- Inherit supported runtime and provider defaults unless a concrete Agent System invariant requires an override. Do not duplicate upstream constants or add arbitrary local caps. Document the invariant and verification for any exception; adapters without a host default must keep their own bounded, justified behavior.

## Policy design

- Treat policy as manifest-configurable control over what a contained tool may do, not as the implementation of Agent System's non-configurable product invariants.
- Add a policy field only for a specific, high-consequence capability gap that relevant provider authorization surfaces do not consistently express and that Agent System can detect with high confidence; name it after the provider concept or semantic effect rather than a broad risk category.
- Permit otherwise valid operations unless they select a documented protection. A local `allow` never overrides a provider denial.
- Match supported command spellings and API routes for each protected effect, and fail closed only inside that owned boundary rather than on general uncertainty.
- Keep risk classification available for audit and design work without making it an implicit authorization decision.
- Redesign and validate policy one tool at a time; do not copy a legacy tool's fields into a new surface.

## Required Reading

- Before editing or auditing documentation, read and apply [Documentation Design](./DOCUMENTATION.md), including its change gate and protected README positioning.
- Before changing CLI output, read [CLI Presentation](./cli/PRESENTATION.md). Use the shared palette and command presentation boundary; never print command-owned diagnostics directly or add a second message section.
- Before optimization assessments or changes to an accepted optimization decision, read and apply [Optimization Guidance](./.github/OPTIMIZATION.md).
- Before changing or auditing GitHub issue workflows, including their owners in `agent/` and `tools/dispatch/`, read and apply [GitHub Workflow Guidance](./channels/github/AGENTS.md).

## Identity and configuration

- Keep the npm identity `@tanaab/openclaw-agent-system`, OpenClaw plugin id `agent-system`, and display name `Agent System` as separate contracts.
- Keep `openclaw agent-system` canonical and `openclaw as` as its tested alias.
- Follow [Skill Authoring](./skills/AGENTS.md) for skill terminology, naming, metadata, presentation assets, and identity changes.
- Keep `package.json#codexTools.managedPaths` limited to the Codex runtime and skill paths owned by cache reconciliation; it does not control what native Codex copies during installation.
- Do not update the live Codex installation during routine development or validation, including to resolve cache drift against a task worktree. Use isolated caches for development verification. For Me-managed installations, routine live updates belong to explicitly operator-requested Agent System Install against the trusted Me binding or the authorized nightly refresh, using merged `main` from the designated source checkouts with unchanged installation inputs. Do not invoke Install or direct cache sync incidentally during task work.
- Use kebab-case for schema-owned YAML keys and camelCase inside TypeScript.
- Convert keys only in schema-aware callers. Never deep-convert literal data maps such as environment-variable names or user-defined identifiers.

## OpenClaw integration

- Use stable `openclaw/plugin-sdk/*` exports and inspect the installed SDK contract before adding new plugin surfaces.
- Treat `api.runtime.gateway.request` as a protected bundled-plugin surface, not a third-party plugin API. Never call it from Agent System runtime code or replace it with direct session-store edits, private OpenClaw imports, or spawned Gateway CLI commands.
- Treat `api.runtime.state.openKeyedStore`, `openSyncKeyedStore`, and `openChannelIngressQueue` as bundled- or trusted-official-plugin surfaces. Keep Agent System's third-party-compatible state ownership unless OpenClaw exposes an equivalent public external-plugin contract.
- Reuse the existing runtime-owned session lifecycle. For managed OpenClaw issue workflows, use Agent System's enrolled native session adapters; use the public channel lifecycle where it owns the required behavior. The GitHub channel provides readiness/status, not issue-session creation. Do not introduce a competing lifecycle, private API dependency, or direct session-store mutation.
- Use Bun 1.4.0 or newer for local installs, scripts, and builds. Keep `.bun-version` pinned for reproducible CI builds. For local tests and OpenClaw, use Node.js 26.12.1 or newer within 26.x. Keep `.node-version` pinned for CI. Never run the Gateway under Bun.
- Keep TypeScript runtime boundaries aligned: root source uses Node.js types, scripts use Bun and Node.js types, and tests use Mocha and Node.js types.
- Bundle application dependencies for Node, keep the OpenClaw SDK external, and stage native assets explicitly. Link and pack `dist`, not the checkout.
- Do not run direct OpenClaw installation, plugin, or Gateway commands as routine repository validation; the GitHub Actions-only Leia material under `examples/` is the operational exception.

## GitHub notification messages

- Keep standalone Codex intake reports strictly about the current assignment scan and work creation: started items, newly verified feedback delivery with issue-chat links, pending assignments, capacity, and intake obstacles. After verified creation, plans, questions, assessment errors, and implementation progress belong in the individual issue. Retain issue-to-destination records for routing and capacity without publishing a lifecycle feed.
- Never make admission, dispatch, or duplicate prevention depend on copied notification text or proof of final-message delivery. Verify native creation independently; notification wording is advisory.

- Keep provider primitives independent of runtime workflow ownership. Native runtime adapters own scheduling, authority, durable routing, dispatch, continuation, and publication; keep those concerns out of assignment scan state.
- Apply `channels/github/PRESENTATION.md` only as the visual component contract for assignment cards, direct messages, private responses, plans, questions, and quoted `To GitHub` responses.
- Keep `channels/github/README.md`, `channels/github/CONFIG.md`, and `channels/github/CLI.md` limited to currently shipped configuration, commands, behavior, security boundaries, and limitations; do not present target design as implemented behavior. Keep pilot plans, implementation handoffs, and acceptance evidence in task or PR context; expand product documentation only when end-to-end validation establishes a reusable operator need.
- Reuse mode-neutral presentation and response-envelope helpers while allowing issue planning, pull-request planning, comments, Work, and future modes to supply their own context, instructions, actions, and private sections.
- Select an admitted comment's automatic capability from the current bound manifest; retain exact native stage and source receipts. Verified comments from approved feedback authors may direct Plan-to-Work through the shared transition, as direct user input can; unverified issue, pull-request, quoted, or linked prose cannot choose authority.
- Resolve model work through its owning native runtime's trusted durable stage and context contracts. Unsupported workflows fail explicitly; provider prose and generic notification text never select another mode or authority.
- Bind managed GitHub reply candidates to their native workflow and exact authorized source across process and runtime boundaries. Direct operator-invoked replies retain their verified operator context and exact destination through the shared reply owner; do not require a fabricated managed workflow or an additional approval step beyond the existing publication contract. Staging text alone never authorizes publication.
- Keep the issue as the conversation owner after delivery, freeze each admitted comment's exact source, and reauthorize that source before publishing its reply. Preserve raw provider prose separately from visible mention substitution and treat it as untrusted context.

## Storage design

- Before changing installation or agent schemas, follow [SQLite naming](./DEVELOPMENT.md#sqlite-naming).

- Agent System-owned storage must distinguish routine cleanup, new-work admission pressure, and emergency protection. Justify limits with concrete invariants and measurements, reserve headroom for admitted work to progress and retire, and preserve committed state when a proposed save exceeds its budget.

## Test design

- Deliberately vary equivalent supported schema forms across existing fixtures when their normal behavior exercises them. Keep the variation deterministic and readable, preserve it through setup helpers, and supplement focused schema tests without adding a combinatorial matrix.

- Classify checks by the evidence they produce using [Verification Categories](./DEVELOPMENT.md#verification-categories). Unit tests execute owned code with controlled inputs; inspecting checked-in files for invariants is static validation, even when Mocha runs it.
- Admit static checks only for a named invariant with a concrete failure consequence not already covered by its owner. Remove assertions that merely freeze prose, layout, command spelling, or occurrence counts; moving them to a static suite does not make them useful.
- Treat a Mocha timeout or repeatedly slow unit/component case as a test-design review before increasing its timeout. Inject incidental process, network, and timing boundaries; keep filesystem fixtures small and tied to native contracts. Consolidate installed functional flows in their owning Leia example, preserving distinct safety and OS assertions before removing duplicated source coverage. Move volume and stress cases to opt-in coverage rather than disguising them as component tests.
- Test `validate` as deterministic and side-effect free, `doctor` as read-only inspection, and `install` as explicit reconciliation with unchanged outcomes.
- Choose the model driver independently of the test folder: use direct assertions by default, strict AIMock when the real OpenClaw agent/tool loop matters but model judgment does not, and a live model only when provider transport, genuine model interpretation, or Codex-native tool behavior is itself under test.
- Keep general installed/runtime contracts in `examples/`; keep model fixtures beside their owning flow and share only provider lifecycle machinery through `scripts/`.
- Assert exact values only for stable public, schema, and security contracts. For human messages and logs, assert semantic signal and stable diagnostic codes.
- Never derive lifecycle state, scheduling, authorization, or deterministic test control from model-authored prose, headings, or formatting. Use trusted structured state for transitions; live Leia may assert bounded publication envelopes and durable side effects, not exact model wording.
- Fake injected OpenClaw, 1Password, GitHub CLI, and remote boundaries in unit tests. Do not re-test third-party behavior or rely on network, timing, or live host state in the default suite.
- Use `tanaabased/big-test-bucket` as the default hosted repository for manual and GitHub-backed tests that can use a Tanaab organization repository.
- Use `pirog/me` only when a test specifically requires a non-organization, user-owned repository.
- Keep created GitHub fixtures bounded and disposable, clean them up after capturing evidence, and do not spread live testing across unrelated repositories.

## Validation

- Keep Mocha `describe` and `it` descriptions fully lowercase. Preserve required casing only in test inputs, commands, and expected contract values.
- For implementation changes, run all inexpensive unit and static tests, then applicable lint, type checks, and focused component tests covering changed behavior and affected callers. Include both runtime adapters when shared behavior changes; build artifacts when selected tests consume them. Use `bun run test:focused [--build] <component files>` for explicit selections.
- Do not routinely run full `bun run validate` before push or handoff. Keep it as the comprehensive option for a concrete unresolved risk that focused checks cannot cover, or explicit operator direction. Retain passing evidence until relevant inputs change. Documentation-only changes need relevant checks, not automatic behavioral suites. Report focused local checks separately from full component/OS coverage in PR CI.
- Run `bun run test:release` when package contents, compatibility metadata, or release wiring change.
- When behavior crosses installed-plugin, public CLI, Gateway, agent, or hook boundaries, add or update the owning Leia material. Change its workflow matrix entry only when scenario selection changes; keep detailed rules in `examples/AGENTS.md`.
- Never run Leia material or other operational tests from `examples/` locally. They are GitHub Actions-only, including when isolated state would be available.
- Keep live OpenClaw validation isolated and explicitly requested; repository checks must not mutate the user's normal OpenClaw state.
