import { registrationRow } from '../agent/storage/automation-rows.ts';
import { automationThreadSelection } from '../agent/automations/automation-thread-selection.ts';
import { DatabaseSync } from 'node:sqlite';
import { bindSqliteInstallation } from '../agent/storage/agent-database.ts';
import { bindPickupStore } from '../agent/storage/pickup-backend.ts';
import sqliteAgentFixture from './sqlite-agent-fixture.ts';
import { GitHubWorkEventClientError } from '../channels/github/provider/work-event-api-client.ts';
import { resolveAutomationPrompt } from '../agent/automations/automation-prompt.ts';
import issuePickupJobs from '../agent/automations/issue-pickup-jobs.ts';
import selectionFixture from './issue-pickup-selection-fixture.ts';
import assert from 'node:assert/strict';
import normalizeSchedule from '../manifest/automation-schedule.ts';
import lifecycleDetails from '../cli/lifecycle-details.ts';
import { randomUUID } from 'node:crypto';

import { prepareAutomationReport } from '../agent/automations/automation-report.ts';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';

import {
  createAutomationGateway,
  type AutomationGateway,
  type NativeAutomation,
} from '../agent/automations/automation-gateway.ts';
import { AutomationError } from '../agent/automations/automation-errors.ts';
import openclawIntakeJobs from '../agent/automations/openclaw-intake-policy.ts';
import {
  automationPatch,
  automationPromptRequest,
  nativeAutomationHash,
  effectiveAutomation,
} from '../agent/automations/automation-projection.ts';
import AutomationService from '../agent/automations/automation-service.ts';
import createDispatchTool from '../tools/dispatch/tool.ts';
import type { DispatchAuthority, DispatchRequest } from '../credentials/session-dispatch.ts';
import notificationAutomationReadiness from '../agent/automations/automation-readiness.ts';
import AgentInstallService from '../agent/lifecycle/install-service.ts';
import AgentSystemLifecycleRegistry, {
  AgentSystemLifecycleError,
} from '../core/lifecycle-registry.ts';
import { intakeFixture } from './github-intake-fixture.ts';
import normalizeAutomations, { type ResolvedAutomation } from '../manifest/automation-schema.ts';
import type { AgentManifest } from '../manifest/types.ts';

function jobs(input: unknown): ResolvedAutomation[] {
  const result = normalizeAutomations(input);
  assert.equal(result.status, 'valid');
  if (result.status !== 'valid') throw new Error('invalid fixture');
  return result.automations as ResolvedAutomation[];
}

