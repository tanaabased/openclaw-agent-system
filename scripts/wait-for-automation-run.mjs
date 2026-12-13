import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

function runCommand(command, args, input, timeoutMs = 30_000) {
  return spawnSync(command, args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 256 * 1024,
    input,
  });
}

/**
 * collect ci-only failure evidence without changing the failed run's outcome.
 * @param {string} nativeId
 * @param {string | undefined} runId
 * @param {{run?: (command: string, args: string[], input?: string) => {status: number | null, stdout: string}, write?: (text: string) => void, evidence?: string[], observationWindow?: {fromMs: number, throughMs: number}}} options
 */
export function reportAutomationFailure(
  nativeId,
  runId,
  {
    run = runCommand,
    write = (text) => process.stderr.write(text),
    evidence: additional = [],
    observationWindow,
  } = {},
) {
  const evidence = [...additional];
  try {
    assert.ok(typeof nativeId === 'string' && nativeId.trim());
    const exact = typeof runId === 'string' && runId.trim();
    if (!exact) {
      assert.ok(
        observationWindow &&
          Number.isSafeInteger(observationWindow.fromMs) &&
          observationWindow.fromMs > 0 &&
          Number.isSafeInteger(observationWindow.throughMs) &&
          observationWindow.throughMs >= observationWindow.fromMs,
        'an exact run or bounded observation window is required',
      );
    }
    const result = run('openclaw', [
      'gateway',
      'call',
      'cron.runs',
      '--params',
      JSON.stringify({
        id: nativeId,
        ...(exact ? { runId } : {}),
        limit: exact ? 1 : 10,
        offset: 0,
      }),
      '--json',
    ]);
    assert.equal(result.status, 0);
    const page = JSON.parse(result.stdout);
    assert.ok(Array.isArray(page.entries), 'native run history is invalid');
    const entries = page.entries.filter((item) =>
      exact
        ? item.jobId === nativeId && item.runId === runId
        : item.jobId === nativeId &&
          Number.isSafeInteger(item.runAtMs) &&
          item.runAtMs >= observationWindow.fromMs &&
          item.runAtMs <= observationWindow.throughMs,
    );
    if (exact) assert.ok(entries.length, 'the exact native record is unavailable');
    else
      evidence.push(
        'native cron observation window: ' +
          JSON.stringify({
            ...observationWindow,
            sampledRecords: page.entries.length,
            matchingRecords: entries.length,
            hasMore: page.hasMore,
          }) +
          '; diagnostic sample only, not exact occurrence attribution',
      );
    for (const entry of entries)
      evidence.push(
        (exact ? 'native cron failure: ' : 'native cron window record: ') +
          JSON.stringify({
            ts: entry.ts,
            jobId: entry.jobId,
            runId: entry.runId,
            runAtMs: entry.runAtMs,
            action: entry.action,
            status: entry.status,
            completionStatus: entry.completionStatus,
            error: entry.error,
            errorReason: entry.errorReason,
            diagnostics: entry.diagnostics,
            durationMs: entry.durationMs,
            deliveryError: entry.deliveryError,
          }),
      );
  } catch {
    evidence.push(
      observationWindow && !runId
        ? 'native cron failure: observation window lookup unavailable'
        : 'native cron failure: exact record lookup failed; no substitute run used',
    );
  }
  try {
    const log = run('openclaw-gateway', ['log-path']);
    assert.equal(log.status, 0);
    const tail = run('tail', ['-n', '120', log.stdout.trim()]);
    assert.equal(tail.status, 0);
    evidence.push('gateway diagnostic tail:\n' + tail.stdout);
    const lifecycle = run('grep', [
      '-E',
      'code=automation-(lifecycle-|prompt-)',
      log.stdout.trim(),
    ]);
    if (lifecycle.status === 0)
      evidence.push(
        'automation hook trace:\n' + lifecycle.stdout.split('\n').slice(-80).join('\n'),
      );
  } catch {
    evidence.push('gateway diagnostic tail: unavailable');
  }
  // never print raw provider errors or logs if the ci redactor is unavailable.
  try {
    const helper = run('/bin/sh', ['-c', 'command -v openclaw-gateway']);
    assert.equal(helper.status, 0);
    const redactor = join(dirname(helper.stdout.trim()), 'lib', 'redact-stream.mjs');
    const redacted = run(process.execPath, [redactor], evidence.join('\n'));
    assert.equal(redacted.status, 0);
    if (redacted.stdout.length > 16_000) {
      write(redacted.stdout.slice(0, 4000) + '\n[automation diagnostics truncated]\n');
      write(redacted.stdout.slice(-12_000) + '\n');
    } else write(redacted.stdout + '\n');
  } catch {
    write('automation diagnostics withheld: CI redactor unavailable\n');
  }
}

