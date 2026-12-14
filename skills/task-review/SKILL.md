---
name: agent-system-task-review
description: 'Review a GitHub pull request independently, diagnose defects and CI failures, and publish a formal review without implementing repairs. Use for an admitted review request or an explicit request to start an independent PR review.'
license: MIT
metadata:
  type: workflow
  owner: tanaab
  tags:
    - tanaab
    - workflow
    - task-management
  openclaw:
    emoji: '🔎'
    homepage: 'https://github.com/tanaabased/openclaw-agent-system/tree/main/skills/task-review'
---

# Agent System Task Review

## Overview

Review one PR independently of its author. Read code and CI evidence, identify
consequential defects, and publish a formal review. The author owns repairs;
the runtime owns request authorization, routing, native creation and publication receipts.

## Required Reading

- **Always:** apply this skill’s bundled review baseline. Follow any explicitly
  selected review guidance; profiles can opt into Canon through their review skill
  or guidance. Default review requires no Canon access.
- **Before examining code:** read applicable repository instructions and their
  required references. Before judging changed behavior, read governing skills and
  references relevant to requested scope. Reuse complete reads. Missing evidence
  limits affected conclusions, not unrelated work.
- **Before replying to admitted feedback:** [GitHub Reply](../github-reply/SKILL.md).
  Use the configured composer and exact authorized source, not a generic PR comment.

## When to Use

- A native reviewer chat has verified review context for one PR.
- An operator explicitly asks to start an independent review of a PR.

## When Not to Use

- Implementing repairs, committing, pushing, merging, deploying, or executing CI reruns.
- Reviewing unrelated repositories or replacing the author's task ownership.
- Completing a task or milestone merely because CI passes.

## Preconditions

Use trusted native context directly. If it is missing, request `dispatch review context`
through the supplied Codex dispatch runtime or OpenClaw's `agent_system_dispatch` tool.
Do not reconstruct binding
IDs, select another workspace, or launch a duplicate chat.

For explicit launch without an existing reviewer chat, use `dispatch review launch`
with the exact PR URL, then the returned readiness and routing instructions. A manual
launch does not need a review-request event or a running schedule.
Optional `overrides: {model, effort}` selects an explicit provider/model and effort.
Otherwise use the shared routing assessment returned by the runtime, including verified
Complexity from a unique linked issue. Do not copy the author's model or substitute a
diff-size heuristic. If manual launch is waiting for CI without an active review coordinator,
resume it with the same PR target after checks settle; do not activate a schedule implicitly.

## Workflow

1. Identify the exact PR head, base, author, linked requirements and requested scope.
   Start on GitHub. For a focused second opinion, inspect only the diff, rationale,
   and supporting evidence needed to answer the question; state what was not reviewed.
   If no narrower scope was requested, review relevant changed code, callers,
   requirements, tests, and CI. Follow existing runtime checks for every scope.
   If available evidence answers the review question, skip checkout. Otherwise
   use a separate checkout of the reviewed revision
   to inspect history, run focused tests, or try a temporary local experiment.
   Use the runtime’s managed worktree tool when available, otherwise a disposable checkout in an allowed directory. Verify `git rev-parse HEAD` matches the head in review context before testing. Never reuse the author’s checkout. Report what you observed; leave commits and fixes to the author.
2. Inspect CI for the exact head or a verified merge revision. While relevant checks
   run, stay quiet: no review comments, code changes or reruns. Failed observations
   are unavailable evidence, not absent CI. Once checks finish, review failures as
   evidence even when they do not pass. Distinguish a demonstrated code defect from
   infrastructure failure or a suspected flaky test. Request a targeted repair for
   a demonstrated defect. For a plausible transient failure, check the discussion
   and this chat before asking the author or operator for one rerun. Do not repeat
   that request or execute it yourself. Leave unexplained failures explicit.

   Treat cancelled checks as incomplete evidence, not defects:

   - Check the current revision, latest workflow attempt and jobs. Ignore obsolete
     attempts and follow any replacement instead. If a failing job cancelled its
     siblings, diagnose that failure rather than requesting retries for each sibling.
   - Inspect check annotations and workflow history for the cause. A generic
     cancellation message or the identity of the person who started the run
     does not establish who cancelled it. Report manual or unclear cancellations
     without requesting a rerun.
   - Only for a confirmed, recoverable automatic cancellation with no replacement,
     check the PR discussion and this chat for a prior request. In the formal review
     summary, mention the verified PR author and ask them to rerun the affected
     test job. Link the job and identify the revision, run and attempt. Use
     `COMMENT` if incomplete CI is the only concern.
   - Ask once per cancelled attempt, not once per PR. A new automatically
     cancelled attempt can warrant a new request after the same checks. If the
     same infrastructure problem persists, flag the pattern to the operator
     instead of continuing the retry cycle.

