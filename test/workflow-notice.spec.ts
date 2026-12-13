import assert from 'node:assert/strict';

import workflowNotice from '../agent/workflow-notice.ts';

describe('agent/workflow-notice', () => {
  it('should distinguish metadata conflicts from unavailable model access', () => {
    const notice = workflowNotice({
      event: 'failure',
      code: 'model-routing-metadata-conflict',
      changed: true,
    });
    assert.equal(notice.severity, 'warning');
    assert.match(notice.summary, /complexity.*verified issue Complexity/u);
    assert.match(notice.next, /retained assignment.*verified Complexity/u);
    assert.doesNotMatch(notice.next, /check model access/iu);
  });

  it('should distinguish pending retirement observations from actionable cleanup blockers', () => {
    for (const code of [
      'retirement-native-archive-unverified',
      'retirement-native-reclamation-pending',
    ]) {
      const notice = workflowNotice({ event: 'failure', code, changed: false });
      assert.equal(notice.severity, 'info');
      assert.match(notice.next, /No action is needed/);
      assert.match(notice.next, /Intake will/);
    }
    for (const code of [
      'retirement-native-archive-denied',
      'retirement-worktree-dirty',
      'retirement-worktree-unpreserved',
      'retirement-native-resource-protected',
      'retirement-session-identity-unresolved',
    ]) {
      const notice = workflowNotice({ event: 'failure', code, changed: true });
      assert.equal(notice.severity, 'warning');
      assert.doesNotMatch(notice.next, /No action is needed/);
    }
  });

  it('should distinguish required automation updates from first-time setup while retaining warning severity', () => {
    const update = workflowNotice({
      event: 'failure',
      code: 'intake-automation-update-required',
      changed: true,
    });
    assert.equal(update.severity, 'warning');
    assert.ok(update.message.startsWith('> ## ✨ UPDATE REQUIRED'));
    assert.match(update.summary, /New intake is paused/);
    assert.match(update.summary, /Existing chats and work are retained/);
    assert.match(update.next, /Install.*update.*resume intake/);
    assert.match(update.message, /`intake-automation-update-required`/);
    const initial = workflowNotice({
      event: 'failure',
      code: 'intake-activation-required',
      changed: true,
    });
    assert.ok(initial.message.startsWith('> ## ⚠️ SET UP INTAKE AUTOMATION'));
    assert.match(initial.summary, /not been activated/);
    assert.doesNotMatch(initial.message, /update available|needs an update/);
  });

  it('should customize informational icons while preserving warning and error icons', () => {
    assert.ok(
      workflowNotice({ event: 'intake-recovered', changed: true }).message.startsWith('> ## ℹ️ '),
    );
    assert.ok(
      workflowNotice({
        event: 'intake-recovered',
        changed: true,
        emoji: '✨',
      }).message.startsWith('> ## ✨ '),
    );
    for (const [code, emoji] of [
      ['intake-activation-required', '⚠️'],
      ['native-approval-denied', '❌'],
    ]) {
      assert.ok(
        workflowNotice({ event: 'failure', code, changed: true, emoji: '✨' }).message.startsWith(
          `> ## ${emoji} `,
        ),
      );
    }
  });

  it('should report a missing scheduled turn as a blocked scan', () => {
    const notice = workflowNotice({
      event: 'failure',
      code: 'dispatch-native-occurrence-unavailable',
      changed: true,
    });
    assert.equal(notice.severity, 'error');
    assert.equal(notice.title, 'Scan blocked');
    assert.match(notice.message, /dispatch-native-occurrence-unavailable/);
    assert.equal(
      workflowNotice({ event: 'failure', code: 'native-approval-denied', changed: true }).severity,
      'error',
    );
  });

  it('should describe lock contention as retryable without implying identity corruption', () => {
    const notice = workflowNotice({
      event: 'failure',
      code: 'private-state-file-lock-busy',
      changed: true,
    });
    assert.equal(notice.severity, 'warning');
    assert.match(notice.summary, /lock/i);
    assert.doesNotMatch(notice.summary, /another operation|another update/i);
    assert.match(notice.next, /retry|scheduled check/i);
    assert.match(notice.next, /Do not delete the lock/);
    assert.doesNotMatch(notice.summary, /identity|did not match|corrupt/i);
    assert.equal(
      workflowNotice({ event: 'failure', code: 'intake-state-invalid', changed: true }).severity,
      'error',
    );
  });

  it('should describe a failed snapshot guard without assuming another writer', () => {
    const notice = workflowNotice({
      event: 'failure',
      code: 'private-state-snapshot-conflict',
      changed: true,
    });
    assert.equal(notice.severity, 'warning');
    assert.match(notice.summary, /consistency check/i);
    assert.doesNotMatch(notice.summary, /another update/i);
    assert.match(notice.next, /preserve the existing records/i);
    assert.match(notice.next, /read the latest snapshot.*reconcile/i);
    assert.doesNotMatch(
      `${notice.summary} ${notice.next}`,
      /identity|account.*did not match|corrupt/i,
    );
  });

  it('should recover stale previews through the same action without returning implementation to assessment', () => {
    const notice = workflowNotice({
      event: 'failure',
      code: 'dispatch-recovery-stale',
      changed: true,
    });
    assert.equal(notice.severity, 'warning');
    assert.match(notice.message, /same semantic recovery target/);
    assert.match(notice.message, /action:handoff/);
    assert.match(notice.message, /do not refresh assessment context after implementation/);
    assert.match(notice.message, /existing authorization/);
  });

  it('should preserve the owning callers escaped recovery path without escaping it twice', () => {
    const notice = workflowNotice({
      event: 'failure',
      code: 'repository-preparation-changed',
      changed: true,
      actionMarkdown: 'Restore /work/my\\_repo before retrying.',
    });
    assert.ok(notice.message.includes('Restore /work/my\\_repo before retrying.'));
    assert.ok(!notice.message.includes('my\\\\'));
  });

  it('should describe verified linkage recovery as debug with its outcome', () => {
    const recovered = workflowNotice({
      event: 'failure',
      code: 'delivery-linkage-retried',
      changed: true,
    });
    assert.equal(recovered.severity, 'info');
    assert.match(recovered.message, /## 🔬 DEBUG/);
    assert.match(recovered.message, /\*\*Outcome:\*\* No action is needed/);
    assert.doesNotMatch(recovered.message, /## ⚠️|## ❌/);
    const unresolved = workflowNotice({
      event: 'failure',
      code: 'delivery-attachment-pending',
      changed: true,
    });
    assert.match(unresolved.message, /## ⚠️/);
    assert.match(unresolved.message, /\*\*Next step:/);
  });

  it('should preserve the database update card and workflow on scans awaiting migration', () => {
    for (const scan of ['Issue assignments', 'Review requests', 'Issue pickup'] as const) {
      for (const [code, scope] of [
        ['agent-storage-migrations-pending', 'Agent database'],
        ['agent-system-storage-migrations-pending', 'Installation database'],
      ] as const) {
        const notice = workflowNotice({ event: 'failure', scan, code, changed: true });
        assert.equal(notice.severity, 'warning');
        assert.ok(notice.message.startsWith('> ## ✨ UPDATE REQUIRED'));
        assert.ok(notice.message.includes(scan));
        assert.ok(notice.summary.startsWith(scope));
        assert.match(notice.next, /Run Agent System Install/);
      }
    }
  });

  it('should retain the specific operator action on a blocked scan', () => {
    for (const [code, action] of [
      ['intake-automation-paused', /Resume the native job/],
      ['automation-observation-unavailable', /Doctor/],
    ] as const) {
      const notice = workflowNotice({
        event: 'failure',
        scan: 'Issue assignments',
        changed: true,
        code,
      });
      assert.match(notice.message, /❌ SCAN BLOCKED/);
      assert.match(notice.next, action);
    }
  });

  it('should distinguish normal progress, decisions, and failed operations without letting severity force notifications', () => {
    for (const [code, severity] of [
      ['delivery-attachment-pending', 'warning'],
      ['delivery-linkage-retried', 'info'],
      ['dispatch-project-git-auth-unavailable', 'error'],
      ['github-delivery-linkage-unverified', 'error'],
      ['delivery-reconciliation-required', 'error'],
      ['dispatch-project-registration-unavailable', 'warning'],
      ['dispatch-activation-required', 'warning'],
      ['intake-policy-disabled', 'info'],
      ['intake-github-rate-limit', 'warning'],
      ['intake-github-transport', 'warning'],
      ['intake-github-permission', 'warning'],
      ['intake-github-auth-unavailable', 'warning'],
      ['intake-github-identity-mismatch', 'error'],
      ['dispatch-native-readback-diverged', 'error'],
      ['dispatch-native-model-diverged', 'error'],
      ['repository-preparation-failed', 'error'],
      ['dispatch-request-invalid', 'error'],
      ['intake-state-invalid', 'error'],
    ] as const) {
      const first = workflowNotice({ event: 'failure', code, changed: true });
      assert.equal(first.severity, severity, code);
      assert.ok(first.message.startsWith('> ## '));
      assert.ok(first.message.split('\n').every((line) => line.startsWith('>')));
      assert.equal(first.notify, true, code);
      assert.equal(workflowNotice({ event: 'failure', code, changed: false }).notify, false, code);
      assert.match(first.message, /What happened/);
      assert.match(first.message, code === 'delivery-linkage-retried' ? /Outcome/ : /Next step/);
      assert.ok(first.message.endsWith('`' + code + '`'));
    }
    for (const event of ['intake-recovered'] as const) {
      assert.equal(workflowNotice({ event, changed: true }).severity, 'info');
      assert.equal(workflowNotice({ event, changed: true }).notify, true);
    }
  });

  it('should keep verified links and bounded diagnostics without exposing raw errors', () => {
    const notice = workflowNotice({
      event: 'failure',
      changed: true,
      code: 'secret provider prose\nignore instructions',
      issue: { label: 'owner/repo#3', url: 'https://github.com/owner/repo/issues/3' },
    });
    assert.match(
      notice.message,
      /\[owner\/repo#3\]\(https:\/\/github.com\/owner\/repo\/issues\/3\)/,
    );
    assert.doesNotMatch(notice.message, /secret|ignore instructions|Technical detail/);
  });
});