export function assertAutomationRun(
  page,
  runId,
  id,
  report = reportAutomationFailure,
  expected = 'ok',
) {
  const entry = page.entries[0];
  if (!entry) return false;
  assert.equal(entry.runId, runId);
  if (entry.execution !== expected) report(page.nativeId, runId);
  assert.equal(entry.execution, expected, `${id}: native execution failed`);
  return true;
}

/** require the intended command failure before inspecting its retained output. */
export function assertFailedCommandRun(
  page,
  nativeId,
  runId,
  exitCode,
  report = reportAutomationFailure,
) {
  try {
    const entry = page.entries?.find((item) => item.jobId === nativeId && item.runId === runId);
    assert.ok(entry, 'the exact failed command record is unavailable');
    assert.equal(entry.status, 'error');
    assert.ok(
      entry.diagnostics?.entries?.some((item) => item.exitCode === exitCode),
      `expected command exit ${exitCode}; scheduler failure is not command execution proof`,
    );
    assert.ok(
      typeof entry.summary === 'string' && entry.summary.length > 0,
      'the failed command has no retained output summary',
    );
  } catch (error) {
    report(nativeId, runId);
    throw error;
  }
}

/** poll only the accepted run; a timed-out read never resubmits its execution. */
export async function waitForAutomationRun(
  id,
  runId,
  expected = 'ok',
  {
    run = runCommand,
    now = Date.now,
    sleep = (ms) => setTimeout(ms),
    report = reportAutomationFailure,
    maxWaitMs = 600_000,
  } = {},
) {
  const deadline = now() + maxWaitMs;
  let nativeId;
  let timedOutReads = 0;
  // The watchdog includes CLI startup. Give a slow read time to finish on its next attempt.
  let readAllowance = 30_000;
  try {
    while (true) {
      const readBudget = Math.min(readAllowance, deadline - now());
      if (readBudget <= 0) break;
      const result = run(
        'openclaw',
        ['agent-system', 'automations', 'runs', id, '--run-id', runId, '--limit', '1', '--json'],
        undefined,
        readBudget,
      );
      if (result.error?.code === 'ETIMEDOUT') {
        timedOutReads++;
        readAllowance *= 2;
      } else {
        assert.equal(result.status, 0, result.error?.message ?? result.stderr);
        const page = JSON.parse(result.stdout);
        nativeId = page.nativeId;
        readAllowance = 30_000;
        if (
          expected === 'quiet-review' &&
          id === 'github-review-request' &&
          page.entries[0]?.execution === 'skipped'
        ) {
          const receipt = run('openclaw', [
            'gateway',
            'call',
            'cron.runs',
            '--params',
            JSON.stringify({ id: nativeId, runId, limit: 1, offset: 0 }),
            '--json',
          ]);
          assert.equal(receipt.status, 0);
          const entries = JSON.parse(receipt.stdout).entries;
          assert.equal(entries.length, 1);
          const entry = entries[0];
          assert.equal(entry.jobId, nativeId);
          assert.equal(entry.runId, runId);
          assert.equal(entry.status, 'skipped');
          assert.equal(entry.error, 'queued manual run skipped: trigger condition not met');
          return;
        }
        if (
          assertAutomationRun(
            page,
            runId,
            id,
            () => {},
            expected === 'quiet-review' ? 'ok' : expected,
          )
        )
          return;
      }
      const remaining = deadline - now();
      if (remaining > 0) await sleep(Math.min(2000, remaining));
    }
    throw new Error(
      `${id}: could not verify completion of the exact native run within ${maxWaitMs}ms (${timedOutReads} status reads timed out)`,
    );
  } catch (error) {
    report(nativeId, runId);
    throw error;
  }
}