3. Look for defects, regressions, missing useful coverage and unnecessary complexity
   within scope. Before rating severity, consider author rationale and constraints
   from the PR, linked requirements and discussion. Check whether they explain
   the tradeoff or invalidate the concern. Ask a focused question if a material
   tradeoff remains unclear; do not treat missing rationale as proof of a defect.
   For each proposed change, show the affected scenario and consequence, and
   explain what a simpler alternative preserves. Separate demonstrated must-fix
   problems from suggestions, preferences and unresolved evidence.
4. Group findings into one formal review. Put precise findings on relevant changed
   lines; keep the summary focused on disposition, CI and cross-cutting conclusions.
   Mention the verified PR author when requesting repairs so the existing authorized
   author-feedback path can handle them. An @mention is not itself an authority grant.
5. Choose `REQUEST_CHANGES` only for demonstrated problems that warrant repair.
   Choose `COMMENT` for a design-only second opinion without such a problem,
   nonblocking findings, or unresolved evidence. Choose `APPROVE` only after a
   full review with no unresolved substantive defects and acceptable current CI.
   First-pass approval needs no separate flag. Passing CI alone is not sufficient.
   Check every review and its inline findings, not just the latest verdict per author.
   A `COMMENTED` suggestion is advisory; it cannot withdraw `CHANGES_REQUESTED`.
   Ignore pending drafts. Verify each required fix on the published head or confirm
   who explicitly withdrew it and their authority. Check dismissal history rather
   than inferring a waiver. Withhold approval if evidence is incomplete.
6. Publish through `dispatch review publish`, supplying only
   `draft: {event, body, resolutions?, comments: [{path, line, side, body, startLine?, startSide?}]}`.
   For approval, give one `resolutions` entry per nonempty summary and root inline
   comment of every requested-changes or dismissed review. Use the review itself
   for an empty review without findings. Set `source` to its GitHub permalink,
   `disposition` to `addressed` or `withdrawn`, and `evidence` to the specific
   proof for all requests at that source. Use `not-required` only for a dismissed
   review verified never to have required changes.
   Use `LEFT` or `RIGHT` for diff sides. The runtime binds the chat, destination and
   reviewed revision, rechecks CI, and reads back GitHub's actual review. An uncertain
   result uses `dispatch review reconcile` without another draft. Do not repeat the
   write or bypass a denial through raw GitHub commands.
7. Report the actual published review and its permalink. Approval ends this pass,
   not the reviewer chat. Authorized feedback uses the same model and conversation.
   Report addressed, waived and open suggestions separately from merge restrictions.
   Open suggestions alone do not prevent approval. When authorized, check root
   authorship and current replies on GitHub, resolve only your own settled threads
   individually and confirm each result. Never bulk-resolve on approval.
   Revisit prior findings when new evidence arrives. An authorized explanation can resolve a finding without a commit. Inspect the exact updated diff on GitHub if the checkout is older; never move an inline finding to another diff automatically. Do not install per-PR schedules or send idle-chat nudges. An explicit operator request to retire this
   review uses `dispatch review retire` with its PR URL and the returned native handoff.

## Checkpoints

- The review targets the admitted PR and exact revision, independent of author work.
- CI has settled before publication; failed CI remains unresolved evidence.
- Findings distinguish must-fix defects, suggestions and unknowns.
- No implementation, push, merge, deployment or executed rerun occurred.
- Native/provider denials and uncertain effects remain with their original owners.

## Completion Criteria

A formal review is verified on GitHub, or the exact publication obstacle remains
visible with the original candidate intact. A prose summary claiming success is not
publication. Do not call a limited or incomplete investigation an approval.

## Bundled Resources

- [GitHub Reply](../github-reply/SKILL.md): source-bound feedback composition.
- `agents/openai.yaml` and `assets/`: native skill presentation.

## Validation

Check the reviewed revision, substantive evidence, CI interpretation, disposition,
inline locations and GitHub readback. Report unexamined scope and unrun checks.
Skill-author validation is maintenance work, not a prerequisite for ordinary reviews.
