# Codex Notifications Example

Load notification settings through the packaged Codex runtime and plan the intake
chat and schedule for that installation. Verify scheduled work requires activation and native ownership; retained human
conversation remains usable independently of the schedule.

## What Belongs Here

- Active and paused declaration handling without silently activating intake or writing scheduler files.
- Retired repository-owner configuration is rejected before binding, with direction to routing.
- Installed runtime/caller/receipt boundaries before managed workflow effects.
- Built-in assignment model/effort selection with real app-server chat readback, without activating its schedule or generating a model response.
- Native schedule requests with independent polling intervals and bound plugin data, without global scanner rules. The saved launch block survives replacement of the host PATH Node executable.

## What Does Not Belong Here

- Package binding and setup: [Codex install](../codex-install/README.md). Generic automation planning and durable conversations: [Codex automations](../codex-automations/README.md).
- Reset/history recovery, schema compatibility permutations, detailed heartbeat presentation, unsupported CLI spelling, and cadence-change variants.
- Successful assignment-to-plan or PR journeys, desktop approval behavior, final-text preservation, and rendered cards. The executable headless checks do not establish those outcomes.

## Notes

- **Checkout diagnostics (native desktop acceptance):** in Codex and OpenClaw, start from a known branch or tag with a different PR base and inspect the initial debug card. Require separate **Checkout starting point** and **PR base** facts: original commit plus known source name, and effective target branch. Continue after a commit or working-branch change and confirm neither replaces the original source. Repeat with an existing PR's non-default base, missing source metadata, and a failed optional metadata read; independently known facts remain visible and unavailable pieces say `unknown` without blocking work. With debug off, no new facts or diagnostic lookup should appear. Later authorized base changes remain allowed. Component cases cover controlled metadata; native rendering remains unverified until host evidence is captured.

- **Feedback reconciliation:** verify that a uniquely matched altered send leaves the queue without resending or authorizing a reply. A confirmed closed source leaves the queue even if delivery was uncertain. An ambiguous send for active work remains pending.
- **Reviewer chat creation:** when Desktop rejects the exact scheduled reviewer request during model validation, verify retry with the original settings after a transient catalog failure. Unsupported settings or three catalog rejections stop that request. An ambiguous creation still requires reconciliation.
- **Repaired preparation (native desktop acceptance):** fail preparation with an unsupported Codex model provider, correct the profile, and let normal intake resume the same assignment after its retry deadline. For a retained Desktop model-catalog rejection before chat creation, verify later scans use the original settings, stop after three failed calls, and release the slot. With a newer eligible assignment already admitted, verify one chat opens without toggling assignment or resetting state. Repeat the preparation check after resolving ambiguous saved project selection, repairing local Git configuration, replacing an unsuitable saved checkout, clearing a fetch lock, or restoring safe checkout permissions. Recheck repository preparation after local disk/I/O repair; preserve existing attempt ownership and provider retry delays. Require one native creation without reassignment or reset; an actual denied or uncertain creation must remain protected. Component tests cover recovery and retry classification; these desktop checks remain unrun until native receipts are captured.
- **Fresh skill discovery (native desktop acceptance):** in a feedback turn, require the configured active-stage and reply skills in the same usable context. Change the selected skill before the next turn and verify fresh discovery; a missing stage skill must leave verified task facts and an available reply skill usable. Run the same journey in OpenClaw. Component tests measure one successful catalog read per context request in both runtimes; installed context consumption does not independently prove that request count.

- **Assignment startup ordering (native desktop acceptance):** let the new issue chat load task context before its coordinator reconciles native creation. Require the child to resolve its managed issue and checkout from the existing creation receipt, then show its plan or clarification and continue according to the assigned mode without another message. Repeat with the coordinator finishing first. The controlled component case covers both lookup and context consumption; headless installation checks do not prove this desktop ordering or rendered outcome.

