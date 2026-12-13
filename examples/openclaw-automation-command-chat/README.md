# OpenClaw command-to-chat automation

Run a successful command and a failing command into a saved chat in each of
embedded OpenClaw and OpenClaw-hosted Codex, with a mock provider returning
reports through the real Gateway response path.

## What belongs here

- Shared persistent destination creation and reuse by command automations.
- Four separately quoted source cards and fallback diagnostics reaching the existing posting model.
- One bounded correction replacing merged cards and an escaped duplicate before terminal delivery.
- Corresponding durable reports after reconnect, without repeating commands.
- Report-time model selection with an effort different from the agent default.
- Hosted Codex report formatting without an unsupported prompt-hook tool allowlist.
- Compact visible report requests, with captured command evidence supplied privately to the formatter.

## What does not belong here

- Prompt scheduling: [prompt automation](../openclaw-automation-prompt/README.md).
- Raw command capture and descendant authority: [command automation](../openclaw-automation-command/README.md).
- Restart recovery and later prompt history: [recovery](../openclaw-automation-recovery/README.md).

## Notes

- Strict AIMock supplies both runtimes' provider responses with synthetic credentials and no live fallback. AIMock declines Responses WebSocket upgrades so hosted Codex falls back to HTTP with full request history. Commands, chat creation, report delivery, and history remain real; no live-model credential is required.
- Hosted Codex uses `gpt-5.5` from its native catalog. After install, capture the agent's catalog before and after provider refresh and require that model to be available through Codex; inference routing to AIMock alone does not establish runtime support.
- The fixture accepts only the expected captured streams and process outcome. Assertions verify the returned message in native history, not prose quality or browser rendering.
- The success mode emits four structured source cards, including an application warning on exit zero; failure mode keeps arbitrary output. Both runtimes call one script with a mode flag. Each command runs once per runtime. The mock first merges the cards and appends an escaped copy, then returns the literal body only after the replacement instruction. This adds one synthetic correction response per runtime, without another command run or restart. Mixed authored Markdown, empty-output, and timeout permutations remain in source tests.
- This proves report delivery, not model judgment or exhaustive native-tool interception. Source components exercise the blanket blocker and preserve the automation result after blocked attempts.
- Observation deadlines include CLI startup and RPC time.
- Native OpenClaw output hooks omit executed effort. Verify the model in the retained report and high effort in the mock provider's Responses requests; do not substitute requested settings for missing execution telemetry.

## Setup

