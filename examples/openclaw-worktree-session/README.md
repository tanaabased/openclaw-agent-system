# OpenClaw Worktree Session Example

Enroll disposable SSH keys, prepare a remote managed checkout, and continue a native session there after Gateway restart without replaying input. Then open a fresh session in a declared local checkout, read GitHub repository details, and verify the branch lands in that checkout.

## What Belongs Here

- Authentication/signing key enrollment and reuse, with managed SSH remote selection.
- Canonical workspace guidance, identity, working directory, and exact input receipts across restart.
- A fresh session at a declared local checkout reads GitHub metadata and creates a branch in that checkout without a managed worktree.

## What Does Not Belong Here

- Local preparation, dirty reuse, and removal safety: [worktree](../openclaw-worktree/README.md).
- General runtime execution and approvals: [runtimes](../openclaw-runtimes/README.md) and [lifecycle approvals](../openclaw-lifecycle-approvals/README.md).

## Notes

- Strict AIMock drives the session probes; GitHub, SSH, the Gateway, and native session execution remain real. Only the generated account keys are removed.
- The two SSH-backed Git probes use the same manifest without the GitHub section or its token import. OpenClaw exec children cannot rely on inheriting the Gateway’s GitHub token. Restore the original manifest before testing the native GitHub tool.
- An explicit session label excludes automatic title generation. The continued turn must retain the original session and execute each input once.

## Setup

```bash
# should enroll disposable ssh keys for the managed remote workspace
openclaw-setup --workspace "$TMPDIR/main" --agent-system "$AGENT_SYSTEM_PACKAGE" --needs-ssh-key --yolo
openclaw-aimock prepare --scenario openclaw-worktree-session
sed -e "s|__GITHUB_REPOSITORY_ID__|$GITHUB_REPOSITORY_ID|g" -e "s|__GITHUB_RUN_ID__|$GITHUB_RUN_ID|g" -e "s|__GITHUB_RUN_ATTEMPT__|$GITHUB_RUN_ATTEMPT|g" "$GITHUB_WORKSPACE/examples/openclaw-worktree-session/agent.yaml" > "$TMPDIR/worktree-agent.yaml"
mv "$TMPDIR/worktree-agent.yaml" "$GITHUB_WORKSPACE/examples/openclaw-worktree-session/agent.yaml"
mkdir -p "$GITHUB_WORKSPACE/examples/openclaw-worktree-session/keys" "$HOME/.ssh"
cp "$HOME/.ssh/big-test-bucket-ssh" "$GITHUB_WORKSPACE/examples/openclaw-worktree-session/keys/id_ed25519"
cp "$HOME/.ssh/big-test-bucket-ssh.pub" "$GITHUB_WORKSPACE/examples/openclaw-worktree-session/keys/id_ed25519.pub"
cp "$GITHUB_WORKSPACE/fixtures/github.com.known_hosts" "$HOME/.ssh/known_hosts"
chmod 600 "$HOME/.ssh/known_hosts"
local_checkout="$GITHUB_WORKSPACE/examples/openclaw-worktree-session-local"
git init --quiet "$local_checkout"
git -C "$local_checkout" -c user.name=Fixture -c user.email=fixture@example.com -c commit.gpgSign=false commit --quiet --allow-empty -m seed
cd "$GITHUB_WORKSPACE/examples/openclaw-worktree-session"
openclaw agent-system install --yes --json | jq -e '.agentId == "worktree-tanaabot" and (.outcomes | any(.code == "add-github-ssh-keys") and any(.code == "add-github-ssh-signing-keys"))'
```

## Testing