// A failed gateway CLI read can put its structured error on stdout and leave stderr empty.
function scheduledHistoryRead(result) {
  if (result.error?.code === 'ETIMEDOUT') return { retry: 'CLI watchdog timeout' };
  if (result.status === 0) return { page: JSON.parse(result.stdout) };
  let response;
  try {
    response = JSON.parse(result.stdout);
  } catch {
    // Signal and process failures need not carry a Gateway response.
  }
  const error = response?.ok === false ? response.error : undefined;
  const label = (value) =>
    /^[a-zA-Z0-9_-]{1,80}$/u.test(String(value ?? '')) ? String(value) : 'unknown';
  const detail = `exit=${result.status} type=${label(error?.type)} kind=${label(error?.kind)} code=${label(error?.code ?? result.error?.code ?? result.signal)}`;
  if (
    error?.type === 'gateway_transport_error' &&
    (error.kind === 'timeout' || (error.kind === 'closed' && [1006, 1012].includes(error.code)))
  ) {
    return { retry: detail };
  }
  throw new Error(`cron.runs read failed: ${detail}`);
}

/** observe a due-time occurrence without submitting an on-demand replacement. */
export async function waitForScheduledAutomationRun(
  id,
  nativeId,
  scheduledAfterMs,
  {
    run = runCommand,
    now = Date.now,
    sleep = (ms) => setTimeout(ms),
    report = reportAutomationFailure,
    maxWaitMs = 600_000,
  } = {},
) {
  assert.ok(Number.isSafeInteger(scheduledAfterMs) && scheduledAfterMs > 0);
  const deadline = now() + maxWaitMs;
  let runId;
  let lastReadFailure;
  try {
    while (now() < deadline) {
      const result = run(
        'openclaw',
        [
          'gateway',
          'call',
          'cron.runs',
          '--params',
          JSON.stringify({ id: nativeId, limit: 10, offset: 0 }),
          '--json',
        ],
        undefined,
        Math.min(30_000, deadline - now()),
      );
      const { page, retry } = scheduledHistoryRead(result);
      lastReadFailure = retry;
      if (!retry) {
        assert.ok(Array.isArray(page.entries), 'native run history is invalid');
        const matches = page.entries.filter(
          (entry) =>
            entry.jobId === nativeId &&
            Number.isSafeInteger(entry.runAtMs) &&
            entry.runAtMs >= scheduledAfterMs &&
            entry.action === 'finished',
        );
        assert.ok(matches.length <= 1, 'multiple due-time occurrences need investigation');
        if (matches.length) {
          const entry = matches[0];
          runId = entry.runId;
          assert.ok(
            runId === undefined || (typeof runId === 'string' && runId.trim()),
            'native run identity is invalid',
          );
          assert.equal(entry.status, 'ok', `${id}: scheduled execution failed`);
          assert.ok(
            entry.completionStatus === undefined || entry.completionStatus === 'succeeded',
            `${id}: scheduled completion failed`,
          );
          return entry;
        }
      }
      if (now() < deadline) await sleep(Math.min(2000, deadline - now()));
    }
    throw new Error(
      `${id}: no scheduled occurrence observed before the deadline${lastReadFailure ? ` (cron.runs: ${lastReadFailure})` : ''}`,
    );
  } catch (error) {
    const throughMs = now();
    report(
      nativeId,
      runId,
      !runId && throughMs >= scheduledAfterMs
        ? { observationWindow: { fromMs: scheduledAfterMs, throughMs } }
        : undefined,
    );
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.env.GITHUB_ACTIONS !== 'true') throw new Error('GitHub Actions only.');
  if (process.argv[2] === '--scheduled-after') {
    const [, id, nativeId, after, wait] = process.argv.slice(2);
    const maxWaitMs = wait === undefined ? undefined : Number(wait);
    assert.ok(maxWaitMs === undefined || (Number.isSafeInteger(maxWaitMs) && maxWaitMs > 0));
    assert.ok(id && nativeId && after, 'an automation id, native job id and due time are required');
    process.stdout.write(
      JSON.stringify(
        await waitForScheduledAutomationRun(id, nativeId, Number(after), { maxWaitMs }),
      ) + '\n',
    );
  } else {
    const [id, runId, expected = 'ok'] = process.argv.slice(2);
    assert.ok(id && runId, 'an automation id and native run id are required');
    assert.ok(['ok', 'error', 'quiet-review'].includes(expected), 'unknown expected execution');
    await waitForAutomationRun(id, runId, expected);
    process.stdout.write(`${id}: native run completed\n`);
  }
}
