# CLI Presentation

This is the authoring contract for Agent System-owned terminal output. Apply it
before adding or changing a command, table, setup preview, or diagnostic.

## Owned Prose and Literal Data

Author command-owned headings, labels, sentences, consent text, and help
descriptions in lowercase at their source. This includes `messages`, `error`,
`warning`, and `info`. Never lowercase a completed output string. Preserve exact
paths, identifiers, environment names, command snippets, timestamps, external
errors/output, and JSON data. Shared lifecycle messages and manifest diagnostics
are raw result data, not casing templates; preserve them in both modes. When a
command owns human guidance that also appears in JSON, author a separate human
fragment rather than changing the serialized value. OpenClaw-rendered help
internals and delegated output remain host-owned.

## Doctor and Install Lifecycle Rows

Keep the first column a stable lowercase kebab-case category, never a display
name or masked identifier: `session-dispatch-credential`, `github-channel-intake`,
and one `automation` row per job. Keep status in its own column; do not repeat a
healthy status in the details. Doctor and Install, including completed outcomes
on partial failure, use the same human projection.

Show nonempty sections in order: system & agent, environment, tools & access,
storage, notifications, automations. Use bold colored headings with a dim rule,
not colored check IDs. Keep one set of column widths across sections. Sort the
display copy by component, then step ID or displayed automation name. Preserve
the order of tied rows, operations and JSON results.

Count displayed statuses above the sections. Use the same style for each count
and its row: regular green for healthy, bold teal for created, updated and
removed, yellow for manual, drift and warning, red for blocked, and dim for
unchanged, skipped and neutral. Use cyan for the partial summary marker and
for unavailable checks and deferred operations. Give one informational Gateway
recovery message per affected command. Bold the component on attention rows. Keep
unchanged and healthy details dim. Use plain labels such as `database:` and
`path:` instead of Markdown punctuation. Keep unrecognized external text intact.

Put unquoted literal names and labeled identifiers in the detail column:
`name: ISSUE ASSIGNMENTS; mode: persistent; thread: ***9c31; outcome: reused`.
Doctor and Install use the returned scheduler-derived `automationName`, uppercase
without emoji, with an automation-ID fallback when no scheduler name is available.
Never substitute a destination chat name for a job identity. Render routing from
structured result fields, including completed Install outcomes before a failure.
Do not display a masked automation declaration id that merely repeats its name.
Show a masked native thread only when one exists; command jobs have no thread.
The session dispatch credential uses `name: Agent System` and a masked `device`.
Mask identifiers to `***` plus their last four characters, including repeated
references in recovery commands. JSON retains full identifiers and raw results.

Put the known name, ID, or resource first in Doctor details, before its condition
and settings. Keep healthy automation rows quiet: omit routine requested/observed
model and effort comparisons. Show settings for drift, unsupported selections, or
another actionable settings condition; for drift, show only differing requested
settings. Keep complete observations in JSON, including matching values.

For example, a healthy row's details read
`name: ISSUE ASSIGNMENTS; mode: persistent; thread: ***9c31; outcome: reused`.
With effort-only drift, details begin
`name: ISSUE ASSIGNMENTS; condition: automation-thread-model-drift; effort: requested: high; observed: medium`.
Do not repeat the matching model in that drift row.

Author new human fragments in lowercase, preserving literal names and external
errors. Do not lowercase whole result messages or identifiers to enforce style.
Existing shared lifecycle prose remains literal data unless explicitly projected.

## Palette