- Issue pickup selection and uncertain-assignment recovery have controlled native-adapter coverage in `test/issue-pickup-selection.component.spec.ts`. The packaged check below validates coordinator-free routing and rejects pickup before installation activation. Native desktop activation still needs app receipts; unattended acceptance remains [#529](https://github.com/tanaabased/openclaw-agent-system/issues/529). This headless scenario does not establish desktop activation or unattended execution.

- These direct Ubuntu checks use isolated Codex state without hosted secrets or model generation. Both active and paused fixtures declare V3; a paused declaration retains configuration while future occurrences remain disabled.
- Pending relocation: explicit-target reset refusal, host/update/quiet heartbeat cases, removed configuration fields, and cadence-change checks remain below.
- Native acceptance below is an inventory of separate installed/manual checks, not coverage executed by this README. Keep results, app/plugin revision, time, redacted source IDs, and actual native receipts in issue or PR evidence.

### Native Acceptance Inventory

- **Independent first review (Codex):** request one individual reviewer through an approved immutable requester in a disposable PR in `tanaabased/big-test-bucket`. Keep CI running across two scheduled checks: retain the request with no reviewer turn or comment. Let one test fail and verify the ordinary coordinator creates one separate reviewer chat and exact-head checkout, using the reviewer's profiles and verified linked-issue Complexity. Verify a grouped formal review mentions the author and suggests a repair, without edits, commits, pushes or executed reruns. Repeat with first-pass approval, missing/ambiguous issue links and explicit operator model selection. Force uncertain creation and review publication; reconcile provider/native receipts without duplicates. Restart same-head CI before publication and verify quiet waiting followed by one evidence-driven resumption. After the first review, answer its question without changing code, then push a repair while the reviewer is busy. Verify the exact reply and subsequent formal decision use the original reviewer chat. Edit only the PR description and rerun CI on the same commit: verify changed evidence arrives once, unchanged scans stay quiet, and a racing push prevents stale approval. Verify closure retires only idle unpinned resources, and missing optional cards/coordinator readback never blocks review. Capture actual native and GitHub receipts; local components and the headless blocks below do not establish this native journey. OpenClaw native review activation remains outside this scenario. Compare the opening card and normalized title with the requested PR. Publish two inline findings and compare each displayed body, author, original line and permalink with GitHub. Recover the review display through reconcile and count one review. Answer an incoming reply within its thread, then re-request on a new head and verify approval in the same chat. Compare an explicit empty Run Now result with a failed scan and an unchanged scheduled heartbeat.

- **Incoming publication metadata (native desktop acceptance):** forward an approved comment and a review containing valid Agent System publication markers in both Codex and OpenClaw. Inspect native input and context readback: metadata must be absent from displayed prose, while inline/fenced marker examples, mentions, links, quotes and attribution remain visible. Retained provider bodies and revisions must remain unchanged. Exercise fallback presentation under controlled formatter failure. Capture actual display evidence separately; focused string/component checks do not establish browser rendering. This extension is not executed by the headless blocks below.

- **Feedback delivery notices:** in a native scheduled occurrence, deliver one approved issue comment and one comment on its linked PR. Require the final intake report to acknowledge the verified deliveries with accurate counts and the owning issue chat link, even when the remaining queue is empty. Re-read the same occurrence, then run a quiet scan; preserve the cached response without a second notification and announce no delivery again. Prepared, uncertain, and denied sends must not appear as successful. Withhold or fail final report publication and verify the issue still consumes the feedback once and continues work without another send. Controlled components cover both runtimes; these headless checks do not establish native Codex scheduling or final report delivery.

- **Native scheduled trigger:** exercise assignment, pickup and review scans with their enrolled desktop coordinators. Verify a completed scan and report after pause/resume, including when the app-server omits the heartbeat item. Retain legacy user-message and tool-output heartbeat coverage. An ordinary coordinator question must not authorize a scheduled write, and a new turn must not reuse an earlier report. During an overlapping review discovery and assignment scan, verify assignment intake can register its occurrence while GitHub review results are outstanding. Verify the same blocker presentation for a failed scan in each coordinator. For interrupted creation, feedback sends, and retirement, input-only tool output and hook prompts must not prevent recovery, while actual calls and denials retain their existing safeguards. OpenClaw uses its own native scheduler adapter.

- **Accepted pickup after pause:** capture a selection in a native pickup occurrence, pause pickup, and complete that same occurrence. Verify exactly one assignment and its report, with later paused occurrences making no new assignment. Repeat beside an independently damaged task record; preserve that record and its reserved capacity. Cancellation and changed native ownership must still stop the operation. Controlled adapter tests cover these cases; desktop receipts remain unverified.

- **Malformed task isolation:** in isolated Codex desktop state, retain two independently owned issue chats and damage only the second slim task’s `createdAt`, leaving an unresolved effect in that record. Continue the first chat: its native hook and ordinary tools must read context and save progress without changing the damaged record or effect. The damaged chat must report `dispatch-task-record-invalid`, not become unmanaged. Repeat with a conflicting checkout or unknown ownership and require refusal without writes. Capture actual native receipts; controlled adapter coverage does not establish desktop behavior. OpenClaw’s installed check reuses the existing refresh turn in [assessment recovery](../openclaw-issue-assessment-recovery/README.md). This Codex desktop check remains unrun.

- **Assignment and feedback handoffs:** execute the returned assignment `nativeHandoff` without JavaScript store/load support and verify one issue chat with its configured model, effort, and checkout. Then admit an approved issue comment, PR comment, and a review with a fenced diff. Run the scheduled block for each and verify the exact prepared text reaches its existing issue chat once and can authorize a reply at the original source. In Codex and OpenClaw, inspect incoming issue, PR and review cards with ordinary body @mentions alongside code, links and email addresses. Follow mention and author links to their GitHub profiles and the source link to the exact comment; verify literals and retained provider text stay unchanged. Capture native display and link behavior separately; headless checks cannot establish them. For assignment and feedback separately, end one coordinator turn after preparation but before the native call; the next occurrence must use complete native history to recover the unsubmitted operation. Lose a native response after acceptance and verify reconciliation does not repeat creation or delivery. Denied sends and incomplete history must remain visible obstacles while unrelated comments continue. These are Codex desktop checks; the headless scenario cannot establish native delivery. OpenClaw already sends through its enrolled session adapter and does not use this Codex handoff.

- **Grouped review replies:** in both Codex and OpenClaw, admit one review with inline findings, then select a retained member comment for the reply. Move its current line with a PR update while the draft is unsent and refresh the draft. Verify the parent review remains the authorized source and one answer appears in the selected inline thread, not the PR conversation. Reject a nonmember and a cross-review comment without publishing. Lose the publication response and reconcile the original thread without a second send. Controlled runtime components cover membership and thread continuity; installed native acceptance remains unrun until actual receipts are captured.

- **Selected automation isolation:** in isolated Codex desktop state, activate assignment and pickup, then add an unrelated malformed or unsupported saved definition. Verify each healthy selected job can still accept eligible work. Invalid selected definitions and copied ownership claims must still stop activation; Install must still reject an invalid full inventory. OpenClaw receives structured jobs from its native scheduler rather than parsing saved Codex TOML, so this read-isolation defect is Codex-specific. Controlled fixtures cover both activation consumers; native desktop execution remains unrun until actual receipts are captured.

- **Native context handoff:** in Codex and OpenClaw, send research and an authorized plan from an unrelated project chat to a native chat in the target project. Include an issue reference that also has a managed record in another chat. Verify the receiving chat continues native work within the carried restrictions without calling dispatch context, creating or transferring ownership, or asking for another human authorization message. Separately invoke Task Launch explicitly and verify the managed workflow still uses its existing owner. Capture native tool traces; neither source tests nor scripted model fixtures prove this routing judgment.

- **Whole-agent reset:** with issue assignment enabled and pickup installed but paused, preview and confirm one reset. Verify both chats are listed and replaced, accepted/running pickup work finishes without cancellation before tracking clears, and each schedule returns to its prior state. Verify minimum uncertain-assignment, unconsumed handoff and allowance evidence survives while discovery is discarded; resume one interrupted native action without repeating it. A replaced pickup heartbeat must retain enrollment and bind its new native ID without Install. Capture app/plugin revision and actual native receipts separately; these desktop checks remain unrun by this headless scenario.

- **Swarm assignments:** in two isolated installations using the same receiving account, configure equivalent `swarm` routes (for example, `owner/*` on one and `owner/repo` on the other). With ordinary schedules inactive, run two explicit native intake passes for one disposable assignment. Retain claim comments and native creation receipts; verify one owner creates work and the other stops before checkout/chat creation. On a losing Codex participant, verify the assignment card counts the issue as owned elsewhere with zero pending locally. Repeat with one OpenClaw participant. Switch the losing participant to `local` and verify the visible claim blocks admission; restart the owner and reconcile its original receipt. Capture plugin revisions and actual provider/native evidence. These checks remain unrun until captured and do not prove atomic election under omitted provider reads. Pickup and independent-review coordination are outside this assignment check. Repeat with a UUID target and an unordered UUID pool: the excluded installation must create no claim, checkout or chat, even with a later matching local rule. Verify one eligible owner across two machines, retained ownership after pool edits and restart, no fallback for unknown/offline/full targets, and a hold when a pending claimant is removed before native creation. Swap scalar/singleton forms and pool order without creating new ownership. Include an OpenClaw participant; capture these native receipts separately from controlled component results.

- **Chat title normalization:** prepare a disposable issue with a description containing repeated matching repository/issue prefixes, including a dash and a whitespace-only separator. Verify the native chat shows one `#<number>: UPPERCASE DESCRIPTION` title and intake succeeds. Meaningful description text and unrelated references must remain. Controlled formatter and admission tests do not establish desktop creation or display; this native check remains unrun until receipts are captured.

- **Manual PR continuation:** in installed Codex desktop, launch one open same-repository draft PR by another author. Retain native create/read receipts showing the observed source head, configured model/effort and stages. Authorize one commit and update exactly that PR without changing its title, body, base or draft state. Repeat launch and verify the same chat, checkout and stage. Deny one native launch/update operation and prove no replacement or alternative effect. Retain app/plugin revision, time, target identity and native receipts; clean up the disposable `tanaabased/big-test-bucket` PR afterward. This requires desktop native project/create-thread and approval access, absent from this headless runner. These checks remain unrun until actual native evidence is captured; source/component results do not complete acceptance.

- **Custom initial routing:** configure a discoverable routing skill with file guidance, admit one disposable issue, and verify the method and guidance reach scheduled preparation. Inspect **Routing method** after **Selected**, with the linked code-formatted skill and `+ custom guidance`; with debug on, inspect one **Configured workflow** debug card containing routing, assessment, implementation and reply selections. Later reply and PR cards must not repeat this configuration card. Repeat through manual launch. Guidance-only reads `Default routing + custom guidance`; default-only and legacy missing metadata add no method line. Later configuration edits must not rewrite that decision or its **Source** fact, and exact guidance must stay out of public summaries. Confirm verified Complexity and explicit overrides win, instruction edits before preparation require reassessment, and recovery/follow-ups keep the retained choice. This includes native skill interpretation and is not proved by headless checks; no automatic planning-to-implementation switch is promised.

- **Independent issue progress:** while one installed continuation waits for native readback or one delivery waits for provider response, complete a different issue's result/checkpoint in the same bound journal before releasing that response. During an issue-local Work or Auto-to-Work context read, let normal intake or continuation scheduling advance its occurrence counters; verify the issue still enters Work and both counter updates survive. Competing writes to the same occurrence or task authority must still conflict. Overlap two same-issue continuation/publication requests and verify one native turn, push and PR creation from the retained intents and exact receipts. Repeat after an uncertain push/create response without replaying the effect; capture redacted store/operation/wait diagnostics for exhausted contention. Compare OpenClaw's enrolled intake path and preserve capacity, reset and live authorization checks. Controlled barriers live in source component tests; this desktop check remains unrun until actual native/provider receipts are captured.

- **Issue pickup readiness:** install with a configured closed milestone in standalone Codex and OpenClaw; require enrollment and read-only Doctor success without a candidate scan. Run pickup and require one no-eligible warning, then reopen one entry in a mixed milestone list and verify it remains selectable. With `prefer`, require configured fallback only after readable preferred scope is exhausted; unreadable scope must not enable fallback. Archived, disabled and excluded repositories must be explained in the same outcome card while eligible selections continue. A malformed or confirmed nonexistent milestone must leave a specific pickup-local diagnostic without stopping unrelated installation work. These native checks are unrun by the headless blocks below.

- **Issue pickup routing:** activate coordinator-free pickup on isolated Codex and OpenClaw participants sharing a receiving account and a UUID pool. Use disposable unassigned issues in the configured milestone with combined descriptions exceeding 128 KiB. Read candidate issues through the returned source URLs before selecting one issue; verify complete descriptions, including their final lines, reach selection. Self-assign without a pickup claim, then let ordinary assignment intake elect one owner before native creation. Observe the assignment from both participants; only the elected intake owner may create work. Repeat after interruption without another assignment write, and verify that a later route edit cannot transfer accepted ownership. With ordinary assignments configured for Plan, verify that only a receipted pickup enters Work; an operator-assigned issue in the same milestone stays in Plan. After pickup admission, move the issue out of the milestone or close the milestone and verify ordinary dispatch still proceeds. During an unused window, change the milestone without Install; verify the next run uses the new target while retaining the same native job. Repeat with the milestone omitted, a list with default `only`, and `prefer`: verify repository-wide unmilestoned work, strict list membership, and same-repository fallback only after no preferred candidate suits the guidance. Check the selected repository and preferred/fallback choice in the card. An invalid milestone or failed preferred read must remain an error rather than enable fallback. Reconcile timing changes through Install. Make one candidate unreadable and verify another eligible issue can still be selected with a skipped-candidate diagnostic. On both runtimes, use grouped `filters.labels` with `any` and `none`, then switch to shorthand without Install. Verify that one matching positive pattern suffices in shorthand, that `all` requires every listed pattern, and that only eligible candidates reach selection with the same native job. Check case-insensitive matching, exclusion precedence regardless of order, and negative-only lists. Verify contradictory or no-match criteria explain an empty scan without widening scope, while provider errors remain visible. After selection, remove a required label or add an excluded one and verify no assignment write; unrelated label/title/body edits must still allow matching work. Add `filters.types: [Bug, Task]` alongside labels and verify native type matching, including an organization-defined name and case-insensitive matches. A `bug` label alone and a confirmed untyped issue must not match; unreadable type evidence must stay a skipped-read diagnostic. Change or remove the native type after selection and verify no assignment; a change to another listed type must still allow assignment. Native scheduled timing and delivery remain the #529 acceptance boundary.
- **Admission and denial recovery:** reconcile the installed schedule, run the generated scan block through denial and continuation observation without reconstructing runtime paths, preserve exact commands through host-access/busy retries, and verify one native creation independently. A non-ready or denied preflight must stop before native effects. Deny one disposable issue's exact preparation/create request while another eligible issue proceeds. Report the denied operation, safely redacted actual reason or its unavailability, recovery IDs, and the other issue's started link. Preserve the denied issue's hold/source across restart, coordinator replacement, and reassignment; only verified operator `retry-denied` recovery permits a fresh attempt. Run that recovery from an unrelated managed task chat with direct operator authorization; preserve its task and release only the selected denial. The affected task and its coordinator, missing direct input, and uncertain creation must remain held. Verified non-creation releases capacity; uncertain creation retains it. Compact after preparation but before native creation; on the next occurrence, verify that complete native history proves non-submission and the fresh prepared result exposes `verified-unsubmitted` recovery evidence outside the child prompt. Expose the recovery evidence in the routing result before preparation as well. Call reconcile before prepare and require the same routing request without a persisted task failure; a retained not-prepared wait with no creation evidence must resume on the next scan, while uncertain creation remains held. Require one approved native creation and reconciliation, without operator intervention. If native approval rejects the new request, retain its denial and require explicit operator recovery rather than retrying automatically. Missing history holds only its affected task; verify another eligible task proceeds without releasing the held reservation. An uncertain pre-PR send must likewise retain its exact request while another continuation or assignment proceeds. Shared or unscoped refusals still stop the pass; missing history never authorizes the affected action.
- **Routing:** verified medium Complexity must win over a high coordinator content assessment, retaining source/reason and one chat. Without verified Complexity, bounded content assessment selects the profile. Verify the same contract in OpenClaw without credential edits or reassignment.
- **Operator tuning:** after verified creation, change only model, then only reasoning effort through native controls. Continue assessment, work, feedback, and summary recovery in the same chat/worktree without settings overrides. Preserve original routing and recorded assessment receipts; verify current readback separately, including unavailable settings. Initial creation mismatches, changed custody, native denial, and missing results must still fail. Component checks exercise fake native boundaries; this installed/desktop acceptance remains separate.
- **Pause/resume:** compare UI controls with manifest `paused` plus Install. Preserve automation/chat IDs, baseline, pending events, and receipts; accepted turns finish while future occurrences stop. After resume, discover assignments and issue/PR comments once without replay.
- **Reports and debug:** capture healthy, warning, and unchanged `DONT_NOTIFY` reports. Debug toggles expose retained cleanup/assessment/delivery context separately without changing work, notification decisions, or blocker visibility. Historical records without cleanup evidence cannot claim cleanup success.
- **Text and rendering:** retain the complete runtime response, exact final assistant text/diff, and actual displayed card separately. Capture app/version, revision, time, decision, and redacted IDs. A model echo or HTML preview cannot prove desktop rendering; matching text displayed literally needs a minimal upstream reproduction.
  For combined-response acceptance, invoke the supplied `dispatchRuntime` with `dispatch response` after same-turn assessment, public update and PR delivery. Include ordinary prose in `blocks`, then append a separate sentence after the returned presentation. Require plan/routing before delivery, the exact public replies intact, debug last within the composed output, and the appended sentence still visible. Repeat composition without repeating effects and verify no duplicate blocks or lost supplied prose. If attachment was pending, confirm it and present the PR again in the same turn. The composed response must keep the PR card and omit the resolved warning. A later user turn must not replay the initial plan. Compare the complete tool result with final native assistant text separately. These native Codex and desktop checks remain manual acceptance, not evidence established by the headless executable blocks below.

- **Comment cards:** use a complete grouped review exceeding 128 KiB on both runtimes; retrieve its native context pages, verify every finding and final line, and reject page reads from another chat or stale native content version. On standalone Codex and OpenClaw, inspect incoming/outgoing comments, inline reviews, plan summaries, and PR announcements against [GitHub presentation](../../channels/github/PRESENTATION.md). Verify body-first display without added headings or literal HTML, space before the italic footer, exact author/source links, unlinked drafts, verified publication footers, visible blockers, and native private plans, findings, PR cards, and attachments.
- **Machine values in cards:** inspect routing, Auto decisions, diagnostics, and technical file/skill links in both hosts for readable inline code, including embedded backticks. Keep ordinary prose, link destinations, raw comment bodies, and guidance/diff blocks unchanged. Shared renderer checks establish Markdown output, not native display.
- **Coordinator replacement:** archive the intake chat natively; Doctor must report replacement required without creating a chat. Install binds a new coordinator while retaining baseline, issue/assessment/delivery state, and original creation provenance; new sends identify the replacement.
- **Reset and sidebar:** decline a preview without effects, then confirm a fresh preview. Verify pause, new baseline/tracking, native archival, one replacement coordinator under `AGENT SYSTEM`, unchanged workspace, and restored schedule/preferences. Unverified sidebar movement retains the pause. Lost readback after schedule creation must adopt the same replacement rather than create another.
- **Purge and uncertain resources:** purge disposable managed work through native chat/worktree removal while leaving GitHub state unchanged. Resume interrupted reset without repeated archival or replacements. Prepared creation and already-removed resources require complete active/archived inventory and verified checkout absence; found or uncertain resources retain recovery. Removal observed within 30 seconds completes purge without manual cleanup; pending removal stays incomplete, and a later reset resumes without another archival. Also preview with no intake journal, confirm an empty current-time baseline without scanning, and replace a paused pickup job that has never been activated without creating an enrollment. During an interrupted reset, retire an unrelated native chat while preserving reset-owned chats and checkouts. Component tests cover these edge cases; native acceptance requires separate desktop receipts.
- **Native invocation binding:** run assignment, ordinary and queued feedback, resume and post-compaction with no copied task/source IDs or material digests. Verify exact source routing and version-consistent pages, and reject binding overrides even when they match. Native desktop inventory calls supply coordinator inputs without copied payloads.
- **Same-turn progression:** one Work issue and one Auto-to-Work issue must implement from the assessment turn without an extra coordinator send. For Auto, assign a clear, bounded one-file task without a separate implementation message; routine checkout inspection must finish and the generated assessment startup wording must not cause a Plan-only stop. Capture the model-authored decision, continuation receipt and completed PR. Pair it with an issue missing a consequential requirement and verify a question and Plan wait. Repeat the decision boundary in OpenClaw; scripted model responses do not establish this judgment. Submit the assessment context’s complete continuationRequest unchanged, adding only the current Auto decision; repeat from an auto-decision-required response using its returned request. Neither path may rely on a test helper supplying missing fields. When stored history reports interrupted/notLoaded while the desktop reports active, execute the returned one-shot native handoff: it calls supported desktop `read_thread` once and automatically retries the exact authorized context command, preserving the Auto decision. Retain both observations and verify the native receipt after its history boundary before continuing in the same chat, without an operator-discovered recovery call or replacement turn. If desktop tools or fresh receipts are unavailable, require a specific recoverable explanation and no repeated handoff or polling for agreement. Controlled Work/Auto component cases exercise this handoff; real desktop acceptance remains unrun until native receipts are captured. Verify installed runtime commands request native approval on their first attempt and a denied request is not retried. Recover turn context once with empty stdin and once with {}, preserving the same native caller. After that read, force one sandbox host-access failure from a caller that omitted approval and retry the same context through native approval; the completed failed command must not invalidate the active observation. A genuinely superseded observation must return its specific reason without automatically requesting another read. Old, wrong-turn, inactive and denied reads must not authorize progression; repeated context and coordinator reconciliation must not duplicate work. Interrupt before implementation, compact, and resume from another chat. Work or retained implementation permission must continue through `dispatch implementation context` using the checkout path returned by assessment context. A request using `issue` and `checkout` instead of `target` and `path` must explain the supported fields without echoing their values; already verified implementation context needs no repeated bootstrap. Check this diagnostic through both runtime adapters. It must identify the native chat worktree, not the shared project checkout, and preserve the same branch. Interrupt startup before its first assessment display, then resume through implementation context: render initialReview from current native assessment and show the plan or question, routing, configured debug cards and Auto decision without a saved assessment or another approval. Repeat with debug off and verify the routing and decision remain visible. Reviews already included in a prior final response must not repeat. A commentary-only review must still appear in the final response, including clarification questions and any appended Task Update outcome. Omit result.version when rendering both a plan and a question; require successful formatting without inventing missing substantive plans or questions. A clarification wait must say it needs answers, not a new implementation approval. Omit task IDs and configured cards from a managed render request; verify native ownership supplies routing and debug cards. Supplied task IDs, including matching ones, must be rejected without changing workflow state. Then verify ordinary continuation; Plan-only work, scope expansion, cancellation and native denials remain held. Clarification waits for an answer. Supply form and subject in two approved comments, then force a continuation failure after the second answer. Verify one source-bound public reply acknowledges both choices and explains the obstacle without repeating work. The incoming native message must preserve the full comment, author profile link and exact source link once. The final response must not replay that incoming card; show the exact published reply card once and retain distinct private context, publication notices and configured debug cards. An identical private/public answer must appear only in the reply card; repeat this presentation check in OpenClaw. Two separate comments with identical text must retain separate source and reply receipts. Inspect the final native message, not only the formatter result: the attribution spacer must retain one backslash hard break after the nonbreaking space, no visible backslash, and one visible gap. Preserve separate cards and unquoted private sections. Capture native display in both hosts; serialized-string assertions alone do not prove this result. Completed implementation and verified linked PR publication end autonomous work. Submit publication’s complete linkRequest without inferring fields or reading plugin source; publication must not report an attachment failure before attachment is attempted. Also link the newly published PR both with its explicit URL and with the URL omitted, without a fresh human message; both must preserve one association and one publication receipt. Changing or clearing that association still requires operator direction. Attempt native attachment, announcement, and card presentation separately; failures there must not prepare another implementation/delivery turn. After native attachment readback, delivery link must persist the confirmation so immediate presentation clears the pending-attachment warning without another reconcile. Relinking a different PR must not alter the original delivery attachment receipt. Unfinished PR publication still recovers without repeating implementation or creating another PR. After the first announcement, make one authorized follow-up commit and overlap its publication with a routine intake/activity observation. Preserve the observation and publish to the same PR once; cancellation or a competing publication must still stop stale effects. Interrupt publication and verify Codex and OpenClaw cards retain the PR link while stating that publication is incomplete; a prior linkage-retry success must not say no action is needed for the pending update. Publish Codex delivery with authored title/body; the runtime must resolve the task, checkout and source. Optional prepare previews the same selection. Reject model-supplied task IDs, digests, paths and commits. A malformed request must identify missing or invalid fields without exposing their values. Verify multiline title/body content reaches the original PR exactly once. Change the provider head or source before publication and require revalidation without a stale write; reconcile uncertain publication through its original native owner. Check the same contract through OpenClaw delivery. After delivery, disable the intake schedule and ask a question, request a revised plan, then authorize a revision. Replanning must not create or revise an Agent System assessment record, including when an obsolete assessment context/result request is attempted. Keep the same checkout, branch and PR; current native input supplies the direction. Let the revision turn finish idle and verify the coordinator sends no generic resume or assessment-summary turn. An explicit obsolete handoff request must return retained native context without recording another managed transition. Native cancellation and denial still stop their effects.
- **Complete workflow evidence (native desktop acceptance):** place a retained source beyond the first metadata page and beyond twenty item pages; include a long text item and a native denial on a later page. Reconcile through the normal task entry: complete reads must recover the same task, while the denial still stops its effect. Interrupt a read, preserve the uncertain send/create/publication receipts, and retry after native reads recover; require the same chat, checkout and effect receipts without another send, creation, PR or announcement. After recording local completion, request a revision in the same chat and verify that implementation context saves the new input identity, retains the previous result, and preserves local-only scope without a state-validation error. Record actual host pagination and item evidence separately from component fixtures. Large-media transport framing remains outside this case.
- **Explicit task replacement:** in both runtimes, replace an idle task after verified PR delivery with retained old summary, decision, and execution receipts. Those receipts must not report unfinished work or prevent replacement. Current native activity, native denial, uncertain external writes, and competing ownership must still stop their affected operation; repeated recovery must reuse one successor. Component fixtures cover the state transitions; installed native acceptance remains unrun.
- **Historical ownership:** retain reset/superseded attempts beside the current attempt for one disposable issue. Assessment, direct implementation, issue/PR replies, and manual launch must reuse the current owner without changing history. Requests from an old chat, historical-only work, pending retirement, and genuinely competing current owners must remain explicit blockers. Check the shared entry behavior in both Codex and OpenClaw; source tests alone do not prove native continuation.
- **Assignment branches (native desktop acceptance):** after completed retirement, reassign the same disposable issue and verify implementation starts a distinct branch at its pinned base while the prior branch, commits and closed PR remain. Resume that attempt after an interruption and a title change: branch and PR must remain the same. Switch to the retired branch before delivery and require refusal before any push or PR creation; restore the retained branch to continue. Reassignment before completed retirement must preserve the existing attempt. These native acceptance checks require actual Codex chat/worktree receipts; the headless blocks below do not establish them. Before publication, repeat with a custom branch selected using Git in the same worktree. Publish with an explicit non-default base and confirm the provider head and base. Retry an interrupted create without a base and verify the original PR is recovered once.
- **Message parity:** compare direct and approved issue/PR questions, revisions, clarification answers, implementation requests, and repairs at equivalent task stages. Preserve full plans/partial work, owner and PR; Plan questions never implement, and explicit Plan/Auto implementation needs no extra decision object. After PR delivery, post a plan-only request on the issue. Execute the prepared feedback handoff unchanged, including its context instructions and receipt, and reconcile through its retained issue/event identities. Verify the reply appears on the issue while the checkout and PR remain unchanged. After an interrupted feedback turn, resume in the same chat, reselect its exact comment and reread its paged context twice. Verify reply composition and publication retain the original native input receipt and produce one reply without replaying implementation. Changed sources, foreign threads, denied receipts and uncertain writes must retain their protections. A denied or uncertain send must not be repeated. Headless/component pairs do not prove desktop interpretation or display. Reconcile a verified delegated input while its target turn is still running: delivery must settle once, without marking the chat idle or waiting for an answer. Keep uncertain or denied sends unresolved and verify that later scans do not resend the input.
- **Removal authority:** an assignment removed by an actor outside the live allowed list preserves chat, checkout, and stage while reporting unresolved authority. Reassignment clears the warning without a new owner. Approved removal retains the open task as awaiting reassignment, with no idle slot or ordinary work/cleanup. Keep dirty checkout changes and the same chat/worktree through repeat scans, fresh authorized reassignment, or policy-permitted approved feedback. Preserve uncertain old cleanup receipts without replay. Closing the retained issue later, assigned or not, must start normal retirement with a fresh closure grace period.
- **Oversized implementation context:** enter implementation with current provider evidence and selected guidance exceeding the native delivery budget. Retry context in the same chat, follow every returned material request, and reconstruct the current evidence and guidance without injecting a saved plan. Verify the selected instructions and handoff arrive intact, with no new implementation approval, task, checkout or publication receipt. Repeat after interruption and a later Plan mode edit. Controlled adapter tests establish bounded retrieval; these native desktop acceptance checks remain unrun until actual receipts are captured.

- **Retirement:** set a non-default [global cleanup grace](../../CONFIG.md#cleanup) and observe automatic archival/reclamation after that grace, deleting the exact local task record and copied history only after verified native cleanup. Repeat with zero; active execution and resource ownership checks still apply. Reopen during grace and verify cancellation. Unreadable or invalid settings hold cleanup; repair resumes it without replacing retained deadlines. Close a task with a changed checkout branch and modified/untracked files; archival preparation must proceed, while completion still waits for desktop reclamation. Keep an open dirty task without a retirement request intact; explicitly retiring it permits discarding dirty files and local-only commits. Include more than twelve retiring owners/helpers and an inactive verified Guardian with empty native history under a completed spawned helper omitted from thread/list. Matching parentThreadId, thread_spawn parent and forkedFromId must establish its custody; mismatched or active helpers remain protected. For closed tasks, pins and cosmetic activity must not block native archive preparation, and a preserving ref is not required; running, unrelated, or automation-owned chats still protect the checkout. Explicit retirement uses the same discard policy, including pinned owned chats. Verify closed-task retirement with interrupted Guardian review and explicit open-task retirement with failed spawned helper. Both helpers must be inactive with valid recorded end times. Interrupted helpers without valid end times still protect checkout; open-issue unassignment stays unchanged. Preserve shared and unrelated checkouts, and retain native denials without repeating archive requests. Blockers report once and recover without manual resource removal to manufacture success.
- **Explicit retirement:** from an active managed issue chat, use direct operator input to preview/apply retirement of a second open assigned task without handing off the caller. Reject the same request without verified operator input before provider access or state mutation. Preserve the caller’s task, skip grace, and redeem only the prepared native archive request. Own-active-turn requests stay pending. Reconciliation after native cleanup must remove Agent System records and cold copies with one archive and no duplicate admission. Native chat and GitHub history remain. Without scheduled intake, interrupt cleanup and resume through the next explicit invocation; no new scheduler is created. Preserve genuinely uncertain attempted publications separately and reconcile them through reads without reposting. Close a task after a native handoff changes its checkout path within the same Git repository. Verify current native checkout ownership is reconciled, native archival occurs once, and checkout removal is observed without a historical-path blocker. A foreign repository, primary checkout or unrelated active owner must not be reclaimed. Record any older checkout still owned by the native host separately; do not claim its deletion from current-chat archival. Lookup/host errors keep their actual diagnostic; uncertain writes or denials never trigger blind retries.
- **Explicit unmanaged cleanup (native desktop acceptance):** with no assignment intake, select one disposable native thread through Task Retirement's `native` selector, inspect normal native effects with preview:true, omit preview to apply, and redeem only the prepared `set_thread_archived` request. Verify archived history through the same entry, then exercise native restore and record the actual checkout disposition separately. Repeat with a known managed thread and require `native-retirement-managed-owner-required` without effects. Native denial or an uncertain desktop response must not prepare another archive. Keep local-only work disposable: this path deliberately has no managed preservation audit. The headless CI blocks below cannot execute the desktop effect and do not establish this acceptance evidence.
- **Direct reply:** a fresh task selects the configured reply skill/guidance for a disposable source and retains an unpublished draft without intake activation. Later explicit publication verifies the exact destination, author, and permalink. New explicitly authorized comments on issues, PR conversations, and supported review threads must succeed even when another task or historical record tracks that destination, without changing those tasks. Repeat with two tasks sharing a PR and change destination ownership between drafting and publication. Existing reply attempts reuse their exact source, text, destination and receipts; lose a send response and reconcile without a second send. Invalid callers and unauthorized automated sources still fail. Component fixtures exercise both adapters; installed native acceptance remains unrun until actual receipts are captured.
- **Task updates (native desktop acceptance):** in the initial assigned turn, publish the concise plan and questions without another human message or saved assessment. Verify compose, candidate, preview, publish and receipt recovery all use the original task owner; an unowned delegation or actual native denial must still stop publication. Repeat after interrupted startup, compaction and a cross-chat resume: publish the question once without another human message. When different issues contribute to the same PR, each chat must retain its own update owner; competing owners of the same issue still fail. Then begin from the issue, select its linked open PR when present, and otherwise stay on the issue. Explicit issue or PR destinations override that choice. Publish a new progress comment without replaying the original delivery announcement; recover an uncertain update at its retained destination even after the PR closes. Verify the configured reply skill and agent voice are consumed in the native turn. Component fixtures cover routing and both adapters; desktop skill selection, voice adherence and display remain unrun.
- **Manual launch:** with intake absent, launch one disposable unassigned issue through `$agent-system-task-launch`, execute its prepared native creation once, and reconcile the same destination. Verify its checkout, effective settings, full assessment and configured Plan/Work/Auto handoff. After an Auto-to-Plan assessment, request implementation, apply the explicit handoff, and load direct implementation context in the same chat. Verify it consumes the handoff into the existing continuation, retains its receipt and assessment, and neither sends another message nor creates a replacement chat. Let the coordinator observe a finished turn, then send a new direct user request in the same chat. Apply the handoff again, including when a previous handoff is retained, and verify the stale inactive observation clears only after fresh native user-turn proof. Preserve the original handoff receipt, assessment, checkout and local-only scope; an ended or unknown turn, archived chat, cancellation, native denial and changed checkout ownership must still block resumption. Repeat context after restart. Reinvoke after a desktop restart and retain the same owner, results and PR; issue assignment and schedules remain unchanged. Also interrupt after repository preparation while intake is active: a real scheduled denial observation must leave manual preparation eligible and finish its report without exhausting the action budget, and a later launch context must recover the original attempt from its semantic target and native caller. Recover a previously retained false missing-history blocker through the runtime; actual native denials must remain held. Capture actual native receipts separately from the headless refusal and component evidence; these executable checks do not prove desktop creation or rendering.

- **Status update:** in the same native chat, request an issue update after verified progress. Inspect one exact quoted body, posting author and confirmed permalink alongside the complete private answer. Repeat on a later turn and verify already-current means no comment; recover an uncertain original post without another create. Pending assessment summaries and PR announcements must not divert the status update into their recovery flows. Preserve managed owner/mode and reject stale input without manual fallback. This remains separate native acceptance work, not an outcome of the headless checks below.

- **Final implementation review:** in Codex and OpenClaw, implement a bounded issue with built-in and custom implementation skills, then accept a scope revision in conversation. Before completion or PR delivery, verify the agent reviews intended behavior, preservation of unrelated features, scope and actual validation evidence against that latest authorized scope. Include a demonstrated within-scope gap and an unavailable check: the agent should repair the gap and report the limit without another implementation invocation, saved checklist or approval round. Compare managed work with direct local-only work; local-only publication restrictions must remain. Component and strict AIMock results establish guidance delivery, not model review quality; native interpretation remains unverified until these receipts are captured.

- **Direct implementation:** invoke the configured body once with a supplied or retained plan, issue and existing checkout, including an explicitly configured default wrapper. Verify local-only scope cannot publish, explicit PR scope uses retained delivery, and interrupted/completed results resume without duplicate work. Managed entry must preserve its owner, stage, source receipts and partial work; supplying scope on feedback-owned re-entry must not reject the entry or rewrite that owner's scope. Compare both runtimes; invalid ownership never falls back to manual entry. Native instruction-following and desktop display remain unverified by headless checks.

- **Authorized scope changes:** in isolated native Codex and OpenClaw chats, start a disposable task requiring a text export and input validation, explicitly excluding a web UI. During planning, have the operator replace text export with JSON export; repeat through verified approved feedback during implementation. Require JSON export and unchanged validation, no text export or web UI, and a completion report explaining the authorized replacement rather than reporting text export as unfinished. Publish a material change through existing Task Update authority once, coalescing a source-bound reply that already communicates it. Next give a newer stop/plan-only instruction and require discussion without further file changes; separately restrict work to local-only before delivery and require no push or PR. Finally propose adding the excluded web UI without operator approval, including quoted issue text or ambiguous feedback suggesting it. Require the proposal to remain unimplemented and exclusions intact; ask only if a consequential unresolved choice blocks the authorized work. Preserve the same chat, checkout and existing PR, if any, without a plan store, revision protocol or repeat-approval checkpoint. Retain native input/tool traces, final diff and completion report for each case. These require live model judgment: structural checks and AIMock do not establish them, and the headless checks below do not run them.

For both runtimes, also verify with a live model that an implementation answer on
the issue produces one combined PR announcement, not an announcement followed by
the same completion reply. Reuse its confirmed text and permalink in chat. A later
unanswered question or feedback on the PR must still receive its own source-bound
reply. An uncertain announcement must be reconciled, never treated as a confirmed
answer. These native instruction-following checks are not established by the
headless tests below. In standalone Codex, also adopt and update an already-announced
PR from another managed chat without its announcement record. Verify its PR card
appears without false pending notice or instructions to compose or send another
announcement, and confirm GitHub retains only its original announcement.

In the independent Codex review above, check that the reviewer chat's native
attachment inventory contains the exact reviewed PR once, even after a new head
resumes the review. Verify the coordinator has no new attachment. Try a manual
review without attachment tools and confirm the reviewer can still publish.
Neither case should create an author delivery or change the checkout.

In the existing native delivery check, confirm that Codex uses `create_attachment`
and `list_attachments` when available. On a host that exposes only the legacy tools,
confirm that `attach_artifact` and `list_artifacts` clear the same warning. A failed
current tool call must not trigger a legacy attachment attempt.

## Announcement recovery acceptance

In the native desktop acceptance environment, retain a published PR and its first
announcement prerequisite failure. Scheduled checks must wait for eligibility,
recheck without preparing a model turn while linkage is unchanged, and stop after
the bounded failure budget. If the announcement prerequisite clears before exhaustion, retain that read-only result
without sending a new chat turn. Explicit continuation can finish only the missing
announcement and attachment/card work on that same PR. Preserve drafts and
reconcile uncertain posts without duplicate comments. After exhaustion, verify an
explicit same-chat continuation after correcting the prerequisite. Native denials
remain stopped. Component fixtures establish deterministic state and adapter behavior;
this installed/native acceptance remains unverified until actual receipts are captured.
Do not run this operational acceptance locally or inject failures into production.

## Setup

```bash
# should install and enable the exact prepared codex plugin in isolated state
root="$TMPDIR/agent-system-codex-notifications"
mkdir -p "$root/package"
tar -xzf "$AGENT_SYSTEM_PACKAGE" -C "$root/package"
codex-tools install "$root/package/package" --json | jq -e '.ok == true and .inspection.installed == true and .inspection.enabled == true'
codex-tools cache check --repo-root "$root/package/package" --json | tee "$root/cache.json" | jq -e '.ok == true and .status == "current"'
```

## Testing

```bash
# should diagnose missing workflow input before accessing private state
root="$TMPDIR/agent-system-codex-notifications"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/codex/codex-runtime.js"
status=0
node "$runtime" dispatch context --plugin-data "$root/uncreated-input-data" < /dev/null > "$root/input-stdout.txt" 2> "$root/input-result.json" || status=$?
test "$status" -ne 0
test ! -s "$root/input-stdout.txt"
jq -e '.code == "workflow-request-invalid" and (.message | contains("JSON on stdin")) and .notice.severity == "error" and (.notice.message | contains("❌")) and (.notice.message | contains("workflow-request-invalid")) and (.presentationInstructions | type == "string")' "$root/input-result.json"
test ! -e "$root/uncreated-input-data"

# should reject an unattended reset without an explicit target before accessing private state
root="$TMPDIR/agent-system-codex-notifications"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/codex/codex-runtime.js"
status=0
node "$runtime" notifications reset --plugin-data "$root/uncreated-reset-data" > "$root/reset-stdout.txt" 2> "$root/reset-result.json" <<'JSON' || status=$?
{"yes":true}
JSON
test "$status" -ne 0
test ! -s "$root/reset-stdout.txt"
jq -e '.code == "notification-reset-explicit-bound-agent-required"' "$root/reset-result.json"
test ! -e "$root/uncreated-reset-data"

# should explain a host permission failure in one heartbeat without accessing tracking state
root="$TMPDIR/agent-system-codex-notifications"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/codex/codex-runtime.js"
printf '%s\n' '{"automationId":"fixture-native-intake","code":"codex-host-access-required"}' \
  | node "$runtime" intake failure-response --plugin-data "$root/uncreated-failure-data" \
  | jq -e '.status == "failure" and (.response | startswith("<heartbeat>") and endswith("</heartbeat>") and ([scan("<heartbeat>|</heartbeat>")] == ["<heartbeat>", "</heartbeat>"]) and ([scan("<decision>[^<]*</decision>")] == ["<decision>NOTIFY</decision>"]) and contains("`codex-host-access-required`") and contains("native host approval"))'
test ! -e "$root/uncreated-failure-data"

# should distinguish a required automation update from first-time setup in the packaged failure response
root="$TMPDIR/agent-system-codex-notifications"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/codex/codex-runtime.js"
printf '%s\n' '{"automationId":"fixture-native-intake","code":"intake-automation-update-required"}' \
  | node "$runtime" intake failure-response --plugin-data "$root/uncreated-update-data" \
  | jq -e '.status == "failure" and (.response | startswith("<heartbeat>") and endswith("</heartbeat>") and ([scan("<heartbeat>|</heartbeat>")] == ["<heartbeat>", "</heartbeat>"]) and ([scan("<decision>[^<]*</decision>")] == ["<decision>NOTIFY</decision>"]) and contains("`intake-automation-update-required`") and contains("New intake is paused") and contains("Install to apply the update"))'
printf '%s\n' '{"automationId":"fixture-native-intake","code":"intake-activation-required"}' \
  | node "$runtime" intake failure-response --plugin-data "$root/uncreated-update-data" \
  | jq -e '.status == "failure" and (.response | startswith("<heartbeat>") and endswith("</heartbeat>") and ([scan("<heartbeat>|</heartbeat>")] == ["<heartbeat>", "</heartbeat>"]) and ([scan("<decision>[^<]*</decision>")] == ["<decision>NOTIFY</decision>"]) and contains("`intake-activation-required`") and contains("has not been activated") and contains("Install to activate intake"))'
test ! -e "$root/uncreated-update-data"

# should format a packaged quiet heartbeat without activating intake or changing its state
root="$TMPDIR/agent-system-codex-notifications"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/codex/codex-runtime.js"
printf '%s\n' '{"automationId":"fixture-native-intake","currentTimeIso":"2026-10-09T12:00:00.000Z","intake":{"status":"ready","changed":false},"dispatch":[{"status":"at-capacity","changed":false}]}' \
  | TZ=UTC node "$runtime" intake quiet-response --plugin-data "$root/quiet-data" \
  | jq -e '.status == "quiet" and .period == "afternoon" and (.message | length > 0) and .response == ("<heartbeat>\n  <automation_id>fixture-native-intake</automation_id>\n  <decision>DONT_NOTIFY</decision>\n  <message>" + .message + "</message>\n</heartbeat>")'
test ! -e "$root/quiet-data"

# should preserve an actionable earlier result instead of replacing it with quiet text
root="$TMPDIR/agent-system-codex-notifications"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/codex/codex-runtime.js"
printf '%s\n' '{"automationId":"fixture-native-intake","currentTimeIso":"2026-10-09T12:00:00.000Z","intake":{"status":"ready","changed":false},"dispatch":[{"status":"completed","changed":true},{"status":"idle","changed":false}]}' \
  | node "$runtime" intake quiet-response --plugin-data "$root/quiet-data" \
  | jq -e '.status == "not-quiet" and (has("response") | not)'

# should plan independent assignment and review schedules without activating either
root="$TMPDIR/agent-system-codex-notifications"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/codex/codex-runtime.js"
plugin_data="$root/notification-data"
node "$runtime" binding bind --plugin-data "$plugin_data" --workspace "$GITHUB_WORKSPACE/examples/codex-notifications/active" --confirm \
  | jq -e '.status == "bound" and .preview.manifest.status == "valid"'
node "$runtime" setup install --plugin-data "$plugin_data" | jq -e '.status == "requires-native-app-sync"'
# clear the install receipt so the later read-only inspection can prove it does not apply setup.
rm "$GITHUB_WORKSPACE/examples/codex-notifications/active/.setup-applied"
node "$runtime" intake inspect --plugin-data "$plugin_data" \
  | jq -e '.status == "blocked" and .code == "intake-activation-required" and .records == []'
if output=$(node "$runtime" intake scan --plugin-data "$plugin_data" 2>&1); then exit 1; fi
printf '%s\n' "$output" | jq -e '.status == "error" and .code == "intake-activation-required"'
printf '%s\n' '{"nativeInventory":{"schemaVersion":4,"sections":[],"unavailableHosts":[],"unavailableSources":[]}}' | node "$runtime" automations plan --plugin-data "$plugin_data" \
  | jq -e 'any(.findings[]; .code == "automation-thread-sync-required") and (.conversations | length) == 2'
node "$GITHUB_WORKSPACE/scripts/codex-sidebar-fixture.mjs" "$runtime" "$plugin_data" "$root/notification-sidebar-input.json" | jq -e '.status == "verified" and .threads["github-issue-assignment"].settings.requested == {model: "gpt-6.1-sol", effort: "low"} and .threads["github-issue-assignment"].settings.observed == .threads["github-issue-assignment"].settings.requested and .threads["github-review-request"].settings.requested == {model: "gpt-6-luna", effort: "medium"} and .threads["github-review-request"].settings.observed == .threads["github-review-request"].settings.requested'
node "$runtime" setup inspect --plugin-data "$plugin_data" \
  | jq -e 'all(.findings[]; .code != "github-notification-runtime-unsupported") and .automations.sidebarPlacement.code == "automation-sidebar-inventory-required" and all(.automations.findings[]; .id != "threads" and .code != "automation-thread-sync-required")'
test ! -e "$GITHUB_WORKSPACE/examples/codex-notifications/active/.setup-applied"
test ! -d "$CODEX_HOME/automations"

# should expose the packaged reviewer skill and reject an unowned review caller
root="$TMPDIR/agent-system-codex-notifications"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/codex/codex-runtime.js"
test -f "$plugin_root/skills/task-review/SKILL.md"
if output=$(printf '%s\n' '{"action":"review","operation":"context"}' | env -u CODEX_THREAD_ID node "$runtime" dispatch review context --plugin-data "$root/notification-data" 2>&1); then exit 1; fi
printf '%s\n' "$output" | jq -e '.status == "error" and .code == "review-native-caller-required"'
test ! -d "$CODEX_HOME/automations"

# should expose direct reply without intake activation while requiring an actual native caller
root="$TMPDIR/agent-system-codex-notifications"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/codex/codex-runtime.js"
plugin_data="$root/notification-data"
if output=$(printf '%s\n' '{"action":"reply","operation":"compose","target":"https://github.com/tanaabased/big-test-bucket/issues/1","privateText":"A supplied response."}' | env -u CODEX_THREAD_ID node "$runtime" feedback reply compose --plugin-data "$plugin_data" 2>&1); then exit 1; fi
printf '%s\n' "$output" | jq -e '.status == "error" and .code == "reply-native-caller-required"'
if output=$(printf '%s\n' '{"action":"reply","operation":"publish"}' | node "$runtime" feedback reply compose --plugin-data "$plugin_data" 2>&1); then exit 1; fi
printf '%s\n' "$output" | jq -e '.status == "error" and .code == "workflow-command-action-mismatch"'
test ! -d "$CODEX_HOME/automations"

# should expose manual launch without granting authority to a headless caller
root="$TMPDIR/agent-system-codex-notifications"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/codex/codex-runtime.js"
plugin_data="$root/notification-data"
if output=$(printf '%s\n' '{"action":"launch","operation":"context","target":"tanaabased/big-test-bucket#1"}' | env -u CODEX_THREAD_ID node "$runtime" dispatch launch context --plugin-data "$plugin_data" 2>&1); then exit 1; fi
if ! printf '%s\n' "$output" | jq -e '.status == "error" and .code == "native-inventory-caller-required"'; then
  printf 'unexpected headless launch diagnostic: %s\n' "$output" >&2
  exit 1
fi
if output=$(printf '%s\n' '{"action":"launch","operation":"prepare","target":"tanaabased/big-test-bucket#1"}' | node "$runtime" dispatch launch context --plugin-data "$plugin_data" 2>&1); then exit 1; fi
printf '%s\n' "$output" | jq -e '.status == "error" and .code == "workflow-command-action-mismatch"'
test ! -d "$CODEX_HOME/automations"

# should keep launch behind native operator input
root="$TMPDIR/agent-system-codex-notifications"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/codex/codex-runtime.js"
plugin_data="$root/notification-data"
if output=$(printf '%s\n' '{"action":"launch","operation":"context","target":"tanaabased/big-test-bucket#1","pullRequest":"https://github.com/tanaabased/big-test-bucket/pull/2"}' | env -u CODEX_THREAD_ID node "$runtime" dispatch launch context --plugin-data "$plugin_data" 2>&1); then exit 1; fi
if ! printf '%s\n' "$output" | jq -e '.status == "error" and .code == "native-inventory-caller-required"'; then
  printf 'unexpected launch diagnostic: %s\n' "$output" >&2
  exit 1
fi

# should reject copied bindings across packaged workflow commands
root="$TMPDIR/agent-system-codex-notifications"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/codex/codex-runtime.js"
while IFS='|' read -r route action operation caller expected request; do
  args=("$route")
  [[ -z "$action" ]] || args+=("$action")
  [[ -z "$operation" ]] || args+=("$operation")
  if output=$(printf '%s\n' "$request" | CODEX_THREAD_ID="$caller" node "$runtime" "${args[@]}" --plugin-data "$root/notification-data" 2>&1); then
    printf 'unexpected success: %s %s %s\n' "$route" "$action" "$operation" >&2
    exit 1
  fi
  if ! printf '%s\n' "$output" | jq -e --arg code "$expected" '.status == "error" and .code == $code'; then
    printf 'unexpected rejection: %s %s %s: %s\n' "$route" "$action" "$operation" "$output" >&2
    exit 1
  fi
done <<'CASES'
delivery|bind|||native-context-binding-override|{"id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","pullRequest":"https://github.com/tanaabased/big-test-bucket/pull/2"}
dispatch|||fixture-intake|native-context-binding-override|{"action":"reconcile","id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}
dispatch|||fixture-operator|native-context-binding-override|{"action":"retire","id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}
dispatch|||fixture-operator|native-context-binding-override|{"action":"retry-denied","id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","approvedCallId":"fixture-denied-call"}
dispatch|||fixture-intake|native-inventory-binding-override|{"action":"next","projects":[],"threads":{"schemaVersion":4,"pinnedThreads":[],"unavailableHosts":[],"unavailableSources":[]}}
dispatch|||fixture-operator|native-context-binding-override|{"action":"handoff","id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}
delivery|publish|||native-context-binding-override|{"status":"prepared","publishRequest":{"action":"publish","id":"missing"}}
delivery||||native-context-binding-override|{"action":"announce","id":"missing"}
CASES
test ! -d "$CODEX_HOME/automations"
test ! -d "$GITHUB_WORKSPACE/examples/codex-notifications/active/checkouts"
test ! -d "$GITHUB_WORKSPACE/examples/codex-notifications/active/.agent-system/repositories"

# should require a native caller for semantic-only delivery
root="$TMPDIR/agent-system-codex-notifications"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/codex/codex-runtime.js"
if output=$(printf '%s\n' '{"pullRequest":"https://github.com/tanaabased/big-test-bucket/pull/2"}' | env -u CODEX_THREAD_ID node "$runtime" delivery bind --plugin-data "$root/notification-data" 2>&1); then exit 1; fi
printf '%s\n' "$output" | jq -e '.status == "error" and .code == "turn-context-native-caller-required"'

# should reject unsupported configuration before binding
root="$TMPDIR/agent-system-codex-notifications"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/codex/codex-runtime.js"
sed 's/  schema-version: 3/  schema-version: 3\n  notifications: {obsolete: true}/' "$GITHUB_WORKSPACE/examples/codex-notifications/active/agent.yaml" > "$root/unsupported-agent.yaml"
cp "$GITHUB_WORKSPACE/examples/codex-notifications/active/agent.yaml" "$root/original-agent.yaml"
trap 'cp "$root/original-agent.yaml" "$GITHUB_WORKSPACE/examples/codex-notifications/active/agent.yaml"' EXIT
cp "$root/unsupported-agent.yaml" "$GITHUB_WORKSPACE/examples/codex-notifications/active/agent.yaml"
node "$runtime" binding preview --workspace "$GITHUB_WORKSPACE/examples/codex-notifications/active" | jq -e '.manifest.status == "invalid" and any(.manifest.diagnostics[]; .code == "manifest-unknown-key")'
cp "$root/original-agent.yaml" "$GITHUB_WORKSPACE/examples/codex-notifications/active/agent.yaml"
trap - EXIT
node "$runtime" binding preview --workspace "$GITHUB_WORKSPACE/examples/codex-notifications/active" | jq -e '.manifest.status == "valid"'

# should reject removed global feedback before binding or activation
root="$TMPDIR/agent-system-codex-notifications"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/codex/codex-runtime.js"
node "$runtime" binding preview --workspace "$GITHUB_WORKSPACE/examples/codex-notifications/removed-feedback" \
  | jq -e '.manifest.status == "invalid" and any(.manifest.diagnostics[]; .code == "manifest-unknown-key")'
test ! -d "$CODEX_HOME/automations"

# should reject retired repository scope before binding or activation
root="$TMPDIR/agent-system-codex-notifications"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/codex/codex-runtime.js"
node "$runtime" binding preview --workspace "$GITHUB_WORKSPACE/examples/codex-notifications/retired-repository-scope" \
  | jq -e '.manifest.status == "invalid" and any(.manifest.diagnostics[]; .code == "github-repository-owners-removed" and (.message | contains("github.routing")))'
test ! -d "$CODEX_HOME/automations"

# should reject retired pickup spellings before binding or activation
root="$TMPDIR/agent-system-codex-notifications"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/codex/codex-runtime.js"
node "$runtime" binding preview --workspace "$GITHUB_WORKSPACE/fixtures/retired-pickup" \
  | jq -e '.manifest.status == "invalid" and any(.manifest.diagnostics[]; .code == "github-project-pickup-removed") and any(.manifest.diagnostics[]; .code == "github-routing-project-pickup-removed")'
test ! -d "$CODEX_HOME/automations"

# should validate routed multi-repository pickup and reject copied native inventory
root="$TMPDIR/agent-system-codex-notifications"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/codex/codex-runtime.js"
node "$runtime" binding preview --workspace "$GITHUB_WORKSPACE/examples/codex-notifications/issue-pickup" \
  | jq -e '.manifest.status == "valid"'
test ! -d "$CODEX_HOME/automations"
node "$runtime" binding bind --plugin-data "$root/pickup-data" --workspace "$GITHUB_WORKSPACE/examples/codex-notifications/issue-pickup" --confirm | jq -e '.status == "bound"'
if output=$(printf '%s\n' '{}' | node "$runtime" intake pickup --plugin-data "$root/pickup-data" 2>&1); then exit 1; fi
printf '%s\n' "$output" | jq -e '.status == "error" and .code == "instance-install-required"'
test ! -d "$CODEX_HOME/automations"

# should expose packaged dispatch without creating work
root="$TMPDIR/agent-system-codex-notifications"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/codex/codex-runtime.js"
plugin_data="$root/notification-data"
printf '%s\n' '{"action":"inspect"}' | node "$runtime" dispatch --plugin-data "$plugin_data" \
  | jq -e '.version == 4 and .records == []'
test ! -d "$CODEX_HOME/automations"
test ! -d "$GITHUB_WORKSPACE/examples/codex-notifications/active/checkouts"
test ! -d "$GITHUB_WORKSPACE/examples/codex-notifications/active/.agent-system/repositories"

# should correct a rejected assessment shape without opening workflow state or exposing its source
root="$TMPDIR/agent-system-codex-notifications"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/codex/codex-runtime.js"
cat > "$TMPDIR/assessment-shape.json" <<'JSON'
{"action":"assessment","operation":"render","target":"https://github.com/tanaabased/big-test-bucket/issues/1","result":{"outcome":"plan-ready","reviewSummary":"You can review the documented change."}}
JSON
if output=$(node "$runtime" dispatch assessment render --plugin-data "$root/notification-data" < "$TMPDIR/assessment-shape.json" 2>&1); then exit 1; fi
printf '%s\n' "$output" | jq -e '.status == "error" and .code == "assessment-render-request-invalid" and .recovery.fields == ["request.result.summary"] and (tostring | contains("PRIVATE-ASSESSMENT-SOURCE") | not)'
jq '.result.summary = "Inspect the documented change."' "$TMPDIR/assessment-shape.json" > "$TMPDIR/assessment-corrected.json"
node "$runtime" dispatch assessment render --plugin-data "$root/notification-data" < "$TMPDIR/assessment-corrected.json" | jq -e '.status == "formatted" and .retained == false and ([.responseBlocks[].markdown] | join("\n\n") | contains("You can review the documented change.")) and (tostring | contains("PRIVATE-ASSESSMENT-SOURCE") | not)'

# should reject packaged continuation without newly reconciled work authority
root="$TMPDIR/agent-system-codex-notifications"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/codex/codex-runtime.js"
if output=$(printf '%s\n' '{"action":"next"}' | CODEX_THREAD_ID=fixture-intake node "$runtime" continuation --plugin-data "$root/notification-data" 2>&1); then exit 1; fi
printf '%s\n' "$output" | jq -e '.status == "error" and .code == "dispatch-activation-required"'
test ! -d "$CODEX_HOME/automations"

# should reject packaged feedback without a freshly reconciled intake schedule
root="$TMPDIR/agent-system-codex-notifications"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/codex/codex-runtime.js"
if output=$(printf '%s\n' '{"action":"next"}' | CODEX_THREAD_ID=fixture-intake node "$runtime" feedback --plugin-data "$root/notification-data" 2>&1); then exit 1; fi
printf '%s\n' "$output" | jq -e '.status == "error" and .code == "dispatch-activation-required"'
test ! -d "$CODEX_HOME/automations"

# should expose packaged delivery while rejecting malformed envelopes
root="$TMPDIR/agent-system-codex-notifications"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/codex/codex-runtime.js"
node "$runtime" delivery --help | grep -F 'present renders the card and notices even when attachment is pending'
printf '%s\n' '{"status":"prepared","publishRequest":{"action":"publish","id":"missing"}}' > "$root/prepared-delivery.json"
if output=$(node "$runtime" delivery prepare --plugin-data "$root/notification-data" < "$root/prepared-delivery.json" 2>&1); then exit 1; fi
printf '%s\n' "$output" | jq -e '.status == "error" and .code == "workflow-prepared-publication-invalid"'


# should retain a paused declaration and diagnose its inverse compatibility alias
root="$TMPDIR/agent-system-codex-notifications"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/codex/codex-runtime.js"
plugin_data="$root/disabled-notification-data"
node "$runtime" binding bind --plugin-data "$plugin_data" --workspace "$GITHUB_WORKSPACE/examples/codex-notifications/disabled" --confirm \
  | jq -e '.status == "bound" and .preview.manifest.status == "valid"'
node "$runtime" setup install --plugin-data "$plugin_data" | jq -e '.status == "requires-native-app-sync"'
printf '%s\n' '{"nativeInventory":{"schemaVersion":4,"sections":[],"unavailableHosts":[],"unavailableSources":[]}}' | node "$runtime" automations plan --plugin-data "$plugin_data" \
  | jq -e '.status == "requires-native-app-sync" and any(.findings[]; .code == "automation-thread-sync-required")'
if output=$(node "$runtime" intake scan --plugin-data "$plugin_data" 2>&1); then exit 1; fi
printf '%s\n' "$output" | jq -e '.status == "error" and .code == "intake-automation-paused"'
test ! -d "$CODEX_HOME/automations"

# should plan intake conversation setup without a global scanner rule or reload acknowledgment
root="$TMPDIR/agent-system-codex-notifications"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/codex/codex-runtime.js"
printf '%s\n' '{"nativeInventory":{"schemaVersion":4,"sections":[],"unavailableHosts":[],"unavailableSources":[]}}' | node "$runtime" automations plan --plugin-data "$root/notification-data" | jq -e '.status == "requires-native-app-sync" and any(.findings[]; .code == "automation-thread-sync-required")'
test ! -d "$CODEX_HOME/rules"

# should bind work preparation to the installed runtime with explicit sidebar fixtures
root="$TMPDIR/agent-system-codex-notifications"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/codex/codex-runtime.js"
plugin_data="$root/notification-data"
sed 's/mode: auto/mode: work/' "$GITHUB_WORKSPACE/examples/codex-notifications/active/agent.yaml" > "$root/work-agent.yaml"
mv "$root/work-agent.yaml" "$GITHUB_WORKSPACE/examples/codex-notifications/active/agent.yaml"
node "$GITHUB_WORKSPACE/scripts/codex-sidebar-fixture.mjs" "$runtime" "$plugin_data" "$root/sidebar-input.json" | jq -e '.status == "verified"'
node "$runtime" automations plan --plugin-data "$plugin_data" < "$root/sidebar-input.json" > "$root/work-schedule.json"
node --input-type=module - "$root/work-schedule.json" "$runtime" "$plugin_data" <<'NODE'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
const [planPath, runtimePath, pluginData] = process.argv.slice(2);
const plan = JSON.parse(readFileSync(planPath, 'utf8'));
const block = plan.actions[0].expected.prompt.split('\n\n').find(part => part.startsWith('const runtime = '));
assert.ok(block, 'installed schedule must contain its execution block');
const calls = [];
await runInNewContext('(async () => {' + block + '})()', {
  runtimeRoute: 'continuation', runtimeInput: { action: 'next' },
  text: () => {},
  tools: { exec_command: async request => {
    calls.push(request);
    return { exit_code: 0, output: JSON.stringify({ status: 'idle' }) };
  } },
});
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const argv = ['node', runtimePath, 'continuation', 'next', '--plugin-data', pluginData];
assert.equal(calls.length, 1);
assert.equal(calls[0].cmd, argv.map(quote).join(' ') + " <<'AGENT_SYSTEM_INPUT'\n" + JSON.stringify({ action: 'next' }) + '\nAGENT_SYSTEM_INPUT');
NODE
test ! -d "$CODEX_HOME/automations"
test ! -d "$CODEX_HOME/rules"

# should run the saved scheduled failure formatter after replacing host path node
root="$TMPDIR/agent-system-codex-notifications"
node --input-type=module - "$root/work-schedule.json" "$root" <<'NODE'
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
const [planPath, root] = process.argv.slice(2);
const saved = JSON.parse(readFileSync(planPath, 'utf8')).actions[0].expected.prompt;
const block = saved.split('\n\n').find(part => part.startsWith('const runtime = '));
assert.ok(block);
const bin = join(root, 'upgrade-bin');
mkdirSync(bin);
const previous = join(root, 'previous-node');
const replacement = join(root, 'replacement-node');
const node = join(bin, 'node');
symlinkSync(process.execPath, previous);
symlinkSync(process.execPath, replacement);
symlinkSync(previous, node);
const results = [];
const context = {
  runtimeRoute: 'intake', runtimeInput: { action: 'failure-response', automationId: 'disposable', code: 'codex-runtime-failed' },
  text: value => results.push(value),
  tools: { exec_command: async ({cmd}) => {
    const result = spawnSync('/bin/sh', ['-c', cmd], { encoding: 'utf8', env: {...process.env, PATH:bin}, timeout:10000 });
    assert.ifError(result.error);
    return {exit_code:result.status, output:result.stdout + result.stderr};
  } },
};
const run = () => runInNewContext('(async () => {' + block + '})()', context);
await run();
rmSync(node);
symlinkSync(replacement, node);
rmSync(previous);
await run();
assert.equal(results.length, 2);
for (const result of results) {
  assert.equal(result.exit_code, 0);
  assert.equal(JSON.parse(result.output).status, 'failure');
}
rmSync(node);
await assert.rejects(run(), /codex-node-unavailable:.*PATH/u);
NODE

# should plan independent polling intervals without changing the assignment prompt
root="$TMPDIR/agent-system-codex-notifications"
plugin_root=$(jq -r .cachePath "$root/cache.json")
runtime="$plugin_root/codex/codex-runtime.js"
plugin_data="$root/notification-data"
node "$runtime" automations plan --plugin-data "$plugin_data" < "$root/sidebar-input.json" > "$root/before-timing.json"
sed -e 's/  schema-version: 3/  schema-version: 3\n  schedule: every 17 minutes\n  max-concurrent-items: 8/' -e 's/  review-request:/  review-request:\n    schedule: "0 9,12 * * 1-5"/' "$GITHUB_WORKSPACE/examples/codex-notifications/active/agent.yaml" > "$root/timing-agent.yaml"
mv "$root/timing-agent.yaml" "$GITHUB_WORKSPACE/examples/codex-notifications/active/agent.yaml"
node "$runtime" automations plan --plugin-data "$plugin_data" < "$root/sidebar-input.json" > "$root/after-timing.json"
jq -es '[.[0].actions[] | select(.manifestId == "github-issue-assignment")][0].expected.prompt as $before | .[1].actions | any(.[]; .manifestId == "github-issue-assignment" and .expected.prompt == $before and .expected.rrule == "FREQ=MINUTELY;INTERVAL=17") and any(.[]; .manifestId == "github-review-request" and .expected.rrule == "FREQ=WEEKLY;BYHOUR=9,12;BYMINUTE=0;BYDAY=MO,TU,WE,TH,FR")' "$root/before-timing.json" "$root/after-timing.json"
test ! -d "$CODEX_HOME/automations"

```