```bash
# should create one reporting chat per runtime for both command declarations
export OPENAI_API_KEY=agent-system-aimock-test
export COMMAND_CHAT_EVIDENCE_PATH="$TMPDIR/command-chat-model.jsonl"
export COMMAND_CHAT_HOOK_TRACE_PATH="$TMPDIR/command-chat-hooks.jsonl"
# mock catalog discovery without changing the provider route's supported runtimes.
export NODE_OPTIONS="--import=$GITHUB_WORKSPACE/examples/openclaw-automation-command-chat/catalog-fixture.mjs"
openclaw-setup --workspace "$TMPDIR/main" --agent-system "$AGENT_SYSTEM_PACKAGE" --needs-secret-service --model openai/gpt-5.5
openclaw-aimock prepare --scenario openclaw-automation-command-chat
openclaw config set models.mode merge
# load the hosted harness at boot, before installation schedules codex work
openclaw config set plugins.entries.codex.enabled true --strict-json
openclaw config set memory.search.enabled false --strict-json
openclaw config set plugins.entries.codex.config.codexDynamicToolsLoading direct
openclaw config set plugins.entries.codex.config.appServer.command "$GITHUB_WORKSPACE/examples/openclaw-automation-command-chat/codex-hook-trace.mjs"
openclaw config set plugins.entries.codex.config.appServer.args '["-c","openai_base_url=\"http://127.0.0.1:4010/v1\"","app-server","--listen","stdio://"]' --strict-json
openclaw config set plugins.entries.agent-system.hooks.allowConversationAccess true --strict-json
# Publish the Codex model before boot so a model reload cannot race the reporting chat's effort patch.
openclaw config set agents.entries.command-chat-codex-tanaabot "$(jq -nc --arg workspace "$GITHUB_WORKSPACE/examples/openclaw-automation-command-chat/codex" '{workspace:$workspace,name:"Command Chat Codex Tanaabot",identity:{name:"Command Chat Codex Tanaabot"},model:{primary:"openai/gpt-5.5"},models:{"openai/gpt-5.5":{agentRuntime:{id:"codex"}}},thinkingDefault:"medium"}')" --strict-json
OPENCLAW_LOG_LEVEL=debug openclaw-gateway start
for runtime in openclaw codex; do
  workspace="$GITHUB_WORKSPACE/examples/openclaw-automation-command-chat"
  if test "$runtime" = codex; then workspace="$workspace/codex"; fi
  cd "$workspace"
  if ! openclaw agent-system install --yes --json; then
    grep -E 'sessions.patch|harness.*registered|config hot reload applied' "$(openclaw-gateway log-path)" | tail -n 12 | node "$(dirname "$(command -v openclaw-gateway)")/lib/redact-stream.mjs" >&2 || true
    agent=command-chat-tanaabot
    if test "$runtime" = codex; then agent=command-chat-codex-tanaabot; fi
    openclaw-fixture-gateway sessions.list --params "$(jq -nc --arg agent "$agent" '{agentId:$agent,archived:"all",includeLastMessage:false,includeDerivedTitles:false}')" --json | jq -c '[.sessions[] | {model,modelProvider,thinkingLevel,status,archived}]' >&2
    exit 1
  fi
  openclaw agent-system automations list --json > "$TMPDIR/chat-jobs-$runtime.json"
  jq -e '([.jobs[].routing] | unique | length) == 1 and all(.jobs[]; .routing | startswith("session:"))' "$TMPDIR/chat-jobs-$runtime.json"
done
for refresh in false true; do
  openclaw-fixture-gateway models.list --params "$(jq -nc --argjson refresh "$refresh" '{agentId:"command-chat-codex-tanaabot",provider:"openai",view:"all",refresh:$refresh}')" --json > "$TMPDIR/codex-catalog-$refresh.json"
  jq --arg refresh "$refresh" '{refresh:$refresh,providerOutcomes,models:[.models[] | select(.id == "gpt-5.5" or .id == "gpt-5.4-nano")]}' "$TMPDIR/codex-catalog-$refresh.json"
done
jq -e 'any(.models[]; .provider == "openai" and .id == "gpt-5.5" and .available == true and .agentRuntime.id == "codex")' "$TMPDIR/codex-catalog-true.json"
```

## Testing

