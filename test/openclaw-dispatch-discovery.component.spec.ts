import assert from 'node:assert/strict';
import openclawDispatchFixture from './openclaw-dispatch-fixture.ts';

describe('agent/openclaw manual dispatch discovery', () => {
  const fixture = openclawDispatchFixture({ discover: false });

  it('should wake once for a saved assignment after interrupted discovery without another event', async () => {
    const { service, manifest, root, coordinator } = fixture;
    await service.check(manifest, root);
    assert.equal((await fixture.fixtureIntake.inspect(manifest, root)).records.length, 1);
    assert.equal(fixture.creates().length, 0);
    fixture.fixture.client.discoverAssigned = async () => ({
      candidates: [],
      incomplete: false,
      totalCount: 0,
      truncated: false,
    });
    coordinator.runId = 'later-scan';
    const check = await service.check(manifest, root);
    assert.equal(check.changed, true);
    assert.equal(check.outcome, 'actionable');
    const selected = await fixture.next();
    assert.equal((await fixture.prepare(selected)).status, 'session-created');
    await fixture.assess(selected.id);
    coordinator.runId = 'repeat-scan';
    await service.check(manifest, root);
    const next = await service.run(manifest, root, coordinator, { action: 'next' });
    assert.notEqual(next.status, 'routing-required');
    assert.equal(fixture.creates().length, 1);
    assert.equal(fixture.sends().length, 1);
  });

  it('should discover a slow assignment and deliver assessment without a trigger scan', async () => {
    const before = await fixture.fixtureIntake.inspect(fixture.manifest, fixture.root);
    assert.equal(before.records.length, 0);
    const discover = fixture.fixture.client.discoverAssigned;
    const realNow = Date.now;
    let wall = realNow();
    fixture.fixture.client.discoverAssigned = async (...args) => {
      const result = await discover(...args);
      wall += 21_000;
      return result;
    };
    let selected: Awaited<ReturnType<typeof fixture.next>>;
    Date.now = () => wall;
    try {
      selected = await fixture.next();
    } finally {
      Date.now = realNow;
    }
    assert.equal((await fixture.prepare(selected)).status, 'session-created');
    assert.equal((await fixture.assess(selected.id)).status, 'assessment-pending');
    assert.equal(fixture.creates().length, 1);
    assert.equal(fixture.sends().length, 1);
  });

  it('should reuse this scheduled occurrence scan without rescanning on repeated next calls', async () => {
    const traces: Array<{ phase: string; reuse?: boolean }> = [];
    fixture.service.dependencies.discoveryTrace = (event) => traces.push(event);
    const startedAt = Date.now();
    await fixture.service.check(fixture.manifest, fixture.root);
    fixture.service.dependencies.occurrenceStartedAt = async () => startedAt;
    fixture.fixture.client.discoverAssigned = async () => {
      throw new Error('scheduled discovery must be reused');
    };
    const selected = await fixture.next();
    await fixture.prepare(selected);
    await fixture.assess(selected.id);
    await fixture.service.run(fixture.manifest, fixture.root, fixture.coordinator, {
      action: 'next',
    });
    assert.equal(fixture.creates().length, 1);
    assert.equal(fixture.sends().length, 1);
    assert.ok(traces.some((event) => event.phase === 'reuse' && event.reuse));
    assert.ok(!traces.some((event) => event.phase === 'check'));
  });

  for (const race of ['review-lock', 'newer-run', 'reset'] as const)
    it(`should conditionally save successful scheduled discovery across ${race}`, async () => {
      const { journal } = await fixture.service.scope(fixture.manifest, fixture.root);
      const checked = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const check = fixture.service.check.bind(fixture.service);
      fixture.service.check = async (...args) => {
        const result = await check(...args);
        checked.resolve();
        await resume.promise;
        return result;
      };
      const next = fixture.next();
      await checked.promise;
      if (race === 'review-lock') {
        const markerSaved = Promise.withResolvers<void>();
        fixture.service.dependencies.discoveryTrace = (event) => {
          if (event.phase === 'feedback') markerSaved.resolve();
        };
        await journal.exclusive(
          async () => {
            resume.resolve();
            await Promise.race([markerSaved.promise, next]);
            assert.equal((await journal.read()).discoveryRun?.runId, fixture.coordinator.runId);
          },
          true,
          'review-next',
        );
        await next;
      } else {
        if (race === 'reset') await journal.reset('new-generation');
        else
          await journal.transaction(async (state, save) => {
            state.discoveryRun = { ...state.openclawOccurrence!, runId: 'successor' };
            await save();
          });
        resume.resolve();
        await assert.rejects(
          next,
          race === 'reset' ? /notification-reset-stale-operation/ : /dispatch-occurrence-mismatch/,
        );
        assert.equal(
          (await journal.read()).discoveryRun?.runId,
          race === 'reset' ? undefined : 'successor',
        );
      }
    });

  it('should not reuse a recent scan from a previous occurrence for manual entry', async () => {
    const discover = fixture.fixture.client.discoverAssigned;
    fixture.fixture.client.discoverAssigned = async () => ({
      candidates: [],
      incomplete: false,
      totalCount: 0,
      truncated: false,
    });
    await fixture.service.check(fixture.manifest, fixture.root);
    fixture.fixture.client.discoverAssigned = discover;
    const { journal } = await fixture.service.scope(fixture.manifest, fixture.root);
    const previous = (await journal.read()).discoveryCheckedAt!;
    fixture.service.dependencies.occurrenceStartedAt = async () => previous + 1;
    const selected = await fixture.next();
    assert.equal((await fixture.prepare(selected)).status, 'session-created');
  });

  it('should not report idle when manual assignment discovery fails', async () => {
    fixture.fixture.client.discoverAssigned = async () => {
      throw new Error('fixture-discovery-failed');
    };
    await assert.rejects(
      fixture.service.run(fixture.manifest, fixture.root, fixture.coordinator, { action: 'next' }),
    );
    assert.equal(fixture.creates().length, 0);
  });

  it('should not treat failed discovery as completed on another next call', async () => {
    const traces: Array<{ phase: string; outcome?: string }> = [];
    fixture.service.dependencies.discoveryTrace = (event) => traces.push(event);
    let checks = 0;
    fixture.service.check = async () => {
      checks++;
      throw new Error('fixture-discovery-failed');
    };
    for (let attempt = 0; attempt < 2; attempt++)
      await assert.rejects(
        fixture.service.run(fixture.manifest, fixture.root, fixture.coordinator, {
          action: 'next',
        }),
        /fixture-discovery-failed/,
      );
    assert.equal(checks, 2);
    assert.equal(fixture.creates().length, 0);
    assert.ok(traces.some((event) => event.phase === 'check' && event.outcome === 'threw'));
  });

  it('should discover and route feedback in a manual run without a trigger check', async () => {
    const { id } = await fixture.feedbackOwner(true, false);
    const caller = { ...fixture.coordinator, jobId: undefined };
    const { journal } = await fixture.service.scope(fixture.manifest, fixture.root);
    await journal.transaction(async (state, save) => {
      delete state.discoveryCheckedAt;
      await save();
    });
    const claimed = Promise.withResolvers<boolean>();
    fixture.service.dependencies.discoveryTrace = (event) => {
      if (event.phase === 'feedback') claimed.resolve(event.scan === true);
    };
    let next: ReturnType<typeof fixture.service.run> | undefined;
    await journal.exclusive(
      async () => {
        next = fixture.service.run(fixture.manifest, fixture.root, caller, { action: 'next' });
        assert.equal(await Promise.race([claimed.promise, next.then(() => false)]), true);
        assert.equal((await journal.read()).discoveryRun?.runId, caller.runId);
      },
      true,
      'review-next',
    );
    await next;
    await fixture.service.run(fixture.manifest, fixture.root, caller, { action: 'next' });
    const event = (await fixture.record()).feedback?.events[0];
    assert.equal(event?.turn?.status, 'accepted');
    assert.match(event?.turn?.message ?? '', /issuecomment-99/);
    assert.equal(fixture.sends().length, 2);
    assert.equal(fixture.creates().length, 1);
    assert.ok((await fixture.record()).feedback?.events.length);
    assert.equal((await fixture.record()).id, id);
  });
});