Use `createCliStyles` in `cli/output.ts`; callers must not define ANSI escapes or
private palettes. Brand hues follow [Tanaab Theme](https://github.com/tanaabased/theme/blob/main/styles/vars.scss).
Semantic colors use the terminal's own ANSI palette so they match its theme.

| Role                         | Style     | Color                         |
| ---------------------------- | --------- | ----------------------------- |
| Actions and selected entries | `action`  | Tanaab green `#00c88a`        |
| Targets and destinations     | `target`  | Tanaab pink `#db2777`         |
| Agent setup accent           | `accent`  | Tanaab light pink `#e25292`   |
| Success                      | `status`  | Terminal green                |
| Warning and drift            | `warning` | Terminal yellow               |
| Failure                      | `error`   | Terminal red                  |
| Information                  | `notice`  | Terminal cyan                 |
| Supporting detail            | `field`   | Dim terminal foreground       |
| Skipped status               | `field`   | Dim terminal foreground       |
| Section titles               | `bold`    | Uncolored terminal foreground |

Color labels, statuses, and focal targets—not entire explanations. Healthy and
unchanged explanations are quiet; attention rows remain readable and emphasize
their component and status. Never force a terminal background. Respect color
detection, `NO_COLOR` precedence, and `FORCE_COLOR`; no-color output retains the
same content and layout.

## Spacing

- Keep result tables flush left with a blank line above and below. Use two
  spaces between aligned columns, measuring terminal cells rather than string
  length. Do not indent the whole table as though it were a nested list.
- Use explicit `rowPadding: 0 | 1` through the shared table helper. Compact
  summaries and grouped Doctor and Install reports use `0`, with a blank line
  between sections. Other lifecycle tables default to `1` blank line between
  logical rows. Keep wrapped lines within a row together. Keep the workspace
  footer flush left and precede it with a blank line.
- Separate setup steps with a blank line, indent step labels by two spaces and
  check/apply details by four. Preserve full commands, timeouts, and step order.
- Separate message blocks with a blank line. Indent message bodies by two spaces.
- Wrap without losing words or literal command details. Stack table explanations
  at narrow widths; reduce indentation when necessary to keep content visible.

## One Diagnostic Section

Wrap command implementations with `presentCliCommand` in `cli/presentation.ts`.
Manifest and operation helpers submit structured notices through
`writeCliDiagnosticNotices` (or `writeCliError`); they must not write diagnostics
directly to stdout/stderr. Nested helpers join the same command collector.

The presenter emits one **messages** section on stderr after primary output,
including the table and workspace footer when available. It collects information,
warnings, errors, and recovery guidance together on success, early return,
cancellation, and failure. Order human messages error, warning, info, preserving
source order within each severity. Display internal `notice` as `info` without
renaming machine contracts or reordering JSON diagnostics. An empty collection produces no section. An early
failure without a result table still displays its messages. Do not suppress or
change severity to make output look healthy.

### Condition Identity and Grouping

A diagnostic block represents one collected condition, not one observation or
line of advice. Keep its explanation, safe technical detail, and remediation in
one `CliNotice`. Carry component, code, and relevant field, step, resource, and
occurrence context until final presentation; do not recover identity from prose.

Only producers may establish correlation with `condition`: its semantic key,
component, and every applicable scope must match exactly. A shared code or message
is not identity. Missing scope is not a wildcard. Use separate keys or occurrence
identifiers for different causes or attempts; without trustworthy correlation,
leave notices unkeyed and retain them separately.

The outer command collector merges proven repeated observations into presentation
copies. Retain complementary explanations and union safe details and remediation;
use the highest observed severity without absorbing unrelated notices. Preserve
first-observation order, then severity-sort only human rendering. JSON-mode stderr
keeps first-observation order. Never mutate service results to group diagnostics.

Keep primary table rows and JSON results intact. A Doctor finding in its table and
a corresponding manifest notice on stderr are intentional cross-surface evidence.
JSON stdout remains unchanged; plain stderr may group repeated observations but
must preserve codes, values, safe evidence, and recovery. Do not introduce
successful-operation notices into previously silent JSON paths. Provider details
must remain allowlisted and system causes redacted before entering the collector.

Interactive consent previews and prompts stay before mutation; they are not
diagnostic sections. Child-tool stdout/stderr remain pass-through streams, and
OpenClaw-owned help, logs, and prompt internals remain host-owned.

JSON stdout contains only the existing structured result. Diagnostics remain
plain stderr text without headings or ANSI; preserve codes, values, and exit
status. Styling must not change authorization, confirmation defaults, or actions.

## Verification

Capture stdout and stderr in one ordered event list. Check that manifest and
operation messages appear after primary output in one section, including partial
failure and declined consent. Separate stream arrays alone cannot detect the
warning-above-table regression. Also check color/no-color equivalence, narrow
wrapping, complete setup commands, JSON purity, and unchanged exit behavior.

Use real CLI functions with fixture-backed services for local styling previews;
label their data as illustrative. Do not invoke host installation or checks merely
to inspect formatting. Installed OpenClaw scenarios remain CI-owned unless the
operator explicitly authorizes their execution.
