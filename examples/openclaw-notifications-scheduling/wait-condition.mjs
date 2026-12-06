import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { setTimeout } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

import {
  reportAutomationFailure,
  scheduledStatusRead,
} from '../../scripts/wait-for-automation-run.mjs';

/** observe the exact due-time condition; retain redacted evidence before cleanup on failure. */
export async function waitForQuietCondition(
  nativeId,
  due,
  {
    run = spawnSync,
    now = Date.now,
    sleep = (ms) => setTimeout(ms),
    report = reportAutomationFailure,
    fetchDiagnostics = () =>
      fetch('http://127.0.0.1:4010/proof/diagnostics', {
        signal: AbortSignal.timeout(5000),
      }).then((response) => response.json()),
  } = {},
) {
  assert.ok(nativeId && Number.isSafeInteger(due) && due > 0);
  const deadline = due + 120_000;
  let observation;
  let lastReadFailure;
  try {
    while (now() < deadline) {
      const readBudget = Math.min(30_000, deadline - now());
      if (readBudget <= 0) break;
      const result = run('openclaw', ['cron', 'get', nativeId, '--json'], {
        encoding: 'utf8',
        timeout: readBudget,
      });
      const { page: job, retry } = scheduledStatusRead(result, 'cron.get');
      lastReadFailure = retry;
      if (retry) {
        await sleep(Math.min(2000, Math.max(0, deadline - now())));
        continue;
      }
      assert.equal(job.id, nativeId);
      const state = job.state;
      assert.ok(state && typeof state === 'object', 'native condition state is invalid');
      observation = {
        lastTriggerEvalAtMs: state.lastTriggerEvalAtMs,
        lastTriggerFireAtMs: state.lastTriggerFireAtMs,
        triggerState: state.triggerState,
        lastRunStatus: state.lastRunStatus,
        lastErrorReason: state.lastErrorReason,
      };
      if ((state.lastTriggerEvalAtMs ?? 0) >= due) {
        assert.equal(state.triggerState?.status, 'ready');
        assert.equal(state.triggerState?.outcome, 'unchanged');
        assert.equal(state.triggerState?.more, false);
        assert.equal(state.triggerState?.code, undefined);
        assert.ok(
          (state.lastTriggerFireAtMs ?? 0) < due,
          'quiet condition must not start the payload',
        );
        return;
      }
      await sleep(Math.min(2000, Math.max(0, deadline - now())));
    }
    throw new Error('scheduled condition did not finish before the observation deadline');
  } catch (error) {
    const throughMs = now();
    const evidence = [
      'scheduled condition observation: ' +
        JSON.stringify({ due, state: observation, lastReadFailure }),
    ];
    try {
      const diagnostics = await fetchDiagnostics();
      evidence.push(
        'scheduled payload diagnostics: ' +
          JSON.stringify({
            requests: diagnostics.requests
              ?.slice(0, 6)
              .map(({ status, matched, intakeCondition, checks }) => ({
                status,
                matched,
                intakeCondition,
                checks,
              })),
          }),
      );
    } catch {
      evidence.push('scheduled payload diagnostics: unavailable');
    }
    report(nativeId, undefined, {
      observationWindow: { fromMs: due, throughMs },
      evidence,
    });
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.env.GITHUB_ACTIONS !== 'true') throw new Error('GitHub Actions only.');
  const [nativeId, dueText] = process.argv.slice(2);
  await waitForQuietCondition(nativeId, Number(dueText));
  process.stdout.write('Scheduled condition completed quietly; no payload started.\n');
}