```bash
# should retain both mock-formatted reports without rerunning their commands
trap 'result=$?; if test "$result" -ne 0; then grep -aF "automation command report fixture rejected:" "$TMPDIR/openclaw-aimock.log" | tail -n 12 >&2 || true; grep -aF "automation report hook:" "$(openclaw-gateway log-path)" | tail -n 60 >&2 || true; cat "$TMPDIR/command-chat-model.jsonl" >&2 || true; cat "$TMPDIR/command-chat-hooks.jsonl" >&2 || true; curl --silent --show-error --max-time 5 http://127.0.0.1:4010/proof/diagnostics >&2 || true; curl --silent --show-error --max-time 5 http://127.0.0.1:4010/proof/evidence >&2 || true; fi; exit "$result"' EXIT
for runtime in openclaw codex; do
  workspace="$GITHUB_WORKSPACE/examples/openclaw-automation-command-chat"
  model=aimock/gpt-5.5
  if test "$runtime" = codex; then workspace="$workspace/codex"; model=openai/gpt-5.5; fi
  cd "$workspace"
  chat=$(jq -er '.jobs[0].routing | sub("^session:"; "")' "$TMPDIR/chat-jobs-$runtime.json")
  for mode in success failure; do
    expected=ok
    reason='Exit 0'
    if test "$mode" = failure; then expected=error; reason='Exit 17'; fi
    run_id=$(openclaw agent-system automations run "$mode" --json | jq -er 'select(.status == "queued") | .runId')
    node "$GITHUB_WORKSPACE/scripts/wait-for-automation-run.mjs" "$mode" "$run_id" "$expected"
    deadline=$((SECONDS + 180))
    while test "$SECONDS" -lt "$deadline"; do
      remaining=$((deadline - SECONDS))
      test "$remaining" -gt 0 || break
      timeout --signal=TERM --kill-after=5 "$remaining" openclaw agent-system automations runs "$mode" --json > "$TMPDIR/report-$runtime-$mode.json"
      if jq -e 'any(.reports[]; .status == "delivered" or .status == "failed" or .status == "uncertain")' "$TMPDIR/report-$runtime-$mode.json" >/dev/null; then break; fi
      sleep 2
    done
    report_id=$(jq -er '.reports[0].executionId' "$TMPDIR/report-$runtime-$mode.json")
    openclaw-fixture-gateway chat.history --params "$(jq -nc --arg key "$chat" '{sessionKey:$key,limit:100,maxChars:100000}')" --json > "$TMPDIR/history-$runtime-$mode.json"
    jq -e --arg name "$mode" '[.messages[] | select(.role == "user") | .content | if type == "string" then . else [.[]? | select(.type == "text") | .text] | join("\n") end] | any(.[]; contains("> ⚙️ **" + ($name | ascii_upcase) + " COMMAND** ran · Preparing 📄 report · ") and contains($name) and (contains("<captured_result>") | not))' "$TMPDIR/history-$runtime-$mode.json"
    if ! jq -e --arg reason "$reason" --arg model "$model" --arg runtime "$runtime" '.reports | length == 1 and all(.[]; .status == "delivered" and .reason == $reason and (.messageId | type == "string") and .requested == {model:$model,effort:"high"} and .effective.model == .requested.model and .effective.harness == $runtime and (.effective.effort == null or .effective.effort == "high"))' "$TMPDIR/report-$runtime-$mode.json"; then
      jq '{id,reports}' "$TMPDIR/report-$runtime-$mode.json"
      jq --arg run "$report_id" '.messages[] | select(.__openclaw.runId == $run)' "$TMPDIR/history-$runtime-$mode.json"
      exit 1
    fi
    if test "$runtime" = openclaw; then
      curl --fail --silent --show-error http://127.0.0.1:4010/proof/reasoning | jq -e 'length > 0 and all(.[]; (.model == "gpt-5.5" or .model == "aimock/gpt-5.5") and .effort == "high")'
    fi
    jq -e '.reports[0] | (.completedAt | type == "string") and (.timing | ([.commandFinishedAtMs, .queuedAtMs, .submittedAtMs, .formatterStartedAtMs] | all(type == "number")) and .commandFinishedAtMs <= .queuedAtMs and .queuedAtMs <= .submittedAtMs and .queuedAtMs <= .formatterStartedAtMs)' "$TMPDIR/report-$runtime-$mode.json"
    message_id=$(jq -er '.reports[0].messageId' "$TMPDIR/report-$runtime-$mode.json")
    jq -er --arg id "$message_id" '.messages[] | select(.__openclaw.id == $id and .role == "assistant") | [.content[]? | select(.type == "text") | .text] | join("\n")' "$TMPDIR/history-$runtime-$mode.json" > "$TMPDIR/card-$runtime-$mode.md"
    cat "$TMPDIR/card-$runtime-$mode.md"
    grep -F '> ##' "$TMPDIR/card-$runtime-$mode.md"
    grep -F "$reason" "$TMPDIR/card-$runtime-$mode.md"
  done
  grep -F '> ## ⚠️ SOURCE ALPHA' "$TMPDIR/card-$runtime-success.md"
  for source in BETA GAMMA DELTA; do
    grep -F "> ## ✅ SOURCE $source" "$TMPDIR/card-$runtime-success.md"
  done
  grep -F '**Runner result:** ✅ success' "$TMPDIR/card-$runtime-success.md"
  node "$GITHUB_WORKSPACE/examples/openclaw-automation-command-chat/assert-report.mjs" "$TMPDIR/card-$runtime-success.md"
  if grep -F '&gt; ##' "$TMPDIR/card-$runtime-success.md"; then exit 1; fi
  if grep -F '\n' "$TMPDIR/card-$runtime-success.md"; then exit 1; fi
  grep -Fi delta "$TMPDIR/card-$runtime-failure.md"
  grep -F '❌' "$TMPDIR/card-$runtime-failure.md"
  test "$(wc -l < command.runs | tr -d ' ')" = 2
done
openclaw-aimock evidence --scenario openclaw-automation-command-chat --expected-evidence "$GITHUB_WORKSPACE/examples/openclaw-automation-command-chat/expected-evidence.json"

# should retain the same report messages through a fresh history connection
for runtime in openclaw codex; do
  chat=$(jq -er '.jobs[0].routing | sub("^session:"; "")' "$TMPDIR/chat-jobs-$runtime.json")
  openclaw-fixture-gateway chat.history --params "$(jq -nc --arg key "$chat" '{sessionKey:$key,limit:100,maxChars:100000}')" --json > "$TMPDIR/chat-reconnected.json"
  for mode in success failure; do
    message_id=$(jq -er '.reports[0].messageId' "$TMPDIR/report-$runtime-$mode.json")
    jq -e --arg id "$message_id" 'any(.messages[]; .__openclaw.id == $id and .role == "assistant")' "$TMPDIR/chat-reconnected.json"
  done
done
```
