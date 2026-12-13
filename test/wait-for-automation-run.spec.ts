import assert from 'node:assert/strict';

import {
  assertAutomationRun,
  assertFailedCommandRun,
  waitForAutomationRun,
  waitForScheduledAutomationRun,
  reportAutomationFailure,
} from '../scripts/wait-for-automation-run.mjs';

describe('scripts/wait-for-automation-run', () => {
  it('should accept only the exact quiet review trigger receipt', async () => {
    const check = (error: string) =>
      waitForAutomationRun('github-review-request', 'run', 'quiet-review', {
        report: () => {},
        run: ((_command: string, args: string[]) => ({
          status: 0,
          stdout: JSON.stringify(
            args.includes('cron.runs')
              ? { entries: [{ jobId: 'job', runId: 'run', status: 'skipped', error }] }
              : { nativeId: 'job', entries: [{ runId: 'run', execution: 'skipped' }] },
          ),
        })) as never,
      });
    await check('queued manual run skipped: trigger condition not met');
    await assert.rejects(check('busy'));
  });

  it('should observe the exact completed job slot when scheduled history has no run id', async () => {
    let elapsed = 1000;
    const calls: string[][] = [];
    const due = { jobId: 'job-1', action: 'finished', status: 'ok', runAtMs: 2000 };
    const observed = await waitForScheduledAutomationRun('pickup', 'job-1', 2000, {
      now: () => elapsed,
      sleep: async (ms: number) => {
        elapsed += ms;
      },
      run: ((_command: string, args: string[]) => {
        calls.push(args);
        const entries = [
          { ...due, runAtMs: 1999 },
          { ...due, jobId: 'foreign', runAtMs: 3000 },
          { ...due, action: 'started' },
          ...(calls.length > 1 ? [due] : []),
        ];
        return {
          status: 0,
          stdout: JSON.stringify({
            entries,
          }),
        };
      }) as never,
      report: () => assert.fail('successful observation must not report a failure'),
    });
    assert.deepEqual(observed, due);
    assert.equal(calls.length, 2);
    assert.ok(calls.every((args) => args[2] === 'cron.runs'));
  });

  it('should retry only a transient history read and retain its exact job and due time', async () => {
    const due = { jobId: 'job-1', action: 'finished', status: 'ok', runAtMs: 2000 };
    const results = [
      {
        status: 1,
        stdout: JSON.stringify({
          ok: false,
          error: { type: 'gateway_transport_error', kind: 'timeout' },
        }),
      },
      { status: 0, stdout: JSON.stringify({ entries: [due] }) },
    ];
    const observed = await waitForScheduledAutomationRun('intake', 'job-1', 2000, {
      run: ((_command: string, args: string[]) => {
        assert.equal(args[2], 'cron.runs');
        assert.equal(JSON.parse(args[4]!).id, 'job-1');
        return results.shift();
      }) as never,
      sleep: async () => {},
      report: () => assert.fail('a recovered read must not report a failed occurrence'),
    });
    assert.deepEqual(observed, due);
    assert.equal(results.length, 0);
  });

  it('should diagnose a denied history read without retrying or printing provider text', async () => {
    await assert.rejects(
      waitForScheduledAutomationRun('intake', 'job-1', 2000, {
        now: () => 3000,
        run: (() => ({
          status: 1,
          stdout: JSON.stringify({
            ok: false,
            error: { type: 'gateway_request_error', code: 'FORBIDDEN', message: 'private message' },
          }),
        })) as never,
        sleep: async () => assert.fail('must not retry denied access'),
        report: (_id: string, run: string | undefined, options: unknown) => {
          assert.equal(run, undefined);
          assert.deepEqual(options, { observationWindow: { fromMs: 2000, throughMs: 3000 } });
        },
      }),
      {
        message:
          'cron.runs read failed: exit=1 type=gateway_request_error kind=unknown code=FORBIDDEN',
      },
    );
  });

  it('should bound scheduled observation and report its missing occurrence without running it', async () => {
    let elapsed = 0;
    const reports: unknown[] = [];
    await assert.rejects(
      waitForScheduledAutomationRun('pickup', 'job-1', 1000, {
        now: () => elapsed,
        maxWaitMs: 3000,
        sleep: async (ms: number) => {
          elapsed += ms;
        },
        run: ((_command: string, args: string[]) => {
          assert.equal(args[2], 'cron.runs');
          return { status: 0, stdout: '{"entries":[]}' };
        }) as never,
        report: (nativeId: string, runId: string | undefined) => reports.push({ nativeId, runId }),
      }),
      /no scheduled occurrence/,
    );
    assert.equal(elapsed, 3000);
    assert.deepEqual(reports, [{ nativeId: 'job-1', runId: undefined }]);
  });

  it('should reject ambiguous or invalid scheduled history instead of choosing another run', async () => {
    const due = { jobId: 'job-1', runId: 'due', runAtMs: 2000, action: 'finished', status: 'ok' };
    for (const page of [
      {},
      { entries: [{ ...due, runId: '' }] },
      { entries: [{ ...due, status: 'error' }] },
      { entries: [{ ...due, completionStatus: 'failed' }] },
      { entries: [due, { ...due, runId: 'second' }] },
    ]) {
      let calls = 0;
      await assert.rejects(
        waitForScheduledAutomationRun('pickup', 'job-1', 2000, {
          run: (() => {
            calls++;
            return { status: 0, stdout: JSON.stringify(page) };
          }) as never,
          sleep: async () => assert.fail('invalid history must not retry'),
          report: () => {},
        }),
      );
      assert.equal(calls, 1);
    }
  });

  it('should retry timed-out status reads for the same run without submitting work', async () => {
    let elapsed = 0;
    const calls: string[][] = [];
    await waitForAutomationRun('maintenance', 'run-1', 'ok', {
      now: () => elapsed,
      sleep: async (ms: number) => {
        elapsed += ms;
      },
      run: ((_command: string, args: string[], _input: unknown, timeout: number) => {
        calls.push(args);
        // Cold CLI startup takes 40 seconds on this runner. Repeating a 30-second
        // watchdog cannot observe a run that has already completed.
        if (calls.length <= 2 && timeout < 40_000) {
          elapsed += timeout;
          return { status: null, error: { code: 'ETIMEDOUT' } };
        }
        assert.equal(timeout, calls.length === 2 ? 60_000 : 30_000);
        if (calls.length === 2) elapsed += 40_000;
        return {
          status: 0,
          stdout: JSON.stringify({
            nativeId: 'job-1',
            entries: calls.length === 2 ? [] : [{ runId: 'run-1', execution: 'ok' }],
          }),
        };
      }) as never,
      report: () => assert.fail('successful polling should not report a failure'),
    });
    assert.equal(calls.length, 3);
    assert.ok(calls.every((args) => args[2] === 'runs' && args[5] === 'run-1'));
  });

  it('should bound status reads by one deadline and diagnose exhaustion without retrying work', async () => {
    let elapsed = 0;
    const timeouts: number[] = [];
    const reports: unknown[] = [];
    await assert.rejects(
      waitForAutomationRun('maintenance', 'run-1', 'ok', {
        maxWaitMs: 35_000,
        now: () => elapsed,
        sleep: async (ms: number) => {
          elapsed += ms;
        },
        run: ((_command: string, _args: string[], _input: unknown, timeout: number) => {
          timeouts.push(timeout);
          elapsed += timeout;
          return { status: null, error: { code: 'ETIMEDOUT' } };
        }) as never,
        report: (nativeId: string, runId: string | undefined) => {
          reports.push({ nativeId, runId });
        },
      }),
      /2 status reads timed out/,
    );
    assert.deepEqual(timeouts, [30_000, 3000]);
    assert.equal(elapsed, 35_000);
    assert.deepEqual(reports, [{ nativeId: undefined, runId: 'run-1' }]);
  });

  it('should stop polling on a command error, malformed response, wrong run or failed execution', async () => {
    for (const result of [
      { status: 1, stderr: 'permission denied' },
      { status: null, error: { code: 'ENOENT', message: 'missing executable' } },
      { status: 0, stdout: 'not json' },
      { status: 0, stdout: JSON.stringify({ entries: [{ runId: 'other', execution: 'ok' }] }) },
      { status: 0, stdout: JSON.stringify({ entries: [{ runId: 'run-1', execution: 'error' }] }) },
    ]) {
      let calls = 0;
      let reports = 0;
      await assert.rejects(
        waitForAutomationRun('maintenance', 'run-1', 'ok', {
          run: (() => {
            calls++;
            return result;
          }) as never,
          sleep: async () => assert.fail('terminal failures must not poll again'),
          report: () => {
            reports++;
          },
        }),
      );
      assert.equal(calls, 1);
      assert.equal(reports, 1);
    }
  });

  it('should distinguish the intended command exit from a scheduler error or missing output', () => {
    const entry = {
      jobId: 'job-1',
      runId: 'run-1',
      status: 'error',
      summary: 'retained output',
      diagnostics: { entries: [{ exitCode: 17 }] },
    };
    assertFailedCommandRun({ entries: [entry] }, 'job-1', 'run-1', 17, () =>
      assert.fail('verified command failure needs no diagnostic'),
    );
    for (const changed of [
      { ...entry, jobId: 'other' },
      { ...entry, runId: 'other' },
      { ...entry, status: 'ok' },
      { ...entry, summary: null },
      { ...entry, diagnostics: { entries: [{ exitCode: 1 }] } },
      { ...entry, diagnostics: undefined, error: 'SQLite host admission timed out' },
    ]) {
      const reports: unknown[] = [];
      assert.throws(() =>
        assertFailedCommandRun(
          { entries: [changed] },
          'job-1',
          'run-1',
          17,
          (nativeId: string, runId: string | undefined) => reports.push({ nativeId, runId }),
        ),
      );
      assert.deepEqual(reports, [{ nativeId: 'job-1', runId: 'run-1' }]);
    }
  });

  it('should require the exact expected failure without accepting success or another run', () => {
    const page = { entries: [{ runId: 'requested-run', execution: 'error' }] };
    assert.equal(
      assertAutomationRun(
        page,
        'requested-run',
        'failure',
        () => assert.fail('unexpected diagnostic'),
        'error',
      ),
      true,
    );
    assert.throws(() => assertAutomationRun(page, 'another-run', 'failure', () => {}, 'error'));
    assert.throws(() =>
      assertAutomationRun(
        { entries: [{ runId: 'requested-run', execution: 'ok' }] },
        'requested-run',
        'failure',
        () => {},
        'error',
      ),
    );
  });
  it('should diagnose the exact failed run before preserving the execution assertion', () => {
    const reports: unknown[] = [];
    const report = (nativeId: string, runId: string | undefined) =>
      reports.push({ nativeId, runId });
    const page = {
      nativeId: 'native-job',
      entries: [{ runId: 'requested-run', execution: 'error' }],
    };
    assert.throws(
      () => assertAutomationRun(page, 'requested-run', 'identity', report),
      /native execution failed/,
    );
    assert.deepEqual(reports, [{ nativeId: 'native-job', runId: 'requested-run' }]);
    assert.equal(assertAutomationRun({ entries: [] }, 'requested-run', 'identity', report), false);
    assert.equal(
      assertAutomationRun(
        { entries: [{ runId: 'requested-run', execution: 'ok' }] },
        'requested-run',
        'identity',
        report,
      ),
      true,
    );
    assert.throws(() => assertAutomationRun(page, 'different-run', 'identity', report));
    assert.equal(reports.length, 1);
  });

  it('should fetch native error evidence by job and run and redact all emitted diagnostics', () => {
    const calls: { command: string; args: string[] }[] = [];
    const output: string[] = [];
    const entry = {
      jobId: 'native-job',
      runId: 'requested-run',
      status: 'error',
      error: 'command failed: sensitive-value',
      diagnostics: { phase: 'execute', detail: 'sensitive-value' },
      summary: 'model output must not be included',
    };
    reportAutomationFailure('native-job', 'requested-run', {
      evidence: ['condition observation: sensitive-value'],
      run(command: string, args: string[], input?: string) {
        calls.push({ command, args });
        let stdout;
        if (command === 'openclaw') {
          assert.equal(args[2], 'cron.runs');
          assert.deepEqual(JSON.parse(args[4]!), {
            id: 'native-job',
            runId: 'requested-run',
            limit: 1,
            offset: 0,
          });
          stdout = JSON.stringify({ entries: [entry] });
        } else if (command === 'openclaw-gateway') stdout = '/tmp/gateway.log\n';
        else if (command === 'tail') stdout = 'gateway command failure: sensitive-value';
        else if (command === 'grep')
          stdout = [
            'code=automation-lifecycle-begin sensitive-value',
            'code=automation-prompt-load-blocked sensitive-value',
            'code=automation-prompt-trace before_agent_run block',
            'unrelated log entry',
          ]
            .filter((line) => new RegExp(args[1]!).test(line))
            .join('\n');
        else if (command === '/bin/sh') stdout = '/ci/helpers/openclaw-gateway\n';
        else {
          assert.equal(command, process.execPath);
          assert.deepEqual(args, ['/ci/helpers/lib/redact-stream.mjs']);
          assert.ok(input?.includes('command failed: sensitive-value'));
          assert.ok(input?.includes('condition observation: sensitive-value'));
          assert.ok(input?.includes('gateway command failure: sensitive-value'));
          assert.ok(input?.includes('code=automation-lifecycle-begin sensitive-value'));
          assert.ok(input?.includes('code=automation-prompt-load-blocked sensitive-value'));
          assert.ok(input?.includes('code=automation-prompt-trace before_agent_run block'));
          assert.ok(!input?.includes('unrelated log entry'));
          assert.ok(!input?.includes(entry.summary));
          stdout = input!.replaceAll('sensitive-value', '[REDACTED]');
        }
        return { status: 0, stdout };
      },
      write: (text: string) => output.push(text),
    });
    assert.equal(calls.filter(({ command }) => command === 'openclaw').length, 1);
    assert.ok(output.join('').includes('command failed: [REDACTED]'));
    assert.ok(output.join('').includes('condition observation: [REDACTED]'));
    assert.ok(output.join('').includes('gateway command failure: [REDACTED]'));
    assert.ok(output.join('').includes('code=automation-prompt-load-blocked [REDACTED]'));
    assert.ok(output.join('').includes('code=automation-prompt-trace before_agent_run block'));
    assert.ok(!output.join('').includes('sensitive-value'));
  });

  it('should never substitute a different run or leak raw output when redaction fails', () => {
    for (const redactionFails of [false, true]) {
      const output: string[] = [];
      reportAutomationFailure('native-job', 'requested-run', {
        run(command: string, _args: string[], input?: string) {
          if (command === 'openclaw')
            return {
              status: 0,
              stdout: JSON.stringify({
                entries: [{ jobId: 'native-job', runId: 'other-run', error: 'secret' }],
              }),
            };
          if (command === '/bin/sh') return { status: 0, stdout: '/ci/openclaw-gateway' };
          if (command === process.execPath)
            return { status: redactionFails ? 1 : 0, stdout: input ?? '' };
          return { status: 1, stdout: 'secret' };
        },
        write: (text: string) => output.push(text),
      });
      assert.ok(!output.join('').includes('secret'));
      assert.ok(output.join('').includes(redactionFails ? 'withheld' : 'no substitute run'));
    }
  });

  it('should not use the latest record when scheduled history omits a run id', () => {
    const output: string[] = [];
    reportAutomationFailure('native-job', undefined, {
      run(command: string, _args: string[], input?: string) {
        assert.notEqual(command, 'openclaw');
        if (command === '/bin/sh') return { status: 0, stdout: '/ci/openclaw-gateway' };
        if (command === process.execPath) return { status: 0, stdout: input ?? '' };
        return { status: 1, stdout: '' };
      },
      write: (text: string) => output.push(text),
    });
    assert.ok(output.join('').includes('no substitute run'));
  });

  it('should report only sampled records for the observed job and time window through redaction', () => {
    for (const redactionFails of [false, true]) {
      const output: string[] = [];
      reportAutomationFailure('native-job', undefined, {
        observationWindow: { fromMs: 2000, throughMs: 3000 },
        run(command: string, args: string[], input?: string) {
          if (command === 'openclaw') {
            assert.deepEqual(JSON.parse(args[4]!), { id: 'native-job', limit: 10, offset: 0 });
            return {
              status: 0,
              stdout: JSON.stringify({
                hasMore: true,
                entries: [
                  { jobId: 'other-job', runAtMs: 2500, error: 'wrong job' },
                  { jobId: 'native-job', runAtMs: 1999, error: 'older run' },
                  { jobId: 'native-job', runAtMs: 3001, error: 'later run' },
                  { jobId: 'native-job', error: 'unknown time' },
                  {
                    jobId: 'native-job',
                    runAtMs: 2000,
                    error: 'sensitive-value',
                    summary: 'private model output',
                  },
                  {
                    jobId: 'native-job',
                    runAtMs: 3000,
                    runId: 'second-run',
                    errorReason: 'format',
                  },
                ],
              }),
            };
          }
          if (command === '/bin/sh') return { status: 0, stdout: '/ci/openclaw-gateway' };
          if (command === process.execPath) {
            assert.ok(input?.includes('sensitive-value'));
            assert.ok(input?.includes('second-run'));
            for (const excluded of [
              'wrong job',
              'older run',
              'later run',
              'unknown time',
              'private model output',
            ])
              assert.ok(!input?.includes(excluded));
            return {
              status: redactionFails ? 1 : 0,
              stdout: input!.replaceAll('sensitive-value', '[REDACTED]'),
            };
          }
          return { status: 1, stdout: '' };
        },
        write: (text: string) => output.push(text),
      });
      const text = output.join('');
      assert.ok(!text.includes('sensitive-value'));
      if (redactionFails) assert.ok(text.includes('withheld'));
      else {
        assert.ok(text.includes('"matchingRecords":2'));
        assert.ok(text.includes('"hasMore":true'));
        assert.ok(text.includes('not exact occurrence attribution'));
        assert.ok(text.includes('[REDACTED]'));
      }
    }
  });

  it('should report an empty diagnostic sample without substituting an older occurrence', () => {
    const output: string[] = [];
    reportAutomationFailure('native-job', undefined, {
      observationWindow: { fromMs: 2000, throughMs: 3000 },
      run(command: string, _args: string[], input?: string) {
        if (command === 'openclaw')
          return {
            status: 0,
            stdout: JSON.stringify({
              entries: [{ jobId: 'native-job', runAtMs: 1000, error: 'old failure' }],
            }),
          };
        if (command === '/bin/sh') return { status: 0, stdout: '/ci/openclaw-gateway' };
        if (command === process.execPath) return { status: 0, stdout: input ?? '' };
        return { status: 1, stdout: '' };
      },
      write: (text: string) => output.push(text),
    });
    assert.ok(output.join('').includes('"matchingRecords":0'));
    assert.ok(!output.join('').includes('old failure'));
  });

  it('should retain the native error and latest gateway evidence when bounding redacted output', () => {
    const output: string[] = [];
    reportAutomationFailure('native-job', 'requested-run', {
      run(command: string) {
        return {
          status: 0,
          stdout:
            command === process.execPath
              ? 'native error\n' + 'x'.repeat(20_000) + '\nlatest gateway failure'
              : '',
        };
      },
      write: (text: string) => output.push(text),
    });
    assert.ok(output.join('').length < 16_100);
    assert.ok(output.join('').includes('truncated'));
    assert.ok(output.join('').startsWith('native error\n'));
    assert.ok(output.join('').includes('latest gateway failure'));
  });
});