```bash
# should reuse enrolled keys and prepare a remote worktree through managed ssh
cd "$GITHUB_WORKSPACE/examples/openclaw-worktree-session"
openclaw agent-system install --yes --json | jq -e '.outcomes | any(.code == "github-ssh-keys-unchanged") and any(.code == "github-ssh-signing-keys-unchanged")'
openclaw agent-system doctor --json | tee "$TMPDIR/openclaw-worktree-doctor.json"
jq -e '.findings | any(.component == "github" and .status == "healthy")' "$TMPDIR/openclaw-worktree-doctor.json"
probe_state="$GITHUB_WORKSPACE/examples/openclaw-worktree-session/.temp"
mkdir -p "$probe_state"
openclaw agent-system tool worktree -- prepare remote 306-runtime-context HEAD --clone-url https://github.com/tanaabased/big-test-bucket.git | tee "$probe_state/worktree-remote.json" | jq -e '.status == "created"'
cd "$(jq -er .path "$probe_state/worktree-remote.json")"
openclaw agent-system tool git -- remote get-url origin | grep -Fx git@github.com:tanaabased/big-test-bucket.git

# should rediscover the prepared checkout through its stored repository record
cd "$GITHUB_WORKSPACE/examples/openclaw-worktree-session"
worktree_path=$(jq -er .path "$PWD/.temp/worktree-remote.json")
openclaw agent-system tool worktree -- list remote | jq -e --arg path "$worktree_path" 'any(.[]; .path == $path and .status == "active")'

# should execute an ordinary worktree session with canonical agent context and identity
trap 'rc=$?; if [ "$rc" -ne 0 ]; then sh "$GITHUB_WORKSPACE/examples/openclaw-worktree-session/diagnose.sh" first "$step" "$rc" >&2 || true; fi; exit "$rc"' EXIT
step=select-git-manifest
manifest="$GITHUB_WORKSPACE/examples/openclaw-worktree-session/agent.yaml"
cp "$manifest" "$TMPDIR/worktree-with-github.yaml"
node --input-type=module -e 'import {readFileSync,writeFileSync} from "node:fs"; import {parse,stringify} from "yaml"; const path=process.argv[1]; const agent=parse(readFileSync(path,"utf8")); delete agent.github; delete agent.environment.set; delete agent.environment.required; writeFileSync(path,stringify(agent));' "$manifest"
step=openclaw-gateway-start
openclaw-gateway start
step=read-worktree-path
probe_state="$GITHUB_WORKSPACE/examples/openclaw-worktree-session/.temp"
worktree_path=$(jq -er .path "$probe_state/worktree-remote.json")
step=sessions.create
openclaw-fixture-gateway sessions.create --params "$(jq -nc --arg cwd "$worktree_path" '{key:"agent:worktree-tanaabot:dashboard:worktree-leia",agentId:"worktree-tanaabot",label:"Worktree execution fixture",cwd:$cwd}')" --json > "$TMPDIR/worktree-session.json" || {
  rc=$?
  jq -c '.error | {type, code, message}' "$TMPDIR/worktree-session.json" >&2 || true
  openclaw-diagnostics --debug >&2 || true
  exit "$rc"
}
jq -e '{ok, runStarted, sessionIdPresent: (.sessionId | type == "string"), responseFields: keys} | if .runStarted == false and .sessionIdPresent then true else error("sessions.create: " + tojson) end' "$TMPDIR/worktree-session.json"
step=read-session-id
session_id=$(jq -er .sessionId "$TMPDIR/worktree-session.json")
step=send-and-wait
sh "$GITHUB_WORKSPACE/examples/openclaw-worktree-session/send-and-wait.sh" "$(jq -nc --arg id "$session_id" '{sessionKey:"agent:worktree-tanaabot:dashboard:worktree-leia",agentId:"worktree-tanaabot",sessionId:$id,message:"Execute the worktree first probe.",queueMode:"followup",deliver:false,expectedLeafEntryId:null,idempotencyKey:"worktree-first"}')"
step=probe-receipt
grep -Fx verified "$probe_state/worktree-first.receipt"
step=probe-directory
test "$(cat "$probe_state/worktree-first.pwd")" = "$worktree_path"

# should continue the same worktree session after restart without replaying its first turn
trap 'rc=$?; if [ "$rc" -ne 0 ]; then sh "$GITHUB_WORKSPACE/examples/openclaw-worktree-session/diagnose.sh" continued "$step" "$rc" >&2 || true; fi; exit "$rc"' EXIT
step=openclaw-gateway-stop
openclaw-gateway stop --timeout 340
step=openclaw-gateway-start
openclaw-gateway start
step=read-session-id
session_id=$(jq -er .sessionId "$TMPDIR/worktree-session.json")
step=chat.history
leaf=$(node "$GITHUB_WORKSPACE/examples/openclaw-worktree-session/read-resumed-leaf.mjs" "$session_id")
step=send-and-wait
sh "$GITHUB_WORKSPACE/examples/openclaw-worktree-session/send-and-wait.sh" "$(jq -nc --arg id "$session_id" --arg leaf "$leaf" '{sessionKey:"agent:worktree-tanaabot:dashboard:worktree-leia",agentId:"worktree-tanaabot",sessionId:$id,message:"Execute the worktree continued probe.",queueMode:"followup",deliver:false,expectedLeafEntryId:$leaf,idempotencyKey:"worktree-continued"}')"
step=probe-receipt
probe_state="$GITHUB_WORKSPACE/examples/openclaw-worktree-session/.temp"
grep -Fx verified "$probe_state/worktree-continued.receipt"
step=probe-directory
cmp "$probe_state/worktree-first.pwd" "$probe_state/worktree-continued.pwd"
step=read-invocations
cat "$probe_state/worktree-probe-invocations"
step=probe-invocations
printf '%s\n' first continued | cmp - "$probe_state/worktree-probe-invocations"
step=chat.history
openclaw-fixture-gateway chat.history --params '{"sessionKey":"agent:worktree-tanaabot:dashboard:worktree-leia","inputRunIds":["worktree-first","worktree-continued"],"limit":200}' --json > "$TMPDIR/worktree-final-history.json"
step=history-proof
jq '{sessionId, firstInputs: [.messages[] | select(.role == "user" and .idempotencyKey == "worktree-first:user") | .__openclaw.id], continuedInputs: [.messages[] | select(.role == "user" and .idempotencyKey == "worktree-continued:user") | .__openclaw.id], terminalReplies: [.messages[] | select(.role == "assistant" and .__openclaw.runId == "worktree-continued" and .__openclaw.runTerminal != false and .stopReason == "stop") | .__openclaw.id]}' "$TMPDIR/worktree-final-history.json" | tee "$TMPDIR/worktree-history-proof.json"
step=history-proof
jq -e --arg id "$session_id" '.sessionId == $id and (.firstInputs | length) == 1 and (.continuedInputs | length) == 1 and (.terminalReplies | length) == 1 and ([.firstInputs[], .continuedInputs[], .terminalReplies[]] | all(type == "string" and length > 0)) and .firstInputs[0] != .continuedInputs[0]' "$TMPDIR/worktree-history-proof.json"
step=model-evidence
curl --fail-with-body --silent --show-error http://127.0.0.1:4010/proof/evidence | tee "$TMPDIR/worktree-model-evidence.json"
jq -e '.strictMissCount == 0 and .finalResponseCount == 2 and any(.tools[]; .name == "exec" and .callResponseCount == 2)' "$TMPDIR/worktree-model-evidence.json"

# should read github metadata and create a branch from a declared checkout session
mv "$TMPDIR/worktree-with-github.yaml" "$GITHUB_WORKSPACE/examples/openclaw-worktree-session/agent.yaml"
local_checkout=$(cd "$GITHUB_WORKSPACE/examples/openclaw-worktree-session-local" && pwd -P)
openclaw-fixture-gateway sessions.create --params "$(jq -nc --arg cwd "$local_checkout" '{key:"agent:worktree-tanaabot:dashboard:declared-leia",agentId:"worktree-tanaabot",label:"Declared checkout fixture",cwd:$cwd}')" --json > "$TMPDIR/declared-checkout-session.json"
session_id=$(jq -er '.sessionId | strings | select(length > 0)' "$TMPDIR/declared-checkout-session.json")
sh "$GITHUB_WORKSPACE/examples/openclaw-worktree-session/send-and-wait.sh" "$(jq -nc --arg id "$session_id" '{sessionKey:"agent:worktree-tanaabot:dashboard:declared-leia",agentId:"worktree-tanaabot",sessionId:$id,message:"Execute the worktree declared checkout probe.",queueMode:"followup",deliver:false,expectedLeafEntryId:null,idempotencyKey:"declared-checkout"}')"
git -C "$local_checkout" show-ref --verify refs/heads/declared-checkout-session
curl --fail-with-body --silent --show-error http://127.0.0.1:4010/proof/evidence | tee "$TMPDIR/declared-checkout-model-evidence.json" | jq -e '.strictMissCount == 0 and .finalResponseCount == 3 and any(.tools[]; .name == "agent_system_github" and .callResponseCount == 1) and any(.tools[]; .name == "agent_system_git" and .callResponseCount == 1)'
```

## Cleanup

```bash
# should remove the clean remote worktree
cd "$GITHUB_WORKSPACE/examples/openclaw-worktree-session"
openclaw agent-system tool worktree -- remove remote 306-runtime-context | jq -e '.status == "removed"'

# should stop the isolated gateway and strict provider
openclaw-gateway stop --timeout 340
openclaw-aimock stop
```