describe('agent/automation-service', () => {
  let root: string;
  let manifest: AgentManifest;
  let service: AutomationService;
  let native: NativeAutomation[];
  let modelRows: Record<string, unknown>[];
  let preparedModelRows: Record<string, unknown>[] | undefined;
  let calls: { method: string; params: Record<string, unknown> }[];
  let now: number;
  let revision: number;
  let fail: string | undefined;
  let afterWriteFailure: boolean;
  let loaded: boolean;
  let manifestDigest: string;
  it('should keep the first upgraded review cutoff across concurrent readers and restarts', async () => {
    const { store } = await service.scope(manifest, root);
    const ledger = await store.read();
    const id = 'github-review-request';
    ledger.records.push({
      id,
      marker: store.marker(id),
      nativeId: 'review-schedule',
      hash: 'a'.repeat(64),
      triggerHash: 'b'.repeat(64),
      generation: 1,
      anchorMs: now - 5000,
      removed: false,
    });
    await store.write(ledger);
    const first = now;
    const reads = await Promise.allSettled([
      service.reviewRequestBaseline(manifest, root, 'receiver'),
      service.reviewRequestBaseline(manifest, root, 'receiver'),
    ]);
    assert.ok(reads.some((result) => result.status === 'fulfilled' && result.value === first));
    for (const result of reads)
      if (result.status === 'rejected') assert.equal(result.reason.code, 'automation-journal-busy');
    now += 2000;
    const restarted = new AutomationService(service.dependencies);
    assert.equal(await restarted.reviewRequestBaseline(manifest, root, 'RECEIVER'), first);
    assert.deepEqual((await store.read()).records[0]?.reviewBaseline, {
      login: 'receiver',
      source: 'upgrade',
      at: first,
    });
    assert.equal(await restarted.reviewRequestBaseline(manifest, root, 'another-account'), now);
    const current = await store.read();
    current.records.push({
      ...current.records[0]!,
      id: 'other',
      marker: store.marker('other'),
      nativeId: 'other-schedule',
    });
    await store.write(current);
    using db = new DatabaseSync(
      join(service.dependencies.sqliteInstallation!.agentRoot, manifest.agent.id + '.sqlite'),
    );
    db.exec("UPDATE automation_registrations SET data='broken' WHERE id='other'");
    assert.equal(await restarted.reviewRequestBaseline(manifest, root, 'another-account'), now);
    now += 1000;
    assert.equal(await restarted.reviewRequestBaseline(manifest, root, 'replacement'), now);
    assert.equal((await store.record(id))?.reviewBaseline?.login, 'replacement');
  });
  it('should inject the installed prompt and reject stale, changed and cross-session bindings', async () => {
    manifest.automations = jobs([
      {
        id: 'prompt',
        schedule: 'every 1 hour',
        prompt: 'hidden version one',
      },
    ]);
    await service.reconcile(manifest, root);
    const scheduler = { list: async () => native } as never;
    const run = {
      agentId: manifest.agent.id,
      workspaceDir: root,
      sessionKey: 'agent:tanaabot:scheduled',
      sessionId: 'session',
      runId: 'run',
      jobId: native[0]!.id,
    };
    assert.equal(native[0]!.payload.message, automationPromptRequest(manifest.automations[0]!));
    assert.deepEqual(await resolveAutomationPrompt(service, scheduler, manifest, run), {
      prompt: 'hidden version one',
    });
    manifest.automations[0]!.displayName = 'Renamed without synchronization';
    assert.match(
      (await resolveAutomationPrompt(service, scheduler, manifest, run)).prompt!,
      /^hidden version one\n[\s\S]*UPDATE AVAILABLE/u,
    );
    delete manifest.automations[0]!.displayName;
    const { store } = await service.scope(manifest, root);
    const originalLedger = await store.read();
    const routed = await store.read();
    native[0]!.sessionTarget = `session:${run.sessionKey}`;
    routed.records[0]!.nativeHash = nativeAutomationHash(native[0]!);
    await store.write(routed);
    await assert.rejects(
      resolveAutomationPrompt(service, scheduler, manifest, { ...run, sessionKey: 'other' }),
      /session-diverged/,
    );
    native[0]!.sessionTarget = 'isolated';
    routed.records[0]!.nativeHash = originalLedger.records[0]!.nativeHash;
    await store.write(routed);
    const original = structuredClone(native[0]!);
    native[0]!.payload.message = 'unmanaged edit';
    await assert.rejects(resolveAutomationPrompt(service, scheduler, manifest, run), /drift/);
    native[0] = original;
    manifest.automations[0]!.payload = { kind: 'prompt', prompt: 'hidden version two' };
    const driftedPrompt = await resolveAutomationPrompt(service, scheduler, manifest, run);
    assert.match(driftedPrompt.prompt!, /^hidden version one\n/u);
    assert.match(driftedPrompt.prompt!, /✨ UPDATE AVAILABLE/u);
    assert.doesNotMatch(driftedPrompt.prompt!, /hidden version two/u);
    const declarations = manifest.automations;
    manifest.automations = [];
    await assert.rejects(
      resolveAutomationPrompt(service, scheduler, manifest, run),
      /automation-declaration-removed/u,
    );
    manifest.automations = declarations;
    await service.reconcile(manifest, root);
    assert.deepEqual(
      await resolveAutomationPrompt(service, scheduler, manifest, { ...run, runId: 'next' }),
      { prompt: 'hidden version two' },
    );
    const ledger = await store.read();
    native[0]!.payload.message = 'hidden version two';
    ledger.records[0]!.nativeHash = nativeAutomationHash(native[0]!);
    await store.write(ledger);
    const legacyPrompt = await resolveAutomationPrompt(service, scheduler, manifest, run);
    assert.match(legacyPrompt.prompt!, /UPDATE AVAILABLE/u);
    assert.doesNotMatch(legacyPrompt.prompt!, /hidden version two/u);
    await service.reconcile(manifest, root);
    assert.deepEqual(await resolveAutomationPrompt(service, scheduler, manifest, run), {
      prompt: 'hidden version two',
    });
    const missing = await store.read();
    missing.records = [];
    await store.write(missing);
    await assert.rejects(resolveAutomationPrompt(service, scheduler, manifest, run), /unverified/);
  });
  function mockConversations() {
    const sessions = new Map<string, Record<string, unknown>>();
    const request = service.dependencies.request!;
    service.dependencies.request = async (method, params) => {
      if (!method.startsWith('sessions.')) return request(method, params);
      const key = String(params.key ?? params.sessionId);
      if (method === 'sessions.resolve')
        return sessions.has(key) ? { ok: true, key, agentId: 'tanaabot' } : { ok: false };
      if (method === 'sessions.list') return { sessions: [...sessions.values()] };
      if (method === 'sessions.create') {
        sessions.set(key, {
          key,
          sessionId: key,
          workspaceDir: root,
          model: params.model,
          thinkingLevel: params.thinkingLevel,
        });
        return { ok: true };
      }
      if (method === 'sessions.patch') {
        const row = sessions.get(key)!;
        if (params.category) row.category = params.category;
        if (params.autoLabel) row.displayName = params.autoLabel;
        if (params.model) row.model = params.model;
        if (params.thinkingLevel) row.thinkingLevel = params.thinkingLevel;
        return { ok: true };
      }
      throw Error('unexpected session operation');
    };
  }
  it('should isolate invalid pickup preparation and reconcile unrelated automation work', async () => {
    const f = selectionFixture('openclaw');
    manifest.models = { default: { model: 'openai/gpt-6-luna', effort: 'medium' } };
    manifest.github = { username: 'receiver', notifications: f.policy };
    mockConversations();
    const pickupRoot = join(root, 'pickup');
    const storage = await sqliteAgentFixture(pickupRoot, manifest.agent.id);
    const enrollments = await bindPickupStore(storage.sqliteInstallation, manifest.agent.id);
    await enrollments.instance.identity();
    f.client.getMilestone = async () => ({ ...f.milestone, number: 99 });
    service.dependencies.pickup = {
      prepare: () =>
        enrollments.prepare({
          policy: f.policy,
          runtime: 'openclaw',
          scope: 'pickup',
          workspaceDir: root,
          agentId: manifest.agent.id,
          client: f.client,
          timezone: 'UTC',
          now,
        }),
      activate: async () => {
        assert.fail('invalid pickup must not activate');
      },
    };
    let laterWork = false;
    const install = new AgentInstallService({
      lifecycleRegistry: new AgentSystemLifecycleRegistry([
        service.contribution(),
        {
          id: 'after',
          isConfigured: () => true,
          reconcile: async () => {
            laterWork = true;
            return { outcomes: [] };
          },
        },
      ]),
    });
    const result = await install.install({
      runtime: 'openclaw',
      manifest,
      workspaceDir: root,
      sessionDispatchConsent: true,
    });
    assert.equal(laterWork, true);
    assert.ok(
      result.outcomes.some(
        (entry) =>
          entry.stepId === 'github-issue-pickup' && entry.code === 'issue-pickup-milestone-invalid',
      ),
    );
    assert.ok(result.warnings?.some((entry) => entry.code === 'issue-pickup-milestone-invalid'));
    assert.ok(
      result.outcomes.some((entry) => entry.stepId === 'check' && entry.status === 'created'),
    );
    assert.ok(!native.some((job) => String(job.name).endsWith('github-issue-pickup')));
    laterWork = false;
    f.client.getMilestone = async () => {
      throw new GitHubWorkEventClientError(
        'github-notification-resource-missing',
        'milestone unavailable',
        {},
      );
    };
    const missing = await install.install({
      runtime: 'openclaw',
      manifest,
      workspaceDir: root,
      sessionDispatchConsent: true,
    });
    assert.equal(laterWork, true);
    assert.ok(
      missing.warnings.some(
        (entry) =>
          entry.stepId === 'github-issue-pickup' &&
          entry.code === 'github-notification-resource-missing',
      ),
    );
    assert.deepEqual((await enrollments.read()).records, []);
  });

  it('should distinguish matching, drifted and unreadable schedules in chat doctor', async () => {
    await service.reconcile(manifest, root);
    const cli = await service.inspect(manifest, root);
    assert.ok(cli.some(({ code }) => code === 'automation-healthy'));
    calls.length = 0;

    const chat = new AutomationService({
      ...service.dependencies,
      request: undefined,
      async readSchedules() {
        if (fail) throw new Error('private transport details');
        return { enabled: true, jobs: structuredClone(native) };
      },
    });
    const inspect = () =>
      chat.contribution().inspect!({
        manifest,
        workspaceDir: root,
      });

    const matching = await inspect();
    assert.ok(matching.some(({ code }) => code === 'automation-healthy'));
    assert.ok(!matching.some(({ status }) => status === 'drift'));

    native[0]!.schedule = { kind: 'every', everyMs: 60_000 };
    const drift = (await inspect()).find(({ code }) => code === 'automation-drift');
    assert.equal(drift?.stepId, 'check');
    assert.match(drift?.remediation ?? '', /install/iu);
    assert.ok(
      (await service.inspect(manifest, root)).some(({ code }) => code === 'automation-drift'),
    );
    assert.ok(calls.every(({ method }) => method === 'cron.list' || method === 'cron.status'));

    fail = 'read';
    const unavailable = await inspect();
    assert.deepEqual(
      unavailable.map(({ code }) => code),
      ['automation-schedules-not-checked'],
    );
    assert.match(unavailable[0]?.message ?? '', /Schedules not checked: scheduler read failed/u);
    assert.equal(unavailable[0]?.remediation, undefined);
  });

  beforeEach(async () => {
    root = await realpath(await mkdtemp('/tmp/automation-'));
    manifest = {
      schemaVersion: 1,
      agent: { id: 'tanaabot' },
      automations: jobs([{ id: 'check', schedule: 'in 1 hour', run: ['gh', 'api', 'user'] }]),
    };
    native = [];
    modelRows = [];
    preparedModelRows = undefined;
    calls = [];
    now = 1_900_000_000_000;
    revision = 0;
    loaded = true;
    manifestDigest = 'fixture';
    fail = undefined;
    afterWriteFailure = false;
    const request: AutomationGateway = async (method, params) => {
      calls.push({ method, params: structuredClone(params) });
      if (fail === 'second-add' && method === 'cron.add' && native.length === 1)
        throw Object.assign(new Error('secret provider text must not escape'), {
          name: 'GatewayTransportError',
          kind: 'closed',
          code: 1006,
          requestDispatched: false,
          connectionDetails: {},
        });
      if (fail === method) throw new Error('secret provider text must not escape');
      if (
        fail === 'missing-model-auth' &&
        method === 'cron.add' &&
        (params.payload as { kind?: string })?.kind === 'agentTurn'
      )
        throw Object.assign(
          new Error(
            'invalid cron.add params: No route-compatible authentication source is configured for anthropic.',
          ),
          {
            name: 'GatewayClientRequestError',
            gatewayCode: 'INVALID_REQUEST',
            retryable: false,
          },
        );
      if (method === 'models.list') {
        if (params.refresh === true) preparedModelRows = undefined;
        return { models: preparedModelRows ?? modelRows };
      }
      if (method === 'sessions.resolve') return { ok: false };
      if (method === 'cron.status') return { enabled: true, jobs: native.length };
      if (method === 'cron.list') return { jobs: structuredClone(native), hasMore: false };
      if (method === 'cron.get') {
        const job = native.find(({ id }) => id === params.id);
        if (!job) throw new Error('missing');
        return structuredClone(job);
      }
      if (method === 'cron.run') return { ok: true, enqueued: true, runId: 'run-1' };
      if (method === 'cron.runs')
        return {
          entries: [
            {
              ts: now,
              jobId: params.id,
              runId: 'run-1',
              action: 'finished',
              status: 'ok',
              deliveryStatus: 'not-delivered',
              deliveryError: 'secret',
            },
          ],
          total: 1,
          offset: 0,
          limit: params.limit,
          hasMore: false,
          nextOffset: null,
        };
      if (method === 'cron.add') {
        const job = {
          ...structuredClone(params),
          id: `native-${native.length}`,
          configRevision: String(++revision),
          state: {},
        } as NativeAutomation;
        if (job.payload.kind === 'agentTurn' && job.payload.toolsAllow === undefined)
          job.payload.toolsAllow = ['*'];
        native.push(job);
        if (afterWriteFailure) {
          afterWriteFailure = false;
          throw new Error('lost acknowledgement');
        }
        return { job: structuredClone(job), action: 'created' };
      }
      const job = native.find(({ id }) => id === params.id)!;
      assert.equal(params.expectedConfigRevision, job.configRevision);
      const patch = structuredClone(params.patch) as Record<string, unknown>;
      // native at/recurring transitions reset retention when it is omitted.
      const schedule = patch.schedule as Record<string, unknown> | undefined;
      if (patch.deleteAfterRun === undefined && schedule?.kind !== job.schedule.kind) {
        if (schedule?.kind === 'at') job.deleteAfterRun = true;
        else if (job.schedule.kind === 'at' && ['every', 'cron'].includes(String(schedule?.kind)))
          delete job.deleteAfterRun;
      }
      if (patch.payload) {
        const payload = patch.payload as Record<string, unknown>;
        patch.payload =
          payload.kind === job.payload.kind ? { ...job.payload, ...payload } : payload;
        for (const [key, value] of Object.entries(patch.payload as object))
          if (value === null) delete (patch.payload as Record<string, unknown>)[key];
      }
      if (patch.delivery) {
        patch.delivery = { ...(job.delivery as object), ...(patch.delivery as object) };
        for (const [key, value] of Object.entries(patch.delivery as object))
          if (value === null) delete (patch.delivery as Record<string, unknown>)[key];
      }
      Object.assign(job, patch, { configRevision: String(++revision) });
      if (job.payload.kind === 'agentTurn' && job.payload.toolsAllow === undefined)
        job.payload.toolsAllow = ['*'];
      for (const key of ['displayName', 'trigger', 'pacing', 'sessionKey'])
        if (job[key] === null) delete job[key];
      if (afterWriteFailure) {
        afterWriteFailure = false;
        throw new Error('lost acknowledgement');
      }
      return structuredClone(job);
    };
    service = new AutomationService({
      ...(await sqliteAgentFixture(root, manifest.agent.id)),
      profile: root,
      command: ['/usr/bin/node', '/fixed/openclaw.mjs'],
      environment: { OPENCLAW_STATE_DIR: root },
      now: () => now,
      timezone: 'UTC',
      request: createAutomationGateway(async (method, _options, params) =>
        request(method as Parameters<AutomationGateway>[0], params as Record<string, unknown>),
      ),
      manifestService: {
        async loadForAgentId() {
          return loaded
            ? {
                status: 'loaded',
                manifest,
                scope: { workspaceDir: root, agentId: 'tanaabot' },
                path: join(root, 'agent.yaml'),
                diagnostics: [],
                validationChecks: [],
                digest: manifestDigest,
              }
            : { status: 'unresolved', diagnostics: [] };
        },
      },
    });
  });
  it('should acquire missing native auth evidence and skip a paused prompt before creating its conversation or receipt', async () => {
    manifest.automations = jobs([
      {
        id: 'paused',
        enabled: false,
        schedule: 'every 5 minutes',
        prompt: 'inspect',
        model: 'openai/test',
        thread: { name: 'PAUSED' },
      },
    ]);
    modelRows = [
      { provider: 'openai', id: 'test', available: false, unavailableReason: 'missing-auth' },
    ];
    preparedModelRows = [{ provider: 'openai', id: 'test', agentRuntime: { id: 'codex' } }];
    const result = await service.reconcile(manifest, root);
    assert.deepEqual(
      result.outcomes.map(({ status }) => status),
      ['skipped'],
    );
    assert.equal(native.length, 0);
    assert.equal(
      calls.some(({ method }) =>
        ['sessions.resolve', 'sessions.create', 'sessions.patch', 'cron.add'].includes(method),
      ),
      false,
    );
    const { store } = await service.scope(manifest, root);
    assert.deepEqual((await store.read()).records, []);
    assert.ok((await service.inspect(manifest, root)).some(({ status }) => status === 'skipped'));
  });

  for (const reason of ['auth-failed', 'cooldown', undefined])
    it(`should skip a new unavailable prompt with reason ${reason} without claiming missing auth or changing existing jobs`, async () => {
      manifest.automations = jobs([
        { id: 'check', schedule: 'in 1 hour', run: ['echo', 'ok'] },
        { id: 'prompt', schedule: 'in 1 hour', prompt: 'inspect', model: 'openai/test' },
      ]);
      modelRows = [{ provider: 'openai', id: 'test', available: false, unavailableReason: reason }];
      const result = await service.reconcile(manifest, root);
      const skipped = result.outcomes.find(({ stepId }) => stepId === 'prompt');
      assert.equal(skipped?.status, 'skipped');
      assert.equal(skipped?.code, 'automation-model-unavailable');
      assert.doesNotMatch(skipped!.message, /authentication is not configured/);
      assert.equal(native.length, 1);
      assert.equal(native[0]!.payload.kind, 'command');
      assert.equal(
        calls.some(({ method }) => method.startsWith('sessions.')),
        false,
      );
      modelRows[0]!.available = true;
      await service.reconcile(manifest, root);
      assert.equal(native.length, 2);
      const before = structuredClone(native);
      modelRows[0]!.available = false;
      await assert.rejects(service.reconcile(manifest, root), {
        code: 'automation-model-unavailable',
      });
      assert.deepEqual(native, before);
      assert.ok(
        (await service.inspect(manifest, root)).some(
          ({ stepId, status, code }) =>
            stepId === 'prompt' && status === 'blocked' && code === 'automation-model-unavailable',
        ),
      );
    });

  it('should skip only new unauthenticated prompts and install them after authentication is configured', async () => {
    manifest.automations = jobs([
      { id: 'check', schedule: 'in 1 hour', run: ['echo', 'ok'] },
      { id: 'prompt', schedule: 'in 1 hour', prompt: 'inspect', model: 'openai/test' },
    ]);
    modelRows = [
      { provider: 'openai', id: 'test', available: false, unavailableReason: 'missing-auth' },
    ];
    const first = await service.reconcile(manifest, root);
    assert.ok(
      first.outcomes.some(({ stepId, status }) => stepId === 'prompt' && status === 'skipped'),
    );
    assert.equal(first.warnings?.length ?? 0, 0);
    assert.equal(native.length, 1);
    assert.equal(native[0]!.payload.kind, 'command');
    const { store } = await service.scope(manifest, root);
    assert.equal(
      (await store.read()).records.some(({ id }) => id === 'prompt'),
      false,
    );
    assert.ok(
      (await service.inspect(manifest, root)).some(
        ({ stepId, status }) => stepId === 'prompt' && status === 'skipped',
      ),
    );
    modelRows[0] = { ...modelRows[0], available: true, unavailableReason: undefined };
    await service.reconcile(manifest, root);
    assert.equal(native.length, 2);
    const ids = native.map(({ id }) => id);
    await service.reconcile(manifest, root);
    assert.deepEqual(
      native.map(({ id }) => id),
      ids,
    );
    modelRows[0] = { ...modelRows[0], available: false, unavailableReason: 'missing-auth' };
    assert.ok(
      (await service.inspect(manifest, root)).some(
        ({ stepId, status }) => stepId === 'prompt' && status === 'blocked',
      ),
    );
    await assert.rejects(service.reconcile(manifest, root), {
      code: 'automation-model-auth-missing',
    });
    assert.deepEqual(
      native.map(({ id }) => id),
      ids,
    );
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('should report observed scheduler names without repairing naming drift', async () => {
    await service.reconcile(manifest, root);
    calls = [];
    for (const name of ['🛠️ Smutlord: scheduler-only', '🛠️ Emori: scheduler-only']) {
      native[0]!.name = name;
      const findings = await service.inspect(manifest, root);
      assert.equal(findings[0]?.code, 'automation-drift');
      assert.equal(
        findings[0]?.automationName,
        name.startsWith('🛠️ Smutlord') ? 'SMUTLORD: SCHEDULER-ONLY' : 'EMORI: SCHEDULER-ONLY',
      );
      assert.equal(native[0]!.name, name);
    }
    assert.ok(
      calls.every(({ method }) => !['cron.add', 'cron.update', 'cron.remove'].includes(method)),
    );
  });
  const mutations = () =>
    calls.filter(({ method }) => ['cron.add', 'cron.update'].includes(method));

  it('should refuse finite bounds before scheduler writes and skip codex-only declarations', async () => {
    await service.reconcile(manifest, root);
    const before = structuredClone(native);
    for (const bounds of [{ count: 3 }, { until: '2026-12-01T00:00:00Z' }]) {
      manifest.automations = jobs([
        { id: 'check', schedule: { every: '1 hour', ...bounds }, run: ['true'] },
      ]);
      calls = [];
      await assert.rejects(
        service.reconcile(manifest, root),
        (error: unknown) =>
          error instanceof AgentSystemLifecycleError &&
          error.code === 'automation-schedule-bounds-unsupported',
      );
      assert.deepEqual(native, before);
      assert.ok(
        calls.every(({ method }) => !['cron.add', 'cron.update', 'cron.remove'].includes(method)),
      );
    }
    manifest.automations = jobs([
      {
        id: 'codex-only',
        runtimes: ['codex'],
        schedule: { every: '1 hour', count: 1 },
        prompt: 'Review.',
      },
    ]);
    // retain the original declarations so runtime filtering does not retire them.
    manifest.automations.unshift(
      ...jobs([{ id: 'check', schedule: 'in 1 hour', run: ['gh', 'api', 'user'] }]),
    );
    calls = [];
    await service.reconcile(manifest, root);
    assert.equal(
      native.some((item) => String(item.name).includes('codex-only')),
      false,
    );
  });

  for (const payload of [{ run: ['node', 'task.js'] }, { prompt: 'Review.' }])
    it(`should migrate declared ${'run' in payload ? 'command' : 'prompt'} names without changing job state`, async () => {
      manifest.agent.name = 'Different display identity';
      manifest.automations = jobs([
        { id: 'github-declared-job', schedule: 'every 1 hour', enabled: false, ...payload },
      ]);
      await service.reconcile(manifest, root);
      const { store } = await service.scope(manifest, root);
      const ledger = await store.read();
      const record = structuredClone(ledger.records[0]!);
      native[0]!.name = 'Agent System: github-declared-job';
      native[0]!.state = { lastRunAtMs: now, lastRunStatus: 'ok', nextRunAtMs: now + 3600000 };
      ledger.records[0]!.nativeHash = nativeAutomationHash(native[0]!);
      await store.write(ledger);
      const before = structuredClone(native[0]!);
      calls = [];
      await service.reconcile(manifest, root);
      assert.deepEqual(
        mutations().map(({ method, params }) => ({ method, patch: params.patch })),
        [{ method: 'cron.update', patch: { name: 'TANAABOT: github-declared-job' } }],
      );
      assert.deepEqual(native[0], {
        ...before,
        name: 'TANAABOT: github-declared-job',
        configRevision: native[0]!.configRevision,
      });
      const after = (await store.read()).records[0]!;
      assert.deepEqual(after, { ...record, nativeHash: nativeAutomationHash(native[0]!) });
      calls = [];
      await service.reconcile(manifest, root);
      assert.deepEqual(mutations(), []);
    });

  for (const state of ['recurring', 'disabled', 'completed'] as const)
    it(`should migrate legacy capture for ${state} jobs without replacing or rescheduling them`, async () => {
      if (state !== 'completed')
        manifest.automations = jobs([
          {
            id: 'check',
            schedule: 'every 1 hour',
            enabled: state !== 'disabled',
            run: ['gh', 'api', 'user'],
          },
        ]);
      await service.reconcile(manifest, root);
      assert.equal(native[0]!.payload.outputMaxBytes, undefined);
      native[0]!.payload.outputMaxBytes = 16384;
      native[0]!.state = {
        lastRunAtMs: now,
        lastRunStatus: 'ok',
        ...(state === 'completed' ? {} : { nextRunAtMs: now + 3600000 }),
      };
      if (state === 'completed') native[0]!.enabled = false;
      const { store } = await service.scope(manifest, root);
      const ledger = await store.read();
      ledger.records[0]!.nativeHash = nativeAutomationHash(native[0]!);
      await store.write(ledger);
      const before = structuredClone(native[0]!);
      const record = structuredClone(ledger.records[0]!);
      if (state === 'recurring') {
        await service.admit(manifest, root, 'check', record.hash);
        await service.run(manifest, root, 'check');
      }
      assert.ok(
        (await service.inspect(manifest, root)).some(({ code }) => code === 'automation-drift'),
      );
      calls = [];
      await service.reconcile(manifest, root);
      assert.equal(native.length, 1);
      assert.deepEqual(native[0], {
        ...before,
        configRevision: native[0]!.configRevision,
        payload: { ...before.payload, outputMaxBytes: 16777216 },
      });
      assert.deepEqual(
        mutations().map(({ params }) => params.patch),
        [{ payload: { ...before.payload, outputMaxBytes: 16777216, toolsAllow: null } }],
      );
      const after = (await store.read()).records[0]!;
      assert.deepEqual(after, {
        ...record,
        nativeHash: nativeAutomationHash(native[0]!),
        ...(state === 'completed' ? { completion: 'ok' } : {}),
      });
      if (state === 'recurring') {
        await service.admit(manifest, root, 'check', after.hash);
        await service.run(manifest, root, 'check');
        native[0]!.payload.outputMaxBytes = 42;
        await assert.rejects(service.run(manifest, root, 'check'), /execution-drift/);
        await assert.rejects(service.admit(manifest, root, 'check', after.hash), /execution-drift/);
        native[0]!.payload.outputMaxBytes = 16777216;
      }
      calls = [];
      await service.reconcile(manifest, root);
      assert.deepEqual(mutations(), []);
      assert.equal(
        (await service.inspect(manifest, root)).some(({ code }) => code === 'automation-drift'),
        false,
      );
    });

  it('should admit scheduled commands on both sides of an output-only native update', async () => {
    await service.reconcile(manifest, root);
    native[0]!.payload.outputMaxBytes = 16384;
    const { store } = await service.scope(manifest, root);
    const ledger = await store.read();
    const record = ledger.records[0]!;
    record.nativeHash = nativeAutomationHash(native[0]!);
    await store.write(ledger);
    const original = service.dependencies.request!;
    let admissions = 0;
    service.dependencies.request = async (method, params) => {
      if (method !== 'cron.update') return original(method, params);
      await service.admit(manifest, root, 'check', record.hash);
      admissions++;
      const response = await original(method, params);
      await service.admit(manifest, root, 'check', record.hash);
      admissions++;
      return response;
    };
    await service.reconcile(manifest, root);
    assert.equal(admissions, 2);
    assert.equal(native[0]!.payload.outputMaxBytes, 16777216);
  });

  it('should keep the old capture configuration runnable after a rejected update without allowing drift', async () => {
    await service.reconcile(manifest, root);
    native[0]!.payload.outputMaxBytes = 16384;
    const { store } = await service.scope(manifest, root);
    const ledger = await store.read();
    ledger.records[0]!.nativeHash = nativeAutomationHash(native[0]!);
    await store.write(ledger);
    fail = 'cron.update';
    await assert.rejects(service.reconcile(manifest, root));
    const hash = ledger.records[0]!.hash;
    await service.admit(manifest, root, 'check', hash);
    const before = structuredClone(native[0]!);
    for (const change of [
      { payload: { ...before.payload, outputMaxBytes: 42 } },
      { payload: { ...before.payload, argv: ['another-command'] } },
      { schedule: { kind: 'every', everyMs: 1000 } },
      { enabled: false },
      { state: { autoDisabled: true } },
    ]) {
      native[0] = { ...before, ...change };
      await assert.rejects(service.admit(manifest, root, 'check', hash), /execution-drift/);
    }
    native[0] = before;
    await service.admit(manifest, root, 'check', hash);
    native[0]!.enabled = false;
    native[0]!.state = { lastRunAtMs: now, lastRunStatus: 'ok' };
    fail = undefined;
    await service.reconcile(manifest, root);
    assert.equal(native[0]!.enabled, false);
    assert.deepEqual(native[0]!.state, { lastRunAtMs: now, lastRunStatus: 'ok' });
    assert.equal(native[0]!.payload.outputMaxBytes, 16777216);
    assert.equal((await store.read()).records[0]!.pending, undefined);
  });

  for (const changed of ['command', 'schedule'] as const)
    it(`should keep pending ${changed} changes blocked even when they also migrate capture`, async () => {
      await service.reconcile(manifest, root);
      native[0]!.payload.outputMaxBytes = 16384;
      const { store, context } = await service.scope(manifest, root);
      const ledger = await store.read();
      ledger.records[0]!.nativeHash = nativeAutomationHash(native[0]!);
      await store.write(ledger);
      manifest.automations = jobs([
        {
          id: 'check',
          schedule: changed === 'schedule' ? 'in 2 hours' : 'in 1 hour',
          run: changed === 'command' ? ['gh', 'api', 'repos'] : ['gh', 'api', 'user'],
        },
      ]);
      afterWriteFailure = true;
      await assert.rejects(service.reconcile(manifest, root));
      const hash = effectiveAutomation(manifest.automations[0]!, context).hash;
      await assert.rejects(
        service.admit(manifest, root, 'check', hash),
        /automation-recovery-required/u,
      );
    });

  it('should reject a substantive pending update recorded during native admission readback', async () => {
    await service.reconcile(manifest, root);
    const { store } = await service.scope(manifest, root);
    const ledger = await store.read();
    const original = service.dependencies.request!;
    service.dependencies.request = async (method, params) => {
      const response = await original(method, params);
      if (method === 'cron.get') {
        ledger.records[0]!.pending = { kind: 'update', nativeHash: 'a'.repeat(64) };
        await store.write(ledger);
      }
      return response;
    };
    await assert.rejects(
      service.admit(manifest, root, 'check', ledger.records[0]!.hash),
      /automation-recovery-required/u,
    );
  });

  for (const observed of ['before', 'after'] as const)
    it(`should admit when migration completes around the ${observed} native read`, async () => {
      await service.reconcile(manifest, root);
      native[0]!.payload.outputMaxBytes = 16384;
      const { store } = await service.scope(manifest, root);
      const ledger = await store.read();
      ledger.records[0]!.nativeHash = nativeAutomationHash(native[0]!);
      await store.write(ledger);
      const original = service.dependencies.request!;
      let migrate = true;
      service.dependencies.request = async (method, params) => {
        if (method !== 'cron.get' || !migrate) return original(method, params);
        migrate = false;
        const before = observed === 'before' ? await original(method, params) : undefined;
        await service.reconcile(manifest, root);
        return before ?? original(method, params);
      };
      await service.admit(manifest, root, 'check', ledger.records[0]!.hash);
      assert.equal(native[0]!.payload.outputMaxBytes, 16777216);
      assert.equal((await store.read()).records[0]!.pending, undefined);
    });

  for (const completed of [false, true])
    it(`should recover an acknowledged-lost capture migration without replaying its update with completion ${completed}`, async () => {
      await service.reconcile(manifest, root);
      native[0]!.payload.outputMaxBytes = 12345;
      const { store } = await service.scope(manifest, root);
      const ledger = await store.read();
      ledger.records[0]!.nativeHash = nativeAutomationHash(native[0]!);
      await store.write(ledger);
      afterWriteFailure = true;
      await assert.rejects(service.reconcile(manifest, root));
      assert.equal(native[0]!.payload.outputMaxBytes, 16777216);
      assert.equal((await store.read()).records[0]!.pending?.kind, 'update');
      await service.admit(manifest, root, 'check', ledger.records[0]!.hash);
      if (completed) {
        native[0]!.enabled = false;
        native[0]!.state = { lastRunAtMs: now, lastRunStatus: 'ok' };
        await assert.rejects(
          service.admit(manifest, root, 'check', ledger.records[0]!.hash),
          /execution-drift/,
        );
      }
      const before = structuredClone(native[0]!);
      calls = [];
      await service.reconcile(manifest, root);
      assert.deepEqual(mutations(), []);
      assert.deepEqual(native[0], before);
      assert.equal((await store.read()).records[0]!.pending, undefined);
    });

  it('should relabel completed one-shots without rearming them or changing command hashes', async () => {
    await service.reconcile(manifest, root);
    native[0]!.state = { lastRunAtMs: now, lastRunStatus: 'ok' };
    await service.reconcile(manifest, root);
    const before = structuredClone(native[0]!);
    const { store } = await service.scope(manifest, root);
    const record = (await store.read()).records[0]!;
    for (const label of ['🔄 NIGHTLY REFRESH', '🔄 RENAMED', undefined]) {
      manifest.automations![0]!.displayName = label;
      assert.ok(
        (await service.inspect(manifest, root)).some(({ code }) => code === 'automation-drift'),
      );
      calls = [];
      await service.reconcile(manifest, root);
      assert.deepEqual(
        mutations().map(({ params }) => params.patch),
        [{ displayName: label ?? null }],
      );
      assert.deepEqual(native[0], {
        ...before,
        configRevision: native[0]!.configRevision,
        ...(label ? { displayName: label } : {}),
      });
      assert.equal(native.length, 1);
      assert.deepEqual((await store.read()).records[0]!.anchorMs, record.anchorMs);
      assert.equal((await store.read()).records[0]!.generation, record.generation);
      calls = [];
      await service.reconcile(manifest, root);
      assert.equal(mutations().length, 0);
    }
  });

  it('should reuse discovery only for the owned running cron occurrence and target session', async () => {
    await service.reconcile(manifest, root);
    const job = native[0]!;
    job.sessionTarget = 'session:coordinator';
    job.state.runningAtMs = now;
    const caller = { jobId: job.id, sessionKey: 'coordinator' };
    const passive = new AutomationService({ ...service.dependencies, request: undefined });
    const read = (id: string) => service.dependencies.request!('cron.get', { id });
    assert.equal(await passive.occurrenceStartedAt(manifest, root, 'check', caller, read), now);
    assert.equal(
      await passive.occurrenceStartedAt(
        manifest,
        root,
        'check',
        { ...caller, jobId: 'foreign' },
        read,
      ),
      undefined,
    );
    assert.equal(
      await passive.occurrenceStartedAt(
        manifest,
        root,
        'check',
        {
          ...caller,
          sessionKey: 'foreign',
        },
        read,
      ),
      undefined,
    );
    delete job.state.runningAtMs;
    assert.equal(
      await passive.occurrenceStartedAt(manifest, root, 'check', caller, read),
      undefined,
    );
    await assert.rejects(
      passive.occurrenceStartedAt(manifest, root, 'check', caller, async () => ({
        ...job,
        agentId: 'foreign',
      })),
      { code: 'automation-ownership-conflict' },
    );
    await assert.rejects(
      passive.occurrenceStartedAt(manifest, root, 'check', caller, async () => {
        throw new Error('read-denied');
      }),
      /read-denied/u,
    );
  });

  it('should pause and restore exact native settings without changing the installed receipt', async () => {
    await service.reconcile(manifest, root);
    const { store } = await service.scope(manifest, root);
    const before = await store.read();
    const snapshot = await service.notificationResetSnapshot(manifest, root, 'check');
    await service.notificationResetToggle(manifest, root, snapshot, false);
    assert.equal(native[0]!.enabled, false);
    await service.notificationResetToggle(manifest, root, snapshot, true);
    assert.equal(native[0]!.enabled, snapshot.enabled);
    assert.deepEqual(await store.read(), before);
    native[0]!.name = 'changed externally';
    await assert.rejects(
      service.notificationResetToggle(manifest, root, snapshot, false),
      /notification-reset-automation-changed/u,
    );
  });

  it('should defer offline install without synchronizing disabled jobs and later converge online', async () => {
    manifest.automations![0]!.enabled = false;
    const online = service.dependencies.request!;
    const offlineMethods: string[] = [];
    service.dependencies.request = createAutomationGateway(async (method) => {
      offlineMethods.push(method);
      throw Object.assign(new Error('secret connection details'), {
        name: 'GatewayTransportError',
        kind: 'closed',
        code: 1006,
        requestDispatched: false,
        connectionDetails: {},
      });
    });
    const otherWork: string[] = [];
    const install = new AgentInstallService({
      lifecycleRegistry: new AgentSystemLifecycleRegistry([
        {
          id: 'before',
          isConfigured: () => true,
          reconcile: async () => {
            otherWork.push('before');
            return { outcomes: [] };
          },
        },
        service.contribution(),
        {
          id: 'after',
          isConfigured: () => true,
          reconcile: async () => {
            otherWork.push('after');
            return { outcomes: [] };
          },
        },
      ]),
    });
    const input = { runtime: 'openclaw' as const, manifest, workspaceDir: root };
    const { store } = await service.scope(manifest, root);
    const before = await store.read();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await install.install(input);
      assert.equal(result.warnings[0]?.code, 'automation-sync-deferred');
      assert.deepEqual(
        result.outcomes
          .filter(({ component }) => component === 'automations')
          .map(({ code, status }) => ({ code, status })),
        [{ code: 'automation-sync-deferred', status: 'skipped' }],
      );
      assert.deepEqual(await store.read(), before);
      assert.equal(native.length, 0);
    }
    assert.deepEqual(otherWork, ['before', 'after', 'before', 'after']);
    assert.deepEqual(offlineMethods, ['cron.list', 'cron.list', 'cron.list', 'cron.list']);
    const gateway = { unreachable: false };
    const cli = new AgentSystemLifecycleRegistry(
      [service.contribution()],
      undefined,
      'openclaw-cli',
    );
    const findings = await cli.inspect(input);
    assert.deepEqual(
      findings.map(({ status }) => status),
      ['unavailable'],
    );
    const deferred = await cli.reconcile(input);
    assert.equal(deferred.outcomes[0]?.status, 'deferred');
    assert.deepEqual(deferred.warnings, []);
    gateway.unreachable = true;
    const requests = offlineMethods.length;
    const partial = await install.install({ ...input, gateway });
    assert.equal(
      partial.outcomes.find(({ component }) => component === 'automations')?.status,
      'deferred',
    );
    assert.equal(offlineMethods.length, requests);
    assert.deepEqual(await store.read(), before);
    await assert.rejects(service.reconcile(manifest, root), {
      code: 'automation-gateway-unavailable',
    });
    service.dependencies.request = online;
    const synchronized = await cli.reconcile(input);
    assert.equal(synchronized.warnings.length, 0);
    assert.equal(
      synchronized.outcomes.find(({ component }) => component === 'automations')?.status,
      'created',
    );
    assert.equal(native[0]?.enabled, false);
    assert.ok(calls.some(({ method }) => method === 'cron.get'));
    calls = [];
    const repeated = await service.reconcile(manifest, root);
    assert.equal(repeated.outcomes[0]?.status, 'unchanged');
    assert.equal(mutations().length, 0);
    assert.ok(!calls.some(({ method }) => method === 'cron.run'));
  });

  it('should preserve existing jobs and ownership while install synchronization is deferred', async () => {
    await service.reconcile(manifest, root);
    const before = structuredClone(native);
    const { store } = await service.scope(manifest, root);
    const ledger = await store.read();
    manifest.automations = [];
    service.dependencies.request = createAutomationGateway(async () => {
      throw Object.assign(new Error('secret'), {
        name: 'GatewayTransportError',
        kind: 'timeout',
        requestDispatched: false,
        connectionDetails: {},
      });
    });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await service.contribution().reconcile!({ manifest, workspaceDir: root });
      assert.equal(result.warnings?.[0]?.code, 'automation-sync-deferred');
      assert.deepEqual(native, before);
      assert.deepEqual(await store.read(), ledger);
    }
  });

  it('should validate declarations before attempting offline scheduler discovery', async () => {
    let requests = 0;
    service.dependencies.request = createAutomationGateway(async () => {
      requests += 1;
      throw Object.assign(new Error('secret'), {
        name: 'GatewayTransportError',
        kind: 'timeout',
        requestDispatched: false,
        connectionDetails: {},
      });
    });
    manifest.automations![0]!.overrides.openclaw = { effort: 'unsupported' };
    await assert.rejects(service.contribution().reconcile!({ manifest, workspaceDir: root }), {
      code: 'automation-effort-unsupported',
    });
    assert.equal(requests, 0);
    assert.equal(native.length, 0);
  });

  for (const available of [true, undefined])
    it(`should use definitive cron auth rejection with catalog availability ${available} and enroll once auth is configured`, async () => {
      manifest.automations = jobs([
        { id: 'prompt', schedule: 'in 1 hour', prompt: 'inspect', model: 'anthropic/test' },
        { id: 'command', schedule: 'in 1 hour', run: ['echo', 'ok'] },
      ]);
      // Both positive and unknown catalog evidence defer to scheduled-auth rejection.
      modelRows = [{ provider: 'anthropic', id: 'test', available }];
      fail = 'missing-model-auth';
      const first = await service.reconcile(manifest, root);
      assert.ok(
        first.outcomes.some(
          (item) =>
            item.stepId === 'prompt' &&
            item.status === 'skipped' &&
            item.code === 'automation-model-auth-missing',
        ),
      );
      assert.equal(native.length, 1);
      assert.equal(native[0]!.payload.kind, 'command');
      const { store } = await service.scope(manifest, root);
      assert.equal(
        (await store.read()).records.some(({ id }) => id === 'prompt'),
        false,
      );
      if (available === undefined) {
        const findings = await service.inspect(manifest, root);
        assert.ok(
          findings.some(
            (item) =>
              item.stepId === 'prompt' &&
              item.status === 'skipped' &&
              item.code === 'automation-model-readiness-unresolved',
          ),
        );
      }
      fail = undefined;
      await service.reconcile(manifest, root);
      await service.reconcile(manifest, root);
      assert.ok(
        (await service.inspect(manifest, root)).some(
          (item) => item.stepId === 'prompt' && item.status === 'healthy',
        ),
      );
      assert.equal(native.length, 2);
      // A previously owned job is not a new optional enrollment. Its recovery
      // evidence must survive instead of treating it as an optional install.
      const retained = (await store.read()).records.find(({ id }) => id === 'prompt');
      native = native.filter((job) => job.payload.kind === 'command');
      fail = 'missing-model-auth';
      await assert.rejects(service.reconcile(manifest, root), {
        code: 'automation-native-job-missing',
      });
      assert.deepEqual(
        (await store.read()).records.find(({ id }) => id === 'prompt'),
        retained,
      );
    });

  it('should keep gateway auth rejection and unknown failures fatal during install', async () => {
    for (const [failure, code] of [
      [
        Object.assign(new Error('secret'), {
          name: 'GatewayClientRequestError',
          gatewayCode: 'FORBIDDEN',
          retryable: false,
        }),
        'automation-gateway-rejected',
      ],
      [
        Object.assign(new Error('secret'), { name: 'GatewayCredentialsRequiredError' }),
        'automation-gateway-failed',
      ],
      [
        Object.assign(new Error('secret'), {
          name: 'GatewayTransportError',
          kind: 'closed',
          code: 1008,
          requestDispatched: false,
          connectionDetails: {},
        }),
        'automation-gateway-failed',
      ],
      [
        Object.assign(new Error('secret'), {
          name: 'GatewayTransportError',
          kind: 'timeout',
          requestDispatched: true,
          connectionDetails: {},
        }),
        'automation-gateway-failed',
      ],
      [new Error('gateway unavailable: secret'), 'automation-gateway-failed'],
    ] as const) {
      service.dependencies.request = createAutomationGateway(async () => {
        throw failure;
      });
      const cli = new AgentSystemLifecycleRegistry(
        [service.contribution()],
        undefined,
        'openclaw-cli',
      );
      const input = { runtime: 'openclaw' as const, manifest, workspaceDir: root };
      assert.equal((await cli.inspect(input))[0]?.status, 'blocked');
      await assert.rejects(cli.reconcile(input), (error: unknown) => {
        assert.ok(error instanceof AgentSystemLifecycleError);
        assert.equal(error.code, code);
        assert.deepEqual(error.progress?.warnings, []);
        assert.deepEqual(error.progress?.outcomes, []);
        assert.ok(!JSON.stringify(error).includes('secret'));
        return true;
      });
    }
    assert.equal(native.length, 0);
  });

  it('should keep ownership conflicts fatal during install without changing jobs', async () => {
    await service.reconcile(manifest, root);
    native[0]!.agentId = 'other';
    const before = structuredClone(native);
    calls = [];
    await assert.rejects(service.contribution().reconcile!({ manifest, workspaceDir: root }), {
      code: 'automation-ownership-conflict',
    });
    assert.deepEqual(native, before);
    assert.equal(mutations().length, 0);
  });

  for (const ending of ['unchanged', 'committed', 'drift', 'conflict', 'disabled'] as const)
    it(`should reconcile job activation interrupted by a plugin reload: ${ending}`, async () => {
      const online = service.dependencies.request!;
      let attempts = 0;
      service.dependencies.request = createAutomationGateway(
        async (method, _options, input) => {
          const params = input as Record<string, unknown>;
          const send = () => online(method as Parameters<AutomationGateway>[0], params);
          if (method !== 'cron.update' || ++attempts > 2) return send();
          assert.deepEqual(params.patch, { enabled: true });
          if (ending === 'committed' || ending === 'drift') await send();
          if (ending === 'drift') native[0]!.name = 'changed';
          if (ending === 'conflict') native[0]!.configRevision = 'changed';
          if (ending === 'disabled') native[0]!.state.autoDisabled = true;
          throw Object.assign(
            new Error(
              'PluginInstanceUnavailableError: Plugin agent-system was reloaded or disabled; use its current tools.',
            ),
            { name: 'GatewayClientRequestError', gatewayCode: 'UNAVAILABLE', retryable: false },
          );
        },
        async () => {},
      );
      const install = service.reconcile(manifest, root);
      if (ending === 'unchanged' || ending === 'committed') {
        await install;
        assert.equal(native[0]!.enabled, true);
        const { store } = await service.scope(manifest, root);
        assert.equal((await store.read()).records[0]?.pending, undefined);
        await service.reconcile(manifest, root);
        assert.deepEqual(
          mutations().map(({ method }) => method),
          ['cron.add', 'cron.update'],
        );
      } else {
        const codes = {
          drift: 'automation-readback-diverged',
          conflict: 'automation-native-snapshot-diverged',
          disabled: 'automation-native-safety-disabled',
        };
        await assert.rejects(install, { code: codes[ending] });
        assert.equal(native[0]!.enabled, ending === 'drift');
      }
      assert.equal(attempts, ending === 'unchanged' ? 3 : 1);
    });

  it('should fail install on unavailable readback after a write and retain recovery state', async () => {
    const online = service.dependencies.request!;
    service.dependencies.request = createAutomationGateway(async (method, _options, params) => {
      if (method === 'cron.get')
        throw Object.assign(new Error('secret'), {
          name: 'GatewayTransportError',
          kind: 'timeout',
          requestDispatched: false,
          connectionDetails: {},
        });
      return online(method as Parameters<AutomationGateway>[0], params as Record<string, unknown>);
    });
    await assert.rejects(
      service.contribution().reconcile!({ manifest, workspaceDir: root }),
      (error: unknown) => {
        assert.ok(error instanceof AgentSystemLifecycleError);
        assert.equal(error.code, 'automation-gateway-unavailable');
        assert.deepEqual(error.progress?.warnings, []);
        return true;
      },
    );
    assert.equal(native.length, 1);
    assert.equal(native[0]?.enabled, false);
    const { store } = await service.scope(manifest, root);
    assert.equal((await store.read()).records[0]?.pending?.kind, 'create');
    service.dependencies.request = online;
    await service.reconcile(manifest, root);
    assert.equal(native.length, 1);
    assert.equal((await store.read()).records[0]?.pending, undefined);
  });

  it('should keep divergent readback fatal during install', async () => {
    const online = service.dependencies.request!;
    service.dependencies.request = async (method, params) => {
      const result = await online(method, params);
      return method === 'cron.get' ? { ...result, enabled: true } : result;
    };
    await assert.rejects(service.contribution().reconcile!({ manifest, workspaceDir: root }), {
      code: 'automation-readback-diverged',
    });
    assert.equal(native.length, 1);
    assert.equal(native[0]?.enabled, false);
  });

  it('should install the derived v2 job and group, detect drift and converge without duplicates', async () => {
    const { sqliteInstallation } = await sqliteAgentFixture(root, manifest.agent.id);
    service = new AutomationService({
      ...service.dependencies,
      sqliteInstallation,
    });
    const sessions = new Map<string, Record<string, unknown>>();
    let saveCategory = true;
    const original = service.dependencies.request!;
    service.dependencies.request = async (method, params) => {
      if (!method.startsWith('sessions.')) return original(method, params);
      calls.push({ method, params: structuredClone(params) });
      const key = String(params.key ?? params.sessionId);
      if (method === 'sessions.resolve')
        return sessions.has(key) ? { ok: true, key, agentId: 'tanaabot' } : { ok: false };
      if (method === 'sessions.list') return { sessions: [...sessions.values()] };
      if (method === 'sessions.create') {
        assert.equal(params.cwd, root);
        sessions.set(key, {
          key,
          sessionId: 'intake-session',
          workspaceDir: root,
          model: params.model,
          thinkingLevel: params.thinkingLevel,
        });
        return { ok: true };
      }
      if (method === 'sessions.patch') {
        assert.equal(params.expectedSessionId, 'intake-session');
        const row = sessions.get(key)!;
        if (params.autoLabel)
          Object.assign(row, { autoLabel: params.autoLabel, displayName: params.autoLabel });
        if (params.category && saveCategory) row.category = params.category;
        if (params.model) row.model = params.model;
        if (params.thinkingLevel) row.thinkingLevel = params.thinkingLevel;
        return { ok: true };
      }
      throw Error('unexpected session operation');
    };
    const policy = { ...intakeFixture().policy, runtimes: ['openclaw' as const, 'codex' as const] };
    manifest.automations = [];
    manifest.models = {
      default: { model: 'openai/gpt-6-luna', effort: 'medium' },
      low: { model: 'openai/gpt-6-luna', effort: 'medium' },
      medium: { model: 'openai/gpt-6-luna', effort: 'medium' },
      high: { model: 'openai/gpt-6-luna', effort: 'high' },
    };
    manifest.github = { username: 'tanaabot', notifications: policy };
    const skipped = await service.reconcile(manifest, root);
    assert.ok(
      skipped.outcomes.some(
        ({ code, status }) =>
          code === 'automation-model-readiness-unresolved' && status === 'skipped',
      ),
    );
    assert.ok(
      calls.some(({ method, params }) => method === 'models.list' && params.refresh === true),
    );
    assert.equal(native.length, 0);
    assert.equal(sessions.size, 0);

    modelRows = [{ provider: 'openai', id: 'gpt-6-luna', available: true }];
    await service.reconcile(manifest, root);
    assert.equal(native.length, 1);
    assert.equal(sessions.size, 1);
    modelRows = [];
    assert.ok(
      (await service.reconcile(manifest, root)).outcomes.some(
        ({ status }) => status === 'unchanged',
      ),
    );
    assert.equal(native.length, 1);
    assert.equal(native[0]!.enabled, true);
    assert.equal(native[0]!.name, 'AGENT SYSTEM: github-issue-assignment');
    assert.equal(native[0]!.displayName, '📥 ISSUE ASSIGNMENTS');
    assert.equal([...sessions.values()][0]!.displayName, 'ISSUE ASSIGNMENTS');
    assert.ok(native[0]!.trigger);
    assert.equal([...sessions.values()][0]!.category, 'AGENT SYSTEM');
    const passive = new AutomationService({ ...service.dependencies, request: undefined });
    const authority = { signal: new AbortController().signal };
    const dispatch = createDispatchTool({
      api: { on() {} },
      automations: passive,
      credential: {
        async use<T>(
          received: DispatchAuthority,
          callback: (request: DispatchRequest) => Promise<T>,
        ) {
          assert.equal(received, authority);
          return callback((method, params) =>
            original(method as Parameters<AutomationGateway>[0], params),
          );
        },
      },
    } as unknown as Parameters<typeof createDispatchTool>[0]);
    native[0]!.state.runningAtMs = now;
    const observationStart = calls.length;
    assert.equal(
      await dispatch.service.dependencies.occurrenceStartedAt!(
        manifest,
        root,
        {
          jobId: native[0]!.id,
          sessionKey: String(native[0]!.sessionTarget).slice('session:'.length),
          sessionId: 'intake-session',
          runId: 'manual-intake',
          toolCallId: 'next',
        },
        authority,
      ),
      now,
    );
    assert.deepEqual(calls.slice(observationStart), [
      { method: 'cron.get', params: { id: native[0]!.id } },
    ]);
    delete native[0]!.state.runningAtMs;
    const identity = native[0]!.id;
    const coordinator = native[0]!.sessionTarget;
    assert.equal(
      await dispatch.service.dependencies.coordinator(manifest, root),
      String(coordinator).slice('session:'.length),
    );
    const schedule = structuredClone(native[0]!.schedule);
    assert.equal(native[0]!.payload.model, 'openai/gpt-6-luna');
    policy.issueAssignment!.model = 'high';
    policy.issueAssignment!.effort = 'low';
    await service.reconcile(manifest, root);
    assert.equal(native[0]!.id, identity);
    assert.equal(native[0]!.sessionTarget, coordinator);
    assert.deepEqual(native[0]!.schedule, schedule);
    assert.equal(native[0]!.payload.model, 'openai/gpt-6-luna');
    assert.equal(native[0]!.payload.thinking, 'low');
    const { store, context } = await service.scope(manifest, root);
    native[0]!.name = 'Agent System: github-issue-assignment';
    const legacy = await store.read();
    legacy.records[0]!.nativeHash = nativeAutomationHash(native[0]!);
    await store.write(legacy);
    const beforeRename = structuredClone(native[0]!);
    calls = [];
    await service.reconcile(manifest, root);
    assert.deepEqual(
      mutations().map(({ params }) => params.patch),
      [{ name: 'AGENT SYSTEM: github-issue-assignment' }],
    );
    const renamed: NativeAutomation = {
      ...beforeRename,
      name: 'AGENT SYSTEM: github-issue-assignment',
      configRevision: native[0]!.configRevision,
    };
    assert.deepEqual(native[0], renamed);
    calls = [];
    await service.reconcile(manifest, root);
    assert.deepEqual(mutations(), []);
    const ledger = await store.read();
    const oldJob = structuredClone(openclawIntakeJobs(manifest)[0]!);
    native[0]!.name = 'Agent System: github-issue-assignment';
    delete native[0]!.displayName;
    oldJob.payload = {
      kind: 'command',
      run: { kind: 'exec', executable: 'node', args: ['legacy-intake.js'] },
    };
    native[0]!.payload = {
      kind: 'command',
      argv: ['node', 'legacy-intake.js'],
      outputMaxBytes: 16384,
    };
    ledger.records[0]!.hash = effectiveAutomation(oldJob, context).hash;
    ledger.records[0]!.nativeHash = nativeAutomationHash(native[0]!);
    await store.write(ledger);
    calls = [];
    await service.reconcile(manifest, root);
    assert.equal(native[0]!.id, identity);
    assert.equal(native[0]!.name, 'AGENT SYSTEM: github-issue-assignment');
    assert.equal(native[0]!.displayName, '📥 ISSUE ASSIGNMENTS');
    assert.equal(native[0]!.sessionTarget, coordinator);
    assert.equal(sessions.size, 1);
    assert.match(
      String(native[0]!.payload.message),
      /Run scheduled automation:.*ISSUE ASSIGNMENTS/,
    );
    assert.doesNotMatch(
      String(native[0]!.payload.message),
      /Fill initially available intake slots/,
    );
    assert.equal(native[0]!.payload.kind, 'agentTurn');
    assert.equal(native[0]!.payload.outputMaxBytes, undefined);
    assert.equal(calls.filter((call) => call.method === 'cron.update').length, 1);
    calls = [];
    await service.reconcile(manifest, root);
    assert.equal(
      calls.some((c) =>
        ['cron.add', 'cron.update', 'sessions.create', 'sessions.patch'].includes(c.method),
      ),
      false,
    );
    policy.intervalMinutes = 10;
    const findings = await service.inspect(manifest, root);
    assert.ok(findings.some((f) => f.status === 'drift'));
    assert.equal(
      calls.some((c) =>
        ['cron.add', 'cron.update', 'sessions.create', 'sessions.patch'].includes(c.method),
      ),
      false,
    );
    await service.reconcile(manifest, root);
    assert.equal(native[0]!.schedule.everyMs, 600000);
    assert.ok(native[0]!.trigger);
    policy.issueAssignment!.schedule = normalizeSchedule({
      cron: '*/15 9-10 * * 1-5',
      timezone: 'America/New_York',
    });
    await service.reconcile(manifest, root);
    assert.equal(native[0]!.schedule.kind, 'cron');
    assert.equal(native[0]!.schedule.tz, 'America/New_York');
    assert.equal(
      native[0]!.schedule.expr,
      '0,15,30,45 9,10 * 1,2,3,4,5,6,7,8,9,10,11,12 1,2,3,4,5',
    );
    assert.ok(native[0]!.trigger);
    assert.equal(native[0]!.id, identity);
    assert.ok(!(await service.inspect(manifest, root)).some((f) => f.status === 'drift'));
    policy.issueAssignment!.paused = true;
    await service.reconcile(manifest, root);
    assert.equal(native[0]!.enabled, false);
    policy.issueAssignment!.paused = false;
    await service.reconcile(manifest, root);
    assert.equal(native.length, 1);
    assert.equal(native[0]!.id, identity);
    assert.equal(native[0]!.enabled, true);
    assert.equal(sessions.size, 1);
    policy.issueAssignment!.mode = 'work';
    await service.reconcile(manifest, root);
    assert.equal(native[0]!.enabled, true);
    assert.equal(native[0]!.id, identity);
    policy.issueAssignment!.mode = 'plan';
    await service.reconcile(manifest, root);
    assert.equal(native[0]!.enabled, true);
    assert.equal(native.length, 1);
    assert.equal(sessions.size, 1);
    const oldKey = String(native[0]!.sessionTarget).slice(8);
    sessions.get(oldKey)!.archived = true;
    const beforeRepair = calls.length;
    const broken = await service.inspect(manifest, root);
    assert.ok(broken.some((finding) => finding.code === 'automation-thread-replacement-required'));
    assert.ok(
      !calls
        .slice(beforeRepair)
        .some(({ method }) => ['sessions.create', 'cron.update'].includes(method)),
    );
    await service.reconcile(manifest, root);
    const installedKey = String(native[0]!.sessionTarget).slice(8);
    assert.notEqual(installedKey, oldKey);
    assert.equal(sessions.get(oldKey)!.archived, true);
    assert.equal(sessions.size, 2);
    const expected = await service.notificationResetSnapshot(
      manifest,
      root,
      'github-issue-assignment',
    );
    // An unrelated registration holds the scope lease: toggling this exact
    // schedule revision must still finish without selecting another binding.
    const { store: registration } = await service.scope(manifest, root);
    await registration.withLock(['unrelated'], () =>
      service.notificationResetToggle(manifest, root, expected, false),
    );
    sessions.get(installedKey)!.archived = true;
    let attempted = false;
    saveCategory = false;
    await assert.rejects(
      service.notificationResetReplace(manifest, root, expected, attempted, async () => {
        assert.fail('do not retarget the schedule before group readback');
      }),
      /automation-thread-readback-diverged/u,
    );
    assert.equal(native[0]!.enabled, false);
    assert.equal(native[0]!.sessionTarget, `session:${installedKey}`);
    assert.equal(sessions.size, 3);
    saveCategory = true;
    afterWriteFailure = true;
    await assert.rejects(
      service.notificationResetReplace(manifest, root, expected, attempted, async () => {
        attempted = true;
      }),
    );
    assert.equal(native[0]!.enabled, false);
    const replacement = await service.notificationResetReplace(
      manifest,
      root,
      expected,
      attempted,
      async () => {
        assert.fail('do not repeat uncertain update');
      },
    );
    assert.notEqual(replacement.sessionKey, installedKey);
    assert.equal(sessions.size, 3);
    assert.equal(sessions.get(replacement.sessionKey)!.category, 'AGENT SYSTEM');
    assert.equal(sessions.get(replacement.sessionKey)!.workspaceDir, root);
    assert.equal(
      await notificationAutomationReadiness(
        service,
        manifest,
        root,
        undefined,
        service.dependencies.request,
      ),
      'intake-automation-paused',
    );
    await service.notificationResetToggle(manifest, root, replacement, true);
    assert.equal(native[0]!.enabled, true);
    assert.equal(
      await notificationAutomationReadiness(
        service,
        manifest,
        root,
        undefined,
        service.dependencies.request,
      ),
      undefined,
    );
    assert.equal(
      (await service.inspect(manifest, root)).every((finding) => finding.status === 'healthy'),
      true,
    );

    const fixture = selectionFixture('openclaw');
    fixture.milestone.state = 'closed';
    fixture.client.discoverProject = async () => {
      throw Error('install and inspection must not scan');
    };
    await bindSqliteInstallation(sqliteInstallation).install();
    const enrollments = await bindPickupStore(sqliteInstallation, manifest.agent.id);
    await enrollments.instance.identity();
    policy.issuePickup = {
      ...fixture.policy.issuePickup!,
      model: 'high',
      effort: 'minimal',
    };
    service.dependencies.pickup = {
      prepare: async () =>
        enrollments.prepare({
          policy,
          runtime: 'openclaw',
          scope: 'pickup-scope',
          workspaceDir: root,
          agentId: manifest.agent.id,
          client: fixture.client,
          timezone: 'UTC',
          now,
        }),
      activate: async (selected, id, nativeId, previous) => {
        const store = await bindPickupStore(sqliteInstallation, selected.agent.id);
        await store.activate(id, nativeId, previous);
      },
    };
    // seed the previous declaration through the existing installation owner.
    const pickupPolicy = policy.issuePickup;
    const legacyJob = {
      ...issuePickupJobs(manifest, 'openclaw')[0]!,
      id: 'github-project-pickup',
      displayName: '📥 PROJECT PICKUP',
      thread: { name: 'PROJECT PICKUP' },
    };
    delete policy.issuePickup;
    manifest.automations = [legacyJob];
    await service.reconcile(manifest, root);
    const legacyPickup = native.find((job) => job.displayName === '📥 PROJECT PICKUP')!;
    const legacyChat = String(legacyPickup.sessionTarget).slice(8);
    const legacyHistory = structuredClone(sessions.get(legacyChat));
    policy.issuePickup = pickupPolicy;
    const priorEnrollment = await service.dependencies.pickup.prepare(manifest, root);
    await enrollments.activate(priorEnrollment.enrollment.id, legacyPickup.id);
    manifest.automations = [];
    await service.reconcile(manifest, root);
    const pickup = native.find((job) => job.displayName === '📥 ISSUE PICKUP')!;
    assert.notEqual(pickup.id, legacyPickup.id);
    assert.equal(pickup.name, 'AGENT SYSTEM: github-issue-pickup');
    assert.equal(pickup.declarationKey, store.marker('github-issue-pickup'));
    assert.notEqual(pickup.sessionTarget, legacyPickup.sessionTarget);
    assert.equal(sessions.get(String(pickup.sessionTarget).slice(8))!.displayName, 'ISSUE PICKUP');
    assert.deepEqual(sessions.get(legacyChat), legacyHistory);
    assert.equal(legacyPickup.enabled, false);
    assert.deepEqual(pickup.schedule, legacyPickup.schedule);
    assert.ok(pickup.enabled);
    assert.equal(pickup.payload.model, 'openai/gpt-6-luna');
    assert.equal(pickup.payload.thinking, 'minimal');
    const enrollment = (await enrollments.read()).records[0]!;
    assert.equal(enrollment.nativeId, pickup.id);
    assert.deepEqual(enrollment.enrollment, priorEnrollment.enrollment);
    const beforePickup = mutations().length;
    now += 60000;
    await service.reconcile(manifest, root);
    assert.equal(mutations().length, beforePickup);
    assert.deepEqual((await enrollments.read()).records, [enrollment]);
    assert.equal(native.length, 3);
    assert.equal(
      await notificationAutomationReadiness(
        service,
        manifest,
        root,
        undefined,
        service.dependencies.request,
        'github-issue-pickup',
      ),
      undefined,
    );
    assert.equal(
      await notificationAutomationReadiness(
        service,
        manifest,
        root,
        undefined,
        service.dependencies.request,
        'github-issue-pickup',
        'stale-job',
      ),
      'issue-pickup-enrollment-changed',
    );
    policy.issuePickup.paused = true;
    await service.reconcile(manifest, root);
    assert.equal(native.find((job) => job.id === pickup.id)!.enabled, false);
    assert.equal(
      await notificationAutomationReadiness(
        service,
        manifest,
        root,
        undefined,
        service.dependencies.request,
        'github-issue-pickup',
      ),
      'intake-automation-paused',
    );
    const pickupBefore = await service.notificationResetPickupSnapshot(manifest, root);
    assert.ok(pickupBefore?.sessionKey);
    sessions.get(pickupBefore.sessionKey)!.archived = true;
    const pickupAfter = await service.notificationResetReplace(
      manifest,
      root,
      pickupBefore,
      false,
      async () => {},
    );
    assert.notEqual(pickupAfter.sessionKey, pickupBefore.sessionKey);
    await service.notificationResetToggle(manifest, root, pickupAfter, true);
    assert.equal(native.find((job) => job.id === pickup.id)!.enabled, false);
    assert.deepEqual((await enrollments.read()).records, [enrollment]);
    policy.issuePickup.paused = false;
    await service.reconcile(manifest, root);
    assert.equal(native.find((job) => job.id === pickup.id)!.enabled, true);
    assert.deepEqual((await enrollments.read()).records, [enrollment]);

    const pickupSchedule = structuredClone(pickup.schedule);
    delete policy.issueAssignment!.schedule;
    policy.issueAssignment!.intervalMinutes = 5;
    policy.reviewRequest = { allowed: [], intervalMinutes: 60 };
    await service.reconcile(manifest, root);
    assert.equal(native.find((job) => job.id === identity)?.schedule.everyMs, 300_000);
    assert.equal(
      native.find((job) => job.displayName === '🔎 REVIEW REQUESTS')?.schedule.everyMs,
      3_600_000,
    );
    assert.deepEqual(native.find((job) => job.id === pickup.id)?.schedule, pickupSchedule);
    assert.deepEqual((await enrollments.read()).records, [enrollment]);
  });

  it('should reconcile shared chat settings after registration and retain enrolled report selection', async () => {
    const sessions = new Map<string, Record<string, unknown>>();
    const original = service.dependencies.request!;
    let disconnected = false;
    service.dependencies.request = createAutomationGateway(async (method, _options, input) => {
      const params = input as Record<string, unknown>;
      if (method === 'sessions.resolve' && !disconnected) {
        disconnected = true;
        throw Object.assign(new Error('socket closed during cold reload'), {
          name: 'GatewayTransportError',
          kind: 'closed',
          connectionDetails: {},
        });
      }
      if (!method.startsWith('sessions.'))
        return original(method as Parameters<AutomationGateway>[0], params);
      calls.push({ method, params: structuredClone(params) });
      const key = String(params.key ?? params.sessionId);
      if (method === 'sessions.resolve')
        return sessions.has(key) ? { ok: true, key, agentId: 'tanaabot' } : { ok: false };
      if (method === 'sessions.list') return { sessions: [...sessions.values()] };
      if (method === 'sessions.create') {
        sessions.set(key, {
          key,
          sessionId: 'same-chat',
          lifecycleRevision: 'revision-1',
          workspaceDir: root,
          model: params.model,
          thinkingLevel: params.thinkingLevel,
        });
        return { ok: true };
      }
      if (method === 'sessions.patch') {
        assert.equal(params.expectedSessionId, 'same-chat');
        if (params.model || params.thinkingLevel) {
          assert.deepEqual(
            { ...params },
            {
              key,
              expectedSessionId: 'same-chat',
              expectedLifecycleRevision: 'revision-1',
              model: 'openai/gpt-6-luna',
              thinkingLevel: manifest.models!.default!.effort,
            },
          );
        }
        Object.assign(sessions.get(key)!, {
          ...(params.autoLabel ? { displayName: params.autoLabel } : {}),
          ...(params.category ? { category: params.category } : {}),
          ...(params.model ? { model: params.model } : {}),
          ...(params.thinkingLevel ? { thinkingLevel: params.thinkingLevel } : {}),
        });
        return { ok: true };
      }
      throw new Error('unexpected session call');
    });
    manifest.models = { default: { model: 'openai/gpt-6-luna', effort: 'medium' } };
    manifest.automations = jobs([
      {
        id: 'prompt',
        schedule: 'every 1 hour',
        prompt: 'Check.',
        thread: { id: 'activity', name: 'Activity' },
      },
      {
        id: 'report',
        schedule: 'every 1 hour',
        run: { command: 'true' },
        thread: { id: 'activity', name: 'Activity' },
      },
    ]);
    const installed = await service.reconcile(manifest, root);
    assert.equal(disconnected, true);
    assert.equal(calls.filter(({ method }) => method === 'sessions.create').length, 1);
    const [chat] = [...sessions.values()];
    assert.equal(chat?.model, 'openai/gpt-6-luna');
    assert.equal(chat?.thinkingLevel, 'medium');
    assert.ok(
      calls
        .filter(({ method }) => method === 'sessions.create')
        .every(({ params }) => !('model' in params) && !('thinkingLevel' in params)),
    );
    chat!.model = 'openai/other';
    chat!.thinkingLevel = 'low';
    calls = [];
    const healthy = await service.inspect(manifest, root);
    assert.ok(
      healthy.every(
        ({ status, code }) => status === 'drift' && code === 'automation-thread-model-drift',
      ),
    );
    assert.ok(healthy.every(({ settings }) => settings?.observed.model === 'openai/other'));
    assert.deepEqual(
      healthy.map(({ stepId, automationName }) => ({ stepId, automationName })),
      [
        { stepId: 'prompt', automationName: 'TANAABOT: PROMPT' },
        { stepId: 'report', automationName: 'TANAABOT: REPORT' },
      ],
    );
    assert.ok(
      !calls.some(({ method }) =>
        ['sessions.patch', 'sessions.create', 'cron.update'].includes(method),
      ),
    );
    for (const finding of healthy) {
      const outcome = installed.outcomes.find(({ stepId }) => stepId === finding.stepId)!;
      assert.equal(outcome.automationName, finding.automationName);
      assert.equal(outcome.automationRouting?.mode, 'persistent');
      assert.equal(finding.automationRouting?.mode, 'persistent');
      for (const item of [outcome, finding]) {
        const row = lifecycleDetails(item);
        assert.ok(row.message.startsWith(`name: TANAABOT: ${item.stepId!.toUpperCase()}`));
        assert.equal(row.message.includes('Activity'), false);
        assert.ok(row.message.includes('thread: ***'));
      }
    }
    const identities = native.map(({ id }) => id);
    manifest.models.default.effort = 'high';
    await service.reconcile(manifest, root);
    assert.deepEqual(
      native.map(({ id }) => id),
      identities,
    );
    assert.equal(chat?.model, 'openai/gpt-6-luna');
    assert.equal(chat?.thinkingLevel, 'high');
    assert.equal(
      calls.filter(({ method, params }) => method === 'sessions.patch' && params.model).length,
      1,
    );
    assert.ok((await service.inspect(manifest, root)).every(({ status }) => status === 'healthy'));
    assert.equal(
      native.find(({ payload }) => payload.kind === 'agentTurn')!.payload.thinking,
      'high',
    );
    const job = openclawIntakeJobs(manifest).find(({ id }) => id === 'report')!;
    const { context } = await service.scope(manifest, root);
    const admitted = await service.admit(
      manifest,
      root,
      'report',
      effectiveAutomation(job, context).hash,
    );
    assert.equal(admitted.reportTarget?.sessionKey, chat?.key);
    assert.equal(admitted.configurationDrift, false);
    const executionId = randomUUID();
    const report = {
      version: 1 as const,
      executionId,
      hash: effectiveAutomation(job, context).hash,
      manifestDigest: 'fixture',
      target: { ...admitted.reportTarget!, sessionId: 'same-chat' },
      input: prepareAutomationReport({
        id: 'report',
        executionId,
        startedAt: '2026-10-30T00:00:00Z',
        cancelled: false,
        result: { exitCode: 0, timedOut: false, truncated: false },
      }),
      state: 'pending' as const,
    };
    const changed = manifest.automations!.find(({ id }) => id === 'report')!;
    assert.equal(
      (await service.startupFailureTarget(manifest, root, 'report', report.hash))?.sessionKey,
      report.target.sessionKey,
    );
    assert.equal(
      await service.startupFailureTarget(manifest, root, 'report', '0'.repeat(64)),
      undefined,
    );
    const startup = prepareAutomationReport({
      id: 'report',
      executionId,
      startedAt: '2026-10-30T00:00:00Z',
      cancelled: false,
      startupFailure: 'automation-execution-drift',
      result: { exitCode: null, timedOut: false, truncated: false },
    });
    assert.equal(startup.presentation?.kind, 'diagnostic');
    assert.match(startup.presentation.body, /AUTOMATION DID NOT START/u);
    const installedPayload = changed.payload;
    changed.payload = { kind: 'prompt', prompt: 'unapplied replacement' };
    const driftFinding = (await service.inspect(manifest, root)).find(
      ({ stepId, code }) => stepId === 'report' && code === 'automation-drift',
    );
    assert.equal(driftFinding?.status, 'drift');
    assert.match(driftFinding.message, /still uses its installed command.*Run Install/u);
    const drifted = await service.admit(manifest, root, 'report', report.hash);
    assert.deepEqual(drifted.command, admitted.command);
    assert.equal(drifted.configurationDrift, true);
    const driftReport = prepareAutomationReport({
      id: 'report',
      executionId,
      startedAt: '2026-10-30T00:00:00Z',
      cancelled: false,
      configurationDrift: drifted.configurationDrift,
      result: { exitCode: 0, timedOut: false, truncated: false },
    });
    assert.equal(driftReport.outcome, 'success');
    assert.equal(driftReport.presentation?.kind, 'fallback');
    assert.match(driftReport.presentation.footer, /^> ## ✨ UPDATE AVAILABLE$/mu);
    assert.ok(driftReport.presentation.footer.includes('automation `report`'));
    assert.match(
      driftReport.presentation.footer,
      /^> - Run Agent System Install to apply pending changes\.$/mu,
    );
    assert.equal(drifted.reportTarget?.sessionKey, report.target.sessionKey);
    await service.assertReportCurrent(report);
    await assert.rejects(
      service.assertReportCurrent({ ...report, target: { ...report.target, sessionKey: 'other' } }),
      /automation-report-declaration-changed/u,
    );
    changed.payload = installedPayload;
    chat!.model = 'openai/other';
    const enrolled = service.dependencies.request!;
    service.dependencies.request = async () => {
      throw new Error('operator transport must not be used');
    };
    await service.selectReportSettings(report, (method, params) =>
      enrolled(method as Parameters<AutomationGateway>[0], params as Record<string, unknown>),
    );
    assert.equal(chat?.model, 'openai/gpt-6-luna');
    assert.equal(chat?.thinkingLevel, 'high');
    assert.equal(sessions.size, 1);
    const before = calls.filter(
      ({ method, params }) => method === 'sessions.patch' && params.model,
    ).length;
    await service.selectReportSettings(report, (method, params) =>
      enrolled(method as Parameters<AutomationGateway>[0], params as Record<string, unknown>),
    );
    assert.equal(
      calls.filter(({ method, params }) => method === 'sessions.patch' && params.model).length,
      before,
    );
    chat!.sessionId = 'replacement';
    chat!.model = 'openai/other';
    await assert.rejects(
      service.selectReportSettings(report, (method, params) =>
        enrolled(method as Parameters<AutomationGateway>[0], params as Record<string, unknown>),
      ),
      (error: unknown) =>
        error instanceof AutomationError && error.code === 'automation-report-target-unavailable',
    );
    assert.equal(
      calls.filter(({ method, params }) => method === 'sessions.patch' && params.model).length,
      before,
    );
    service.dependencies.request = enrolled;
  });

  it('should preserve unowned chat settings and schedule when only workspace defaults change', async () => {
    const original = service.dependencies.request!;
    const key = 'agent:tanaabot:existing';
    service.dependencies.request = async (method, params) => {
      if (!method.startsWith('sessions.')) return original(method, params);
      calls.push({ method, params });
      if (method === 'sessions.resolve') return { ok: true, key, agentId: 'tanaabot' };
      if (method === 'sessions.list')
        return {
          sessions: [
            {
              key,
              sessionId: 'existing',
              workspaceDir: root,
              category: 'AGENT SYSTEM',
              model: 'openai/native',
              thinkingLevel: 'low',
            },
          ],
        };
      assert.fail('unowned chat must not receive a session mutation');
    };
    manifest.models = { default: { model: 'openai/default', effort: 'medium' } };
    manifest.automations = jobs([
      {
        id: 'prompt',
        schedule: 'every 1 hour',
        prompt: 'Check.',
        overrides: { openclaw: { target: { thread: key } } },
      },
    ]);
    await service.reconcile(manifest, root);
    assert.equal(native[0]!.payload.model, undefined);
    assert.equal(native[0]!.payload.thinking, undefined);
    const before = structuredClone(native);
    manifest.models.default = { model: 'openai/changed', effort: 'high' };
    calls = [];
    await service.reconcile(manifest, root);
    assert.deepEqual(native, before);
    assert.ok(
      !calls.some(({ method }) =>
        ['sessions.create', 'sessions.patch', 'cron.update'].includes(method),
      ),
    );
  });

  it('should share a native session, preserve history across routing changes, and recover a lost create response', async () => {
    const { agent, sqliteInstallation } = await sqliteAgentFixture(root, manifest.agent.id);
    service = new AutomationService({
      ...service.dependencies,
      sqliteInstallation,
    });
    const sessions = new Map<string, Record<string, unknown>>();
    const original = service.dependencies.request!;
    let loseResponse = true;
    service.dependencies.request = async (method, params) => {
      if (!method.startsWith('sessions.')) return original(method, params);
      calls.push({ method, params: structuredClone(params) });
      const key = String(params.key ?? params.sessionId);
      if (method === 'sessions.resolve')
        return sessions.has(key) ? { ok: true, key, agentId: 'tanaabot' } : { ok: false };
      if (method === 'sessions.list') return { sessions: [...sessions.values()] };
      if (method === 'sessions.create') {
        assert.equal(Object.hasOwn(params, 'idempotencyKey'), false);
        assert.equal(params.agentId, 'tanaabot');
        assert.equal(params.cwd, root);
        assert.match(key, /^agent:tanaabot:automation:/u);
        sessions.set(key, { key, sessionId: 'durable-id', workspaceDir: root });
        if (loseResponse) {
          loseResponse = false;
          throw new Error('lost create response');
        }
        return { ok: true };
      }
      if (method === 'sessions.patch') {
        assert.equal(params.expectedSessionId, 'durable-id');
        Object.assign(sessions.get(key)!, {
          ...(params.autoLabel !== undefined
            ? { autoLabel: params.autoLabel, displayName: params.autoLabel }
            : {}),
          ...(params.category !== undefined ? { category: params.category } : {}),
        });
        return { ok: true };
      }
      throw new Error('unexpected session call');
    };
    manifest.automations = jobs(
      ['builds', 'reviews'].map((id) => ({
        id,
        prompt: 'Check.',
        schedule: 'every 1 hour',
        thread: { id: 'activity', name: 'Activity' },
      })),
    );
    await assert.rejects(service.reconcile(manifest, root));
    assert.equal(native.length, 0);
    const { store } = await service.scope(manifest, root);
    const readThreads = async () =>
      (await agent.read({ automationThreads: { scope: store.scope } })).automationThreads;
    const [pending] = await readThreads();
    assert.equal(pending?.phase, 'materializing');
    assert.ok(sessions.has(pending.nativeId!));
    service = new AutomationService(service.dependencies);
    await service.reconcile(manifest, root);
    const [ready] = await readThreads();
    assert.equal(ready?.nativeId, pending.nativeId);
    assert.equal(ready?.phase, 'ready');
    assert.equal(sessions.size, 1);
    assert.equal(calls.filter((call) => call.method === 'sessions.create').length, 1);
    assert.equal(native.length, 2);
    assert.equal(native[0]?.sessionTarget, native[1]?.sessionTarget);
    assert.match(String(native[0]?.sessionTarget), /^session:agent:tanaabot:/);
    const nativeIds = native.map((job) => job.id);
    const originalJob = structuredClone(native[0]!);
    const originalSessions = structuredClone(sessions);
    for (const label of ['🔄 NIGHTLY REFRESH', '🔄 RENAMED', undefined]) {
      manifest.automations[0]!.displayName = label;
      calls = [];
      await service.reconcile(manifest, root);
      assert.deepEqual(
        mutations().map(({ params }) => params.patch),
        [
          {
            displayName: label ?? null,
            payload: {
              ...originalJob.payload,
              message: automationPromptRequest(manifest.automations[0]!),
              model: null,
              thinking: null,
              fallbacks: null,
            },
          },
        ],
      );
      assert.deepEqual(native[0], {
        ...originalJob,
        payload: {
          ...originalJob.payload,
          message: automationPromptRequest(manifest.automations[0]!),
        },
        configRevision: native[0]!.configRevision,
        ...(label ? { displayName: label } : {}),
      });
      assert.deepEqual(sessions, originalSessions);
      assert.equal(native.length, 2);
    }
    const before = calls.length;
    await service.reconcile(manifest, root);
    assert.equal(
      calls
        .slice(before)
        .filter((call) =>
          ['sessions.create', 'sessions.patch', 'cron.add', 'cron.update'].includes(call.method),
        ).length,
      0,
    );
    manifest.automations[0]!.overrides.openclaw = { target: 'independent' };
    await service.reconcile(manifest, root);
    assert.equal(native[0]?.sessionTarget, 'isolated');
    assert.deepEqual(
      native.map((job) => job.id),
      nativeIds,
    );
    assert.equal(sessions.size, 1);
    delete manifest.automations[0]!.overrides.openclaw;
    await service.reconcile(manifest, root);
    assert.equal(native[0]?.sessionTarget, native[1]?.sessionTarget);
  });

  it('should preserve safe gateway evidence through reconciliation failure wrapping', async () => {
    service.dependencies.request = createAutomationGateway(async () => {
      throw Object.assign(new Error('secret payload'), {
        name: 'GatewayClientRequestError',
        gatewayCode: 'FORBIDDEN',
        retryable: false,
        details: 'secret',
      });
    });
    await assert.rejects(service.reconcile(manifest, root), (error: unknown) => {
      assert.ok(error instanceof AgentSystemLifecycleError);
      assert.ok(error.cause instanceof AutomationError);
      assert.equal(error.cause.diagnostic?.category, 'rejected');
      assert.equal(error.cause.diagnostic.gatewayCode, 'FORBIDDEN');
      assert.deepEqual(error.progress?.unattempted, [{ component: 'automations' }]);
      assert.ok(!JSON.stringify(error).includes('secret'));
      return true;
    });
  });

  it('should keep inventory rows and findings on the same ownership snapshot during concurrent sync', async () => {
    await service.reconcile(manifest, root);
    const { store } = await service.scope(manifest, root);
    const ledger = await store.read();
    const request = service.dependencies.request!;
    service.dependencies.request = async (method, params) => {
      const result = await request(method, params);
      if (method === 'cron.list') {
        ledger.records[0]!.pending = { kind: 'update', nativeHash: ledger.records[0]!.nativeHash! };
        await store.write(ledger);
      }
      return result;
    };
    const result = await service.list(manifest, root);
    assert.equal(result.status, 'aligned');
    assert.equal(result.jobs[0]!.nativeId, native[0]!.id);
    assert.equal(result.jobs[0]!.findings[0]!.code, 'automation-healthy');
    assert.equal((await store.read()).records[0]!.pending!.kind, 'update');
  });

  it('should list declared and native state and queue an exact owned job with separate history', async () => {
    await service.reconcile(manifest, root);
    calls = [];
    const listed = await service.list(manifest, root);
    assert.equal(listed.jobs[0]!.nativeId, native[0]!.id);
    assert.equal(listed.jobs[0]!.nativeEnabled, true);
    assert.equal(calls.filter(({ method }) => method === 'cron.list').length, 1);
    assert.equal(mutations().length, 0);
    const run = await service.run(manifest, root, 'check');
    assert.equal(run.status, 'queued');
    assert.equal(run.runId, 'run-1');
    assert.equal(run.execution, 'unavailable');
    assert.deepEqual(calls.find(({ method }) => method === 'cron.run')!.params, {
      id: native[0]!.id,
      mode: 'if-enabled',
    });
    const history = await service.runs(manifest, root, 'check', {
      limit: 10,
      offset: 0,
      runId: 'run-1',
    });
    assert.equal(history.entries[0]!.execution, 'ok');
    assert.equal(history.entries[0]!.delivery, 'not-delivered');
    assert.ok(!JSON.stringify(history).includes('secret'));
    assert.deepEqual(calls.find(({ method }) => method === 'cron.runs')!.params, {
      id: native[0]!.id,
      limit: 10,
      offset: 0,
      runId: 'run-1',
    });
    manifest.automations = [];
    await service.reconcile(manifest, root);
    assert.equal((await service.list(manifest, root)).jobs[0]!.removed, true);
    assert.equal(
      (await service.runs(manifest, root, 'check', { limit: 10, offset: 0 })).entries.length,
      1,
    );
  });
  it('should reject missing disabled drifted consumed and cross-owner runs before admission', async () => {
    await service.reconcile(manifest, root);
    await assert.rejects(service.run(manifest, root, 'missing'), /id-missing/u);
    const original = structuredClone(manifest);
    manifest.automations![0]!.enabled = false;
    assert.equal((await service.run(manifest, root, 'check')).status, 'queued');
    manifest = structuredClone(original);
    manifest.automations![0]!.payload = { kind: 'prompt', prompt: 'changed' };
    assert.equal((await service.run(manifest, root, 'check')).status, 'queued');
    manifest = structuredClone(original);
    native[0]!.state = { lastRunAtMs: now, lastRunStatus: 'ok' };
    await assert.rejects(service.run(manifest, root, 'check'), /run-disabled/u);
    native[0]!.state = {};
    native[0]!.agentId = 'another-agent';
    await assert.rejects(service.run(manifest, root, 'check'), /execution-drift/u);
    assert.equal(calls.filter(({ method }) => method === 'cron.run').length, 2);
  });
  it('should keep job-wide report state separate from native history without exposing captured output', async () => {
    const { sqliteInstallation } = await sqliteAgentFixture(root, manifest.agent.id);
    service = new AutomationService({
      ...service.dependencies,
      sqliteInstallation,
    });
    await service.reconcile(manifest, root);
    const { store } = await service.scope(manifest, root);
    const ledger = await store.read();
    const executionId = randomUUID();
    const report = {
      version: 1 as const,
      executionId,
      hash: ledger.records[0]!.hash,
      manifestDigest: 'fixture',
      target: {
        scope: store.scope,
        agentId: 'tanaabot',
        workspaceDir: root,
        sessionKey: 'agent:tanaabot:reports',
      },
      input: prepareAutomationReport({
        id: 'check',
        executionId,
        startedAt: '2026-10-30T00:00:00Z',
        cancelled: false,
        result: {
          exitCode: 17,
          timedOut: false,
          truncated: false,
          output: { stdout: 'private output', stderr: '' },
        },
      }),
      state: 'pending' as const,
    };
    const reports = await service.reportStore(manifest.agent.id);
    await reports.retain(executionId, () => report);
    await service.assertReportCurrent(report);
    manifestDigest = 'unrelated-edit';
    await service.assertReportCurrent(report);
    const original = structuredClone(manifest);
    for (const change of [
      'removed',
      'disabled',
      'command',
      'runtime',
      'schedule',
      'report-target',
    ] as const) {
      manifest = structuredClone(original);
      if (change === 'removed') manifest.automations = [];
      if (change === 'disabled') manifest.automations![0]!.enabled = false;
      if (change === 'command')
        manifest.automations![0]!.payload = { kind: 'prompt', prompt: 'changed' };
      if (change === 'runtime') manifest.automations![0]!.runtimes = ['codex'];
      if (change === 'schedule')
        manifest.automations![0]!.schedule = jobs([
          { id: 'check', schedule: 'every 2 hours', run: ['gh', 'api', 'user'] },
        ])[0]!.schedule;
      if (change === 'report-target')
        manifest.automations = jobs([
          {
            id: 'check',
            schedule: 'in 1 hour',
            run: ['gh', 'api', 'user'],
            thread: { name: 'another destination' },
          },
        ]);
      await assert.rejects(service.assertReportCurrent(report), /declaration-changed/u);
    }
    manifest = original;
    const history = await service.runs(manifest, root, 'check', {
      limit: 10,
      offset: 0,
      runId: 'run-1',
    });
    assert.equal(history.reportsTotal, 1);
    assert.equal(history.reports[0]!.executionId, executionId);
    assert.equal(history.reports[0]!.execution, 'error');
    assert.equal(history.reports[0]!.status, 'pending');
    assert.equal(history.entries[0]!.execution, 'ok');
    assert.ok(!JSON.stringify(history).includes('private output'));
    loaded = false;
    await assert.rejects(service.assertReportCurrent(report), /declaration-changed/);
  });

  it('should reject invalid history options and report transport failure without replay', async () => {
    await service.reconcile(manifest, root);
    for (const options of [
      { limit: 201, offset: 0 },
      { limit: 1, offset: -1 },
      { limit: 1, offset: 0, runId: '' },
    ])
      await assert.rejects(
        service.runs(manifest, root, 'check', options),
        /history-options-invalid/u,
      );
    fail = 'cron.run';
    await assert.rejects(service.run(manifest, root, 'check'));
    assert.equal(calls.filter(({ method }) => method === 'cron.run').length, 1);
  });
  it('should create disabled, acknowledge ownership, activate and leave unchanged sync write-free', async () => {
    await service.reconcile(manifest, root);
    assert.equal(native.length, 1);
    assert.equal(mutations()[0]!.params.enabled, false);
    assert.deepEqual(mutations()[1]!.params.patch, { enabled: true });
    using observer = new DatabaseSync(
      join(service.dependencies.sqliteInstallation!.agentRoot, manifest.agent.id + '.sqlite'),
      { readOnly: true },
    );
    const version = observer.prepare('PRAGMA data_version');
    const before = version.get();
    calls = [];
    now += 99_000;
    await service.reconcile(manifest, root);
    assert.equal(mutations().length, 0);
    assert.deepEqual(version.get(), before);
    assert.equal((await service.inspect(manifest, root))[0]!.code, 'automation-healthy');
    assert.equal(native[0]!.payload.kind, 'command');
    assert.equal(native[0]!.payload.cwd, root);
    assert.equal(native[0]!.deleteAfterRun, false);
    assert.ok((native[0]!.payload.argv as string[]).includes('automation-execute'));
  });
  it('should retain one-shot anchors across payload edits removal reintroduction and completion', async () => {
    await service.reconcile(manifest, root);
    const at = native[0]!.schedule.at;
    manifest.automations![0]!.payload = {
      kind: 'command',
      run: { kind: 'exec', executable: 'git', args: ['status'] },
    };
    now += 600_000;
    calls = [];
    await service.reconcile(manifest, root);
    assert.ok(mutations().every(({ params }) => !('schedule' in (params.patch as object))));
    const declarations = manifest.automations;
    delete manifest.automations;
    await service.reconcile(manifest, root);
    assert.equal(native[0]!.enabled, false);
    manifest.automations = declarations;
    await service.reconcile(manifest, root);
    assert.equal(native.length, 1);
    assert.equal(native[0]!.schedule.at, at);
    native[0]!.enabled = false;
    native[0]!.state = { lastRunStatus: 'ok', lastRunAtMs: now };
    calls = [];
    await service.reconcile(manifest, root);
    assert.equal(mutations().length, 0);
    assert.equal((await service.inspect(manifest, root))[0]!.code, 'automation-completed');
    manifest.automations![0]!.schedule = { kind: 'in', seconds: 7200, missedRun: 'native' };
    await service.reconcile(manifest, root);
    assert.notEqual(native[0]!.schedule.at, at);
    assert.equal(native[0]!.enabled, true);
  });
  it('should retain history when a consumed one-shot becomes recurring and then one-shot again', async () => {
    await service.reconcile(manifest, root);
    const id = native[0]!.id;
    native[0]!.state = { lastRunAtMs: now, lastRunStatus: 'ok' };
    native[0]!.enabled = false;
    manifest.automations![0]!.schedule = { kind: 'every', seconds: 3600, missedRun: 'native' };
    await service.reconcile(manifest, root);
    assert.equal(native[0]!.id, id);
    assert.equal(native[0]!.enabled, true);
    assert.equal(native[0]!.deleteAfterRun, false);
    assert.equal(native[0]!.state.lastRunStatus, 'ok');
    manifest.automations![0]!.schedule = { kind: 'in', seconds: 7200, missedRun: 'native' };
    await service.reconcile(manifest, root);
    assert.equal(native[0]!.id, id);
    assert.equal(native[0]!.deleteAfterRun, false);
  });

  it('should retry a sqlite registration after a confirmed unsent create', async () => {
    const { sqliteInstallation } = await sqliteAgentFixture(root, manifest.agent.id);
    const deps = { ...service.dependencies, sqliteInstallation };
    const offline = new AutomationService({
      ...deps,
      request: async (method, params) => {
        if (method === 'cron.add')
          throw new AutomationError('automation-gateway-unavailable', {
            method,
            category: 'closed',
            requestDispatched: false,
            closeCode: 1006,
            gatewayCode: null,
          });
        return deps.request!(method, params);
      },
    });
    await assert.rejects(offline.reconcile(manifest, root), /automation-gateway-unavailable/);
    const reopened = new AutomationService(deps);
    await reopened.reconcile(manifest, root);
    assert.equal(native.length, 1);
    assert.equal(calls.filter((c) => c.method === 'cron.add').length, 1);
  });

  it('checks only the selected declaration before a legacy run', async () => {
    await service.reconcile(manifest, root);
    const { store } = await service.scope(manifest, root);
    const ledger = await store.read();
    delete ledger.records[0]!.installedCommand;
    await store.write(ledger);
    const original = structuredClone(manifest);
    manifest.automations!.push(
      ...jobs([{ id: 'other', schedule: 'every 2 hours', run: ['true'] }]),
    );
    assert.equal((await service.run(original, root, 'check')).status, 'queued');
    manifest.automations![0]!.enabled = false;
    await assert.rejects(service.run(original, root, 'check'), /automation-manifest-changed/);
    assert.equal(calls.filter((call) => call.method === 'cron.run').length, 1);
  });

  for (const competing of [false, true]) {
    it(`isolates conversation creation with competing binding: ${competing}`, async () => {
      manifest.automations = jobs(
        ['first', 'second'].map((id) => ({
          id,
          schedule: 'every 2 hours',
          prompt: 'report',
          thread: { name: id },
        })),
      );
      mockConversations();
      const { store } = await service.scope(manifest, root);
      const second = automationThreadSelection(manifest.automations![1]!, 'openclaw')!;
      let creates = 0;
      const peer = new AutomationService({
        ...service.dependencies,
        request: async (method, params) => {
          if (method === 'sessions.create' && ++creates === 1)
            await store.withLock([second.key], async () => {
              if (!competing) return;
              using db = new DatabaseSync(
                join(
                  service.dependencies.sqliteInstallation!.agentRoot,
                  manifest.agent.id + '.sqlite',
                ),
              );
              db.prepare(
                "INSERT INTO automation_threads(scope,thread_key,phase,native_thread_id,data) VALUES (?,?,'ready','peer','{}')",
              ).run(store.scope, second.key);
            });
          return service.dependencies.request!(method, params);
        },
      });
      if (competing) {
        await assert.rejects(peer.reconcile(manifest, root), /automation-thread-ownership-invalid/);
        assert.equal(creates, 1);
        assert.equal(native.length, 0);
      } else {
        await peer.reconcile(manifest, root);
        assert.equal(creates, 2);
        await peer.reconcile(manifest, root);
        assert.equal(creates, 2);
      }
    });
  }

  for (const replaced of [false, true]) {
    it(`keeps unrelated conversations available during schedule creation with replacement: ${replaced}`, async () => {
      manifest.automations!.push(
        ...jobs([
          { id: 'other', schedule: 'every 2 hours', prompt: 'report', thread: { name: 'OTHER' } },
        ]),
      );
      const { store } = await service.scope(manifest, root);
      mockConversations();
      const other = automationThreadSelection(manifest.automations![1]!, 'openclaw')!;
      let checked = false;
      const peer = new AutomationService({
        ...service.dependencies,
        request: async (method, params) => {
          if (method === 'cron.add' && params.declarationKey === store.marker('check')) {
            await store.withLock([other.key], async () => {
              checked = true;
              if (replaced) {
                using db = new DatabaseSync(
                  join(
                    service.dependencies.sqliteInstallation!.agentRoot,
                    manifest.agent.id + '.sqlite',
                  ),
                );
                assert.equal(
                  db
                    .prepare(
                      "UPDATE automation_threads SET native_thread_id='replacement' WHERE scope=? AND thread_key=?",
                    )
                    .run(store.scope, other.key).changes,
                  1,
                );
              }
            });
          }
          return service.dependencies.request!(method, params);
        },
      });
      if (replaced)
        await assert.rejects(peer.reconcile(manifest, root), /automation-thread-ownership-invalid/);
      else await peer.reconcile(manifest, root);
      assert.equal(checked, true);
      assert.equal(native.length, replaced ? 1 : 2);
    });
  }

  it('ignores changes to codex-only declarations when synchronizing openclaw jobs', async () => {
    const original = structuredClone(manifest);
    manifest.automations!.push(
      ...jobs([{ id: 'other', schedule: 'every 1 hour', prompt: 'inspect', runtimes: ['codex'] }]),
    );
    await service.reconcile(original, root);
    assert.equal(native.length, 1);
  });

  it('preserves a concurrent cutoff checkpoint during scheduler inventory', async () => {
    manifest.automations!.push(
      ...jobs([
        { id: 'other', schedule: 'every 2 hours', prompt: 'report', thread: { name: 'OTHER' } },
      ]),
    );
    mockConversations();
    await service.reconcile(manifest, root);
    const { store } = await service.scope(manifest, root);
    const baseline = { login: 'receiver', at: now, source: 'upgrade' as const };
    const peer = new AutomationService({
      ...service.dependencies,
      request: async (method, params) => {
        if (method === 'cron.list')
          await store.updateReviewBaseline((await store.record('check'))!, baseline);
        return service.dependencies.request!(method, params);
      },
    });
    await peer.reconcile(manifest, root);
    assert.deepEqual((await store.record('check'))?.reviewBaseline, baseline);
    assert.equal(native.length, 2);
  });

  it('leaves conversation leases available during scheduler inventory', async () => {
    manifest.automations = jobs([
      {
        id: 'paused',
        enabled: false,
        schedule: 'every 5 minutes',
        prompt: 'inspect',
        model: 'openai/test',
        thread: { name: 'PAUSED' },
      },
    ]);
    const { store } = await service.scope(manifest, root);
    modelRows = [
      { provider: 'openai', id: 'test', available: false, unavailableReason: 'missing-auth' },
    ];
    preparedModelRows = [{ provider: 'openai', id: 'test', agentRuntime: { id: 'codex' } }];
    let invalidate = false;
    const checked = new Set<string>();
    const peer = new AutomationService({
      ...service.dependencies,
      request: async (method, params) => {
        if (method === 'cron.list' || method === 'models.list') {
          const selection = automationThreadSelection(manifest.automations![0]!, 'openclaw')!;
          await store.withLock([selection.key], async () => {
            checked.add(method);
            if (invalidate && method === 'models.list') {
              invalidate = false;
              const stale = await store.read();
              stale.records.push({
                id: 'other',
                marker: store.marker('other'),
                nativeId: 'peer',
                hash: 'a'.repeat(64),
                triggerHash: 'b'.repeat(64),
                generation: 1,
                anchorMs: now,
                removed: false,
              });
              await store.write(stale);
            }
          });
        }
        return service.dependencies.request!(method, params);
      },
    });
    await peer.reconcile(manifest, root);
    assert.deepEqual(checked, new Set(['cron.list', 'models.list']));
    invalidate = true;
    await assert.rejects(peer.reconcile(manifest, root), /automation-journal-busy/);
    assert.equal((await store.record('other'))?.nativeId, 'peer');
    assert.equal(native.length, 0);
  });

  it('isolates a job from unreadable sibling registrations without accepting its own damage', async () => {
    manifest.automations!.push(
      ...jobs([{ id: 'other', schedule: 'every 2 hours', run: ['true'] }]),
    );
    await service.reconcile(manifest, root);
    using db = new DatabaseSync(
      join(service.dependencies.sqliteInstallation!.agentRoot, manifest.agent.id + '.sqlite'),
    );
    const damage = db.prepare("UPDATE automation_registrations SET data='broken' WHERE id=?");
    const { store } = await service.scope(manifest, root);
    const plan = await store.read();
    const competing = await store.read();
    assert.equal(damage.run('other').changes, 1);
    plan.records.find(({ id }) => id === 'check')!.generation++;
    await store.write(plan);
    competing.records.find(({ id }) => id === 'check')!.generation += 2;
    await assert.rejects(store.write(competing), /automation-journal-busy/);
    assert.equal((await store.record('check'))?.generation, 2);
    await assert.rejects(store.read(), /automation-ownership-invalid/);
    assert.equal((await service.run(manifest, root, 'check')).status, 'queued');
    assert.equal(damage.run('check').changes, 1);
    await assert.rejects(service.run(manifest, root, 'check'), /automation-ownership-invalid/);
    assert.equal(calls.filter((call) => call.method === 'cron.run').length, 1);
  });

  it('should reserve one sqlite create while other connections commit independent registrations', async () => {
    manifest.automations!.push(
      ...jobs([{ id: 'other', schedule: 'every 2 hours', run: ['true'] }]),
    );
    const { sqliteInstallation } = await sqliteAgentFixture(root, manifest.agent.id);
    const deps = { ...service.dependencies, sqliteInstallation };
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const primary = new AutomationService({
      ...deps,
      request: async (method, params) => {
        if (method === 'cron.add') {
          entered.resolve();
          await release.promise;
        }
        return deps.request!(method, params);
      },
    });
    const first = primary.reconcile(manifest, root);
    await entered.promise;
    try {
      const peer = new AutomationService(deps);
      const result = await peer.reconcile(manifest, root);
      assert.ok(
        result.warnings?.some(
          (item) => item.stepId === 'check' && item.code === 'automation-recovery-required',
        ),
      );
      assert.equal(result.outcomes.find((item) => item.stepId === 'other')?.status, 'created');
      const { store } = await peer.scope(manifest, root);
      const saved = await store.read();
      assert.equal(saved.records.find((r) => r.id === 'check')?.pending?.kind, 'create');
      assert.ok(saved.records.find((r) => r.id === 'other')?.nativeId);
    } finally {
      release.resolve();
    }
    // Its stale view of the second job cannot replace the peer's just-committed registration.
    await assert.rejects(first, /automation-journal-busy/);
    const reopened = new AutomationService(deps);
    await reopened.reconcile(manifest, root);
    const { store } = await reopened.scope(manifest, root);
    assert.deepEqual((await store.read()).records.map((r) => r.id).sort(), ['check', 'other']);
    assert.equal(calls.filter((c) => c.method === 'cron.add').length, 2);
    assert.equal(new Set(native.map((job) => job.declarationKey)).size, 2);
  });

  it('should recover a successful create with a lost acknowledgement without duplication', async () => {
    const { sqliteInstallation } = await sqliteAgentFixture(root, manifest.agent.id);
    service = new AutomationService({
      ...service.dependencies,
      sqliteInstallation,
    });
    afterWriteFailure = true;
    await assert.rejects(service.reconcile(manifest, root));
    assert.equal(native.length, 1);
    assert.equal(native[0]!.enabled, false);
    const { store } = await service.scope(manifest, root);
    assert.equal((await store.read()).records[0]?.pending?.kind, 'create');
    service = new AutomationService(service.dependencies);
    calls = [];
    now += 5_000;
    await service.reconcile(manifest, root);
    assert.equal(native.length, 1);
    assert.equal(native[0]!.enabled, true);
    assert.equal(calls.filter(({ method }) => method === 'cron.add').length, 0);
  });
  it('should resume a pending update after native success without replaying it', async () => {
    await service.reconcile(manifest, root);
    manifest.automations![0]!.timeoutSeconds = 120;
    afterWriteFailure = true;
    await assert.rejects(service.reconcile(manifest, root));
    calls = [];
    await service.reconcile(manifest, root);
    assert.equal(mutations().length, 0);
  });
  it('should retain uncertain creates on removal and reuse the acknowledged id on reintroduction', async () => {
    afterWriteFailure = true;
    await assert.rejects(service.reconcile(manifest, root));
    const declarations = manifest.automations;
    delete manifest.automations;
    await service.reconcile(manifest, root);
    manifest.automations = declarations;
    await service.reconcile(manifest, root);
    const { store } = await service.scope(manifest, root);
    const record = (await store.read()).records[0]!;
    assert.equal(record.nativeId, native[0]!.id);
    await service.admit(manifest, root, 'check', record.hash);
    assert.equal(native.length, 1);
  });
  for (const disableFirst of [true, false]) {
    it(`should retire deleted undeclared jobs ${disableFirst ? 'after' : 'before'} removal sync`, async () => {
      manifest.automations!.push(
        ...jobs([{ id: 'unrelated', schedule: 'every 2 hours', run: ['true'] }]),
      );
      await service.reconcile(manifest, root);
      const unrelated = structuredClone(native[1]!);
      if (!disableFirst) {
        const { store } = await service.scope(manifest, root);
        const legacy = await store.read();
        delete legacy.records.find(({ id }) => id === 'check')!.nativeHash;
        await store.write(legacy);
      }
      manifest.automations = manifest.automations!.filter(({ id }) => id !== 'check');
      if (disableFirst) await service.reconcile(manifest, root);
      native = native.filter(({ id }) => id !== 'native-0');
      calls = [];
      assert.equal(
        (await service.inspect(manifest, root)).find(({ stepId }) => stepId === 'check')!.code,
        'automation-retirement-pending',
      );
      assert.equal(mutations().length, 0);
      await service.reconcile(manifest, root);
      const { store } = await service.scope(manifest, root);
      const ledger = await store.read();
      const record = ledger.records.find(({ id }) => id === 'check')!;
      const retiredAtMs = record.retired!.atMs;
      assert.equal(record.removed, true);
      assert.deepEqual(record.retired, { atMs: now, reason: 'native-job-absent' });
      assert.equal(record.nativeId, 'native-0');
      assert.equal(Boolean(record.nativeHash), disableFirst);
      assert.equal(
        (await service.inspect(manifest, root)).find(({ stepId }) => stepId === 'check')!.code,
        'automation-retired',
      );
      assert.equal(
        (await service.inspect(manifest, root)).some(({ status }) => status === 'blocked'),
        false,
      );
      assert.deepEqual(native, [unrelated]);
      assert.equal(mutations().length, 0);
      const bytes = await store.read();

      now += 24 * 60 * 60 * 1000 - 1;
      assert.equal(
        (await service.inspect(manifest, root)).some(({ code }) => code === 'automation-retired'),
        true,
      );
      assert.equal(
        (await service.reconcile(manifest, root)).outcomes.some(
          ({ code, stepId }) => code === 'automation-retired' && stepId === 'check',
        ),
        true,
      );

      now += 1;
      assert.equal(
        (await service.inspect(manifest, root)).some(({ code }) => code === 'automation-retired'),
        false,
      );
      assert.equal(
        (await service.reconcile(manifest, root)).outcomes.some(
          ({ code, stepId }) => code === 'automation-retired' && stepId === 'check',
        ),
        false,
      );

      now += 1;
      assert.equal(
        (await service.inspect(manifest, root)).some(({ code }) => code === 'automation-retired'),
        false,
      );
      assert.equal(
        (await service.list(manifest, root)).jobs.find(({ id }) => id === 'check')!.retired,
        true,
      );
      assert.deepEqual(await store.read(), ledger);
      assert.deepEqual(await store.read(), bytes);
      assert.deepEqual(record.retired, { atMs: retiredAtMs, reason: 'native-job-absent' });
      assert.equal(record.nativeId, 'native-0');
      await service.reconcile(manifest, root);
      assert.deepEqual(await store.read(), ledger);
      assert.deepEqual(await store.read(), bytes);
      assert.equal(mutations().length, 0);
    });
  }

  it('should refuse retired identity reuse and native reappearance without executing historical jobs', async () => {
    await service.reconcile(manifest, root);
    const declarations = manifest.automations;
    const saved = structuredClone(native[0]!);
    delete manifest.automations;
    native = [];
    await service.reconcile(manifest, root);
    const { store } = await service.scope(manifest, root);
    const ledger = await store.read();
    now += 24 * 60 * 60 * 1000 + 1;
    calls = [];
    manifest.automations = declarations;
    assert.ok(
      (await service.reconcile(manifest, root)).outcomes.some(
        ({ status, code }) => status === 'skipped' && code === 'automation-retired-id',
      ),
    );
    assert.equal((await service.inspect(manifest, root))[0]!.code, 'automation-retired-id');
    await assert.rejects(
      service.admit(manifest, root, 'check', ledger.records[0]!.hash),
      /automation-run-disabled/u,
    );
    await assert.rejects(
      service.runs(manifest, root, 'check', { limit: 1, offset: 0 }),
      /owned-job-missing/u,
    );
    await assert.rejects(
      service.notificationResetSnapshot(manifest, root, 'check'),
      /owned-job-missing/u,
    );
    delete manifest.automations;
    for (const job of [
      saved,
      { ...saved, id: 'replacement' },
      { ...saved, declarationKey: 'other-marker' },
    ]) {
      native = [job];
      await assert.rejects(service.reconcile(manifest, root), /ownership-conflict/u);
      assert.equal(
        (await service.inspect(manifest, root))[0]!.code,
        'automation-ownership-conflict',
      );
    }
    assert.deepEqual(await store.read(), ledger);
    assert.equal(
      calls.some(({ method }) =>
        ['cron.add', 'cron.update', 'cron.run', 'cron.runs', 'cron.get'].includes(method),
      ),
      false,
    );
  });

  for (const pending of ['create', 'update'] as const) {
    it(`should preserve unresolved ${pending} evidence after native deletion and declaration removal`, async () => {
      await service.reconcile(manifest, root);
      const { store } = await service.scope(manifest, root);
      const ledger = await store.read();
      ledger.records[0]!.pending = { kind: pending, nativeHash: 'a'.repeat(64) };
      if (pending === 'create') delete ledger.records[0]!.nativeId;
      await store.write(ledger);
      delete manifest.automations;
      native = [];
      calls = [];
      await assert.rejects(
        service.reconcile(manifest, root),
        /automation-(?:native-job-missing|recovery-required)/u,
      );
      assert.deepEqual(await store.read(), ledger);
      assert.equal(
        (await service.inspect(manifest, root))[0]!.code,
        'automation-recovery-required',
      );
      assert.equal(mutations().length, 0);
    });
  }

  for (const failure of [
    'restricted',
    'filtered-operator',
    'unknown-count',
    'changed-count',
    'failed',
    'incomplete',
    'reappeared',
    'conflicted',
    'manifest-changed',
    'redeclaration-during-inspection',
  ] as const) {
    it(`should retain undeclared ownership when inspection is ${failure}`, async () => {
      await service.reconcile(manifest, root);
      const saved = structuredClone(native[0]!);
      const { store } = await service.scope(manifest, root);
      const before = await store.read();
      const declarations = manifest.automations;
      delete manifest.automations;
      native = [];
      if (failure === 'reappeared' || failure === 'conflicted')
        native = [{ ...saved, id: 'external', declarationKey: 'external' }];
      calls = [];
      const original = service.dependencies.request!;
      let lists = 0;
      let statuses = 0;
      const inspect: AutomationGateway = async (method, params) => {
        if (method === 'cron.status') {
          statuses += 1;
          if (failure === 'filtered-operator') return { enabled: true, jobs: 1 };
          if (failure === 'changed-count') return { enabled: true, jobs: statuses === 1 ? 0 : 1 };
          if (failure === 'unknown-count') return { enabled: true };
        }
        if (method === 'cron.list') {
          lists += 1;
          if (failure === 'failed') throw new Error('inspection failed');
          if (failure === 'incomplete') return { jobs: [], hasMore: true };
          if (failure === 'redeclaration-during-inspection' && lists === 2)
            manifest.automations = declarations;
          if (lists === 3) {
            if (failure === 'reappeared') native = [saved];
            if (failure === 'conflicted') native = [{ ...saved, agentId: 'other' }];
            if (failure === 'manifest-changed') loaded = false;
          }
        }
        return original(method, params);
      };
      service.dependencies.request =
        failure === 'restricted'
          ? inspect
          : createAutomationGateway(async (method, _options, params) =>
              inspect(
                method as Parameters<AutomationGateway>[0],
                params as Record<string, unknown>,
              ),
            );
      await assert.rejects(
        service.reconcile(manifest, root),
        new RegExp(
          ['restricted', 'filtered-operator', 'unknown-count', 'changed-count'].includes(failure)
            ? 'inspection-incomplete'
            : failure === 'conflicted'
              ? 'ownership-conflict'
              : failure === 'manifest-changed' || failure === 'redeclaration-during-inspection'
                ? 'manifest-changed'
                : failure === 'failed'
                  ? 'gateway-failed'
                  : 'snapshot-diverged',
          'u',
        ),
      );
      if (failure === 'restricted') {
        assert.equal(
          (await service.inspect(manifest, root))[0]!.code,
          'automation-inspection-incomplete',
        );
      }
      assert.deepEqual(await store.read(), before);
      assert.equal(mutations().length, 0);
    });
  }

  it('should retain the old receipt when retirement cannot be persisted and recover on retry', async () => {
    await service.reconcile(manifest, root);
    delete manifest.automations;
    native = [];
    const scope = await service.scope(manifest, root);
    const before = await scope.store.read();
    const write = scope.store.write.bind(scope.store);
    scope.store.write = async () => {
      throw new Error('unavailable storage');
    };
    service.scope = async () => scope;
    await assert.rejects(service.reconcile(manifest, root), /automation-reconcile-failed/u);
    assert.deepEqual(await scope.store.read(), before);
    scope.store.write = write;
    await service.reconcile(manifest, root);
    assert.ok((await scope.store.read()).records[0]!.retired);
  });

  it('should reject incompatible retirement records without upgrading legacy removed state', async () => {
    await service.reconcile(manifest, root);
    const { store } = await service.scope(manifest, root);
    const legacy = await store.read();
    legacy.records[0]!.removed = true;
    await store.write(legacy);
    assert.equal((await store.read()).records[0]!.retired, undefined);
    for (const malformed of [
      { ...legacy.records[0]!, removed: false },
      { ...legacy.records[0]!, nativeId: undefined },
      { ...legacy.records[0]!, pending: { kind: 'create' as const, nativeHash: 'a'.repeat(64) } },
    ]) {
      const value = { ...malformed, retired: { atMs: now, reason: 'native-job-absent' as const } };
      await store.agentStorage.write([
        {
          table: 'automationRegistrations',
          action: 'save',
          row: registrationRow(store.scope, value, 0),
        },
      ]);
      await assert.rejects(store.read(), /ownership-invalid/u);
    }
    await store.agentStorage.write([
      { table: 'automationState', action: 'clearScope', scope: store.scope },
    ]);
    await assert.rejects(store.read(), /ownership-invalid/u);
  });

  it('should reject missing native jobs missing ownership and cross-agent marker collisions', async () => {
    await service.reconcile(manifest, root);
    const saved = native[0]!;
    native = [];
    const missing = await service.reconcile(manifest, root);
    assert.ok(
      missing.outcomes.some(
        ({ status, code }) => status === 'skipped' && code === 'automation-native-job-missing',
      ),
    );
    native = [saved];
    saved.agentId = 'other';
    await assert.rejects(service.reconcile(manifest, root), /automation-ownership-conflict/u);
    saved.agentId = 'tanaabot';
    const { store } = await service.scope(manifest, root);
    await store.agentStorage.write([
      { table: 'automationState', action: 'clearScope', scope: store.scope },
      { table: 'automationRegistrations', action: 'clearScope', scope: store.scope },
    ]);
    calls = [];
    await assert.rejects(service.reconcile(manifest, root), /automation-ownership-missing/u);
    assert.equal(mutations().length, 0);
  });
  it('should report drift without writes and restore owned native edits with revisions', async () => {
    await service.reconcile(manifest, root);
    native[0]!.payload.timeoutSeconds = 10;
    native[0]!.delivery = { mode: 'webhook', to: 'https://example.invalid', bestEffort: true };
    native[0]!.trigger = { script: 'return true' };
    native[0]!.configRevision = String(++revision);
    calls = [];
    assert.equal((await service.inspect(manifest, root))[0]!.code, 'automation-drift');
    assert.equal(mutations().length, 0);
    await service.reconcile(manifest, root);
    assert.equal(native[0]!.payload.timeoutSeconds, 1800);
    assert.deepEqual(native[0]!.delivery, { mode: 'none', bestEffort: false });
    assert.equal(native[0]!.trigger, undefined);
    assert.ok(mutations().every(({ params }) => typeof params.expectedConfigRevision === 'string'));
  });
  it('should preserve native safety disable and ambiguous one-shot recovery', async () => {
    await service.reconcile(manifest, root);
    native[0]!.state = { autoDisabled: { reason: 'schedule' } };
    calls = [];
    const result = await service.reconcile(manifest, root);
    assert.ok(result.warnings.some(({ code }) => code === 'automation-native-safety-disabled'));
    assert.equal(mutations().length, 0);
    native[0]!.state = { lastRunAtMs: now, lastRunStatus: 'error' };
    await assert.rejects(service.reconcile(manifest, root), /automation-one-shot-state-ambiguous/u);
    native[0]!.state.nextRunAtMs = now + 1000;
    await service.reconcile(manifest, root);
    assert.equal(mutations().length, 0);
  });
  it('should leave unmanaged jobs alone and validate all declarations before writes', async () => {
    native.push({
      id: 'unmanaged',
      declarationKey: 'another-plugin:job',
      agentId: 'other',
      enabled: true,
      configRevision: 'unmanaged',
      schedule: {},
      payload: {},
      state: {},
    });
    manifest.automations!.push(
      ...jobs([
        {
          id: 'unsupported',
          schedule: 'every 1 hour',
          prompt: 'hi',
          overrides: { openclaw: { target: { thread: 'missing' } } },
        },
      ]),
    );
    await assert.rejects(service.reconcile(manifest, root), /automation-thread-missing/u);
    assert.equal(mutations().length, 0);
    manifest.automations!.pop();
    await service.reconcile(manifest, root);
    assert.equal(native[0]!.configRevision, 'unmanaged');
  });
  it('should admit owned commands without update notices when only runner context differs', async () => {
    const installer = new AutomationService({
      ...service.dependencies,
      timezone: 'America/New_York',
    });
    manifest.automations = jobs([
      { id: 'check', schedule: 'every 1 hour', run: ['gh', 'api', 'user'] },
    ]);
    await installer.reconcile(manifest, root);
    const { store } = await installer.scope(manifest, root);
    const { hash } = (await store.read()).records[0]!;
    const runner = new AutomationService({
      ...service.dependencies,
      command: ['different-launcher-path'],
      environment: { OPENCLAW_PROFILE: 'different-process-context' },
      timezone: 'UTC',
    });
    const admitted = await runner.admit(manifest, root, 'check', hash);
    assert.equal(admitted.command.kind, 'exec');
    assert.equal(admitted.configurationDrift, false);
    const doctorDrift = async (inspection = installer) =>
      (await inspection.inspect(manifest, root)).some(
        ({ stepId, status }) => stepId === 'check' && status === 'drift',
      );
    assert.equal(await doctorDrift(runner), false);
    manifest.automations[0]!.payload = {
      kind: 'command',
      run: { kind: 'exec', executable: 'true', args: [] },
    };
    assert.equal(await doctorDrift(), true);
    const beforeInstall = await runner.admit(manifest, root, 'check', hash);
    assert.equal(beforeInstall.command.kind, 'exec');
    assert.equal(beforeInstall.configurationDrift, true);
    await installer.reconcile(manifest, root);
    const updated = (await store.read()).records[0]!;
    assert.equal(await doctorDrift(), false);
    assert.equal(
      (await runner.admit(manifest, root, 'check', updated.hash)).configurationDrift,
      false,
    );
  });
  it('should diagnose legacy launch readiness and show backfill beside a blocked job', async () => {
    manifest.automations = jobs([
      { id: 'missing', schedule: '0 1 * * *', run: ['true'] },
      { id: 'backup', schedule: '0 2 * * *', run: ['true'] },
    ]);
    await service.reconcile(manifest, root);
    const { store } = await service.scope(manifest, root);
    const ledger = await store.read();
    const backupRecord = ledger.records.find(({ id }) => id === 'backup')!;
    const backup = structuredClone(native.find(({ id }) => id === backupRecord.nativeId)!);
    delete backupRecord.installedCommand;
    await store.write(ledger);
    const finding = async () =>
      (await service.inspect(manifest, root)).find(
        ({ stepId, code }) =>
          stepId === 'backup' && code === 'automation-installed-command-missing',
      );
    assert.equal((await finding())?.status, 'warning');
    assert.equal(
      (await service.admit(manifest, root, 'backup', backupRecord.hash)).command.kind,
      'exec',
    );

    const declaration = manifest.automations[1]!;
    const installedPayload = declaration.payload;
    declaration.payload = { kind: 'command', run: { kind: 'exec', executable: 'false', args: [] } };
    const blocked = (await finding())!;
    assert.equal(blocked.status, 'blocked');
    assert.match(lifecycleDetails(blocked).message, /run Agent System Install/u);
    await assert.rejects(
      service.admit(manifest, root, 'backup', backupRecord.hash),
      /automation-installed-command-missing/u,
    );
    declaration.payload = installedPayload;

    native = [backup];
    calls = [];
    const synchronized = await service.reconcile(manifest, root);
    assert.deepEqual(
      synchronized.outcomes.map(({ stepId, status }) => [stepId, status]),
      [
        ['missing', 'skipped'],
        ['backup', 'updated'],
      ],
    );
    assert.match(
      lifecycleDetails(synchronized.outcomes[1]!).message,
      /installed command data restored/u,
    );
    assert.deepEqual(native, [backup]);
    assert.equal(mutations().length, 0);
    assert.equal(await finding(), undefined);
    assert.equal((await service.reconcile(manifest, root)).outcomes[1]!.status, 'unchanged');
  });

  it('should deny stale disabled changed and native-drifted executions before command authority', async () => {
    await service.reconcile(manifest, root);
    const { store } = await service.scope(manifest, root);
    const hash = (await store.read()).records[0]!.hash;
    assert.equal((await service.admit(manifest, root, 'check', hash)).command.kind, 'exec');
    await assert.rejects(service.admit(manifest, root, 'check', '0'.repeat(64)), /stale/u);
    manifest.automations![0]!.enabled = false;
    assert.equal((await service.admit(manifest, root, 'check', hash)).command.kind, 'exec');
    manifest.automations![0]!.enabled = true;
    native[0]!.payload.env = { GH_TOKEN: 'operator-secret' };
    await assert.rejects(service.admit(manifest, root, 'check', hash), /drift/u);
  });
  it('should keep non-operator lifecycle calls free of rpc and state writes', async () => {
    const passive = new AutomationService({ ...service.dependencies, request: undefined });
    assert.equal(
      (await passive.inspect(manifest, root))[0]!.code,
      'automation-schedules-not-checked',
    );
    assert.equal(
      (await passive.reconcile(manifest, root)).warnings![0]!.code,
      'automation-requires-operator-sync',
    );
    assert.equal(calls.length, 0);
    const { store } = await service.scope(manifest, root);
    assert.deepEqual((await store.read()).records, []);
  });
  it('should preserve verified partial sync progress and recover without replaying earlier writes', async () => {
    manifest.automations = jobs([
      { id: 'first', schedule: 'every 1 hour', run: ['true'] },
      { id: 'second', schedule: 'every 1 hour', run: ['true'] },
    ]);
    fail = 'second-add';
    await assert.rejects(service.reconcile(manifest, root), (error: unknown) => {
      assert.ok(error instanceof AgentSystemLifecycleError);
      assert.equal(error.progress!.outcomes[0]!.stepId, 'first');
      assert.equal(error.progress!.outcomes[0]!.status, 'created');
      assert.equal(error.progress!.outcomes[0]!.automationName, 'TANAABOT: FIRST');
      assert.deepEqual(error.progress!.outcomes[0]!.automationRouting, { mode: 'independent' });
      assert.ok(
        lifecycleDetails(error.progress!.outcomes[0]!).message.startsWith('name: TANAABOT: FIRST'),
      );
      assert.ok(!JSON.stringify(error.progress).includes('secret'));
      return true;
    });
    assert.equal(native.length, 1);
    const id = native[0]!.id;
    fail = undefined;
    const result = await service.reconcile(manifest, root);
    assert.equal(native.length, 2);
    assert.equal(native[0]!.id, id);
    assert.equal(result.outcomes[0]!.status, 'unchanged');
  });

  it('should require installed identity and report bounded partial results on gateway failure', async () => {
    loaded = false;
    await assert.rejects(service.reconcile(manifest, root), /automation-manifest-changed/u);
    assert.equal(mutations().length, 0);
    loaded = true;
    manifestDigest = 'fixture';
    fail = 'cron.add';
    await assert.rejects(
      service.reconcile(manifest, root),
      (error: unknown) => error instanceof Error && !error.message.includes('secret provider'),
    );
  });
  it('should keep execution and delivery failures separate without copying raw diagnostics', async () => {
    await service.reconcile(manifest, root);
    native[0]!.state = {
      lastRunStatus: 'error',
      lastRunAtMs: now,
      lastError: 'secret execution error',
      nextRunAtMs: now + 1000,
      lastDeliveryError: 'secret',
    };
    const findings = await service.inspect(manifest, root);
    assert.ok(findings.some(({ code }) => code === 'automation-execution-failed'));
    assert.ok(findings.some(({ code }) => code === 'automation-delivery-failed'));
    assert.ok(!JSON.stringify(findings).includes('secret'));
    const execution = findings.find(({ code }) => code === 'automation-execution-failed')!;
    assert.ok(execution.message.includes(new Date(now).toISOString()));
    assert.ok(execution.message.includes('failure reason: unavailable'));
    assert.ok(
      execution.remediation?.includes(
        `automations runs ${manifest.automations![0]!.id} --agent ${manifest.agent.id} --json`,
      ),
    );
    assert.ok(!execution.remediation?.includes('install'));
    assert.ok(findings.some(({ code }) => code === 'automation-healthy'));
    native[0]!.state.lastErrorReason = 'timeout';
    assert.ok(
      (await service.inspect(manifest, root))
        .find(({ code }) => code === 'automation-execution-failed')!
        .message.includes('failure reason: timeout'),
    );
    native[0]!.state.lastErrorReason = 'route_unavailable';
    assert.ok(
      (await service.inspect(manifest, root))
        .find(({ code }) => code === 'automation-execution-failed')!
        .message.includes('failure reason: route_unavailable'),
    );
    native[0]!.state.lastErrorReason = 'secret reason';
    assert.ok(!JSON.stringify(await service.inspect(manifest, root)).includes('secret'));
    native[0]!.state.lastRunAtMs = 'invalid';
    assert.ok(
      (await service.inspect(manifest, root))
        .find(({ code }) => code === 'automation-execution-failed')!
        .message.includes('last run: unavailable'),
    );
    native[0]!.state.lastRunStatus = 'ok';
    assert.ok(
      !(await service.inspect(manifest, root)).some(
        ({ code }) => code === 'automation-execution-failed',
      ),
    );
  });
  it('should reuse installed prompt jobs from a different gateway launcher context', async () => {
    manifest.automations = jobs([
      { id: 'prompt', schedule: 'every 1 hour', prompt: 'Review the repo.' },
    ]);
    await service.reconcile(manifest, root);
    const { store } = await service.scope(manifest, root);
    const installed = await store.read();
    const gateway = new AutomationService({
      ...service.dependencies,
      command: ['/opt/node/bin/node', '/opt/openclaw/dist/index.js'],
      environment: {},
    });
    calls = [];
    assert.ok(
      (await gateway.inspect(manifest, root)).some(({ code }) => code === 'automation-healthy'),
    );
    assert.equal((await gateway.run(manifest, root, 'prompt')).status, 'queued');
    const result = await gateway.reconcile(manifest, root);
    assert.ok(result.outcomes.every(({ status }) => status === 'unchanged'));
    assert.equal(mutations().length, 0);
    assert.deepEqual(await store.read(), installed);
    assert.equal(native.length, 1);
  });
  it('should project isolated owning-agent prompts and clear removed model overrides', async () => {
    manifest.automations = jobs([
      {
        id: 'prompt',
        schedule: 'every 1 hour',
        prompt: 'Review the repo.',
        overrides: { openclaw: { model: 'provider/model', effort: 'high' } },
      },
    ]);
    await service.reconcile(manifest, root);
    assert.equal(native[0]!.agentId, 'tanaabot');
    assert.equal(native[0]!.sessionTarget, 'isolated');
    assert.deepEqual(native[0]!.payload.toolsAllow, ['*']);
    calls = [];
    await service.reconcile(manifest, root);
    assert.equal(mutations().length, 0);
    native[0]!.payload.toolsAllow = ['read'];
    assert.ok(
      (await service.inspect(manifest, root)).some(({ code }) => code === 'automation-drift'),
    );
    assert.deepEqual(native[0]!.payload.toolsAllow, ['read']);
    await service.reconcile(manifest, root);
    assert.deepEqual(native[0]!.payload.toolsAllow, ['*']);
    assert.ok(
      (await service.inspect(manifest, root)).some(({ code }) => code === 'automation-healthy'),
    );
    manifest.automations[0]!.overrides = {};
    await service.reconcile(manifest, root);
    assert.equal(native[0]!.payload.model, undefined);
    assert.equal(native[0]!.payload.thinking, undefined);
    assert.deepEqual(native[0]!.payload.toolsAllow, ['*']);
    assert.deepEqual(automationPatch(native[0]!, native[0]!), {});
    assert.equal(
      nativeAutomationHash(native[0]!),
      nativeAutomationHash({ ...native[0], state: { runningAtMs: now } }),
    );
  });
});
