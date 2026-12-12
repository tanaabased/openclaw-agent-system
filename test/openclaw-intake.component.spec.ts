import sqliteAgentFixture from './sqlite-agent-fixture.ts';
import { automationThreadSelection } from '../agent/automations/automation-thread-selection.ts';
import assert from 'node:assert/strict';
import IssuePickupFailure from '../agent/issue-pickup-failure.ts';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';

import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/plugin-entry';

import installAgentSystem from '../cli/install.ts';
import { getCliDiagnosticContext } from '../core/cli-diagnostic-context.ts';
import { createCliStyles } from '../cli/output.ts';
import OpenClawNotifications from '../agent/openclaw-notifications.ts';
import notificationStatus from '../channels/github/cli/status.ts';
import notificationWait from '../channels/github/cli/wait.ts';
import assignmentIntakePolicy from '../agent/automations/assignment-intake-policy.ts';
import { codexIntakePolicy } from '../agent/automations/codex-intake-policy.ts';
import OpenClawIntake from '../agent/openclaw-intake.ts';
import AgentDoctorService from '../agent/lifecycle/doctor-service.ts';
import doctorAgentSystem from '../cli/doctor.ts';
import AgentSystemLifecycleRegistry, {
  AgentSystemLifecycleError,
} from '../core/lifecycle-registry.ts';
import openclawIntakeJobs from '../agent/automations/openclaw-intake-policy.ts';
import { automationPatch, projectAutomation } from '../agent/automations/automation-projection.ts';
import { type NativeAutomation } from '../agent/automations/automation-gateway.ts';
import { AutomationError } from '../agent/automations/automation-errors.ts';
import { intakeLocation } from '../channels/github/intake/record-store.ts';
import type { AgentManifest } from '../manifest/types.ts';
import type { GitHubNotificationPolicy } from '../channels/github/workflow-policy.ts';
import createIntakeTool from '../tools/intake/tool.ts';
import AutomationLifecycleAuthority from '../agent/automations/automation-lifecycle-authority.ts';
import registerAutomationLifecycleHooks from '../core/automation-lifecycle-hook.ts';
import { baseline, intakeFixture, originalIntakeDigest } from './github-intake-fixture.ts';

function manifest() {
  const { policy } = intakeFixture();
  return {
    automations: undefined as AgentManifest['automations'],
    schemaVersion: 1,
    agent: { id: 'receiver' },
    models: {
      default: { model: 'openai/gpt-6-luna', effort: 'medium' },
      low: { model: 'openai/gpt-6-luna', effort: 'medium' },
      medium: { model: 'openai/gpt-6.1-sol', effort: 'high' },
      high: { model: 'openai/gpt-6-astra', effort: 'high' },
    },
    github: { username: 'receiver', notifications: { ...policy, runtimes: ['codex', 'openclaw'] } },
  } satisfies AgentManifest;
}

describe('openclaw v2 intake slice', () => {
  let root: string;
  let storage: Awaited<ReturnType<typeof sqliteAgentFixture>>;
  beforeEach(async () => {
    root = await realpath(await mkdtemp('/tmp/openclaw-intake-'));
    storage = await sqliteAgentFixture(root, 'receiver');
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });
  function fixture() {
    const value = manifest();
    const provider = intakeFixture();
    provider.events.length = 0;
    let now = baseline;
    let connects = 0;
    const loaded = {
      status: 'loaded' as const,
      manifest: value,
      scope: { workspaceDir: root, agentId: value.agent.id },
      path: join(root, 'agent.yaml'),
      diagnostics: [],
      validationChecks: [],
      digest: 'fixture',
    };
    const manifests = {
      async loadForAgentId() {
        return loaded;
      },
      async loadForCommandDirectory() {
        throw Error('must bind native agent');
      },
    };
    const service = new OpenClawIntake({
      ...storage,
      root: join(root, 'v2'),
      namespace: root,
      manifestService: manifests,
      now: () => now,
      async connect() {
        connects++;
        return provider.client;
      },
    });
    return {
      value,
      provider,
      service,
      loaded,
      manifests,
      connects: () => connects,
      setNow: (v: number) => {
        now = v;
      },
    };
  }
  it('should default to sqlite and serialize competing assignment consumers', async () => {
    const f = fixture();
    const database = storage.agent;
    const sqlite = () => new OpenClawIntake(f.service.dependencies);
    await sqlite().run(f.value, root, 'activate');
    f.provider.events.push(...intakeFixture().events);
    f.setNow(baseline + 120000);
    await sqlite().run(f.value, root, 'scan');
    const first = (await sqlite().select(f.value, root)).store;
    const second = (await sqlite().select(f.value, root)).store;
    const before = await database.readIntake(first.location.scope);
    assert.equal(before?.records.length, 1);
    const [one, two] = await Promise.all([
      first.consume(before!.records[0]!, 'a'.repeat(64)),
      second.consume(before!.records[0]!, 'b'.repeat(64)),
    ]);
    assert.equal(one, two);
    assert.equal(
      (await database.readIntake(first.location.scope))?.observedAssignments?.[0]?.consumedBy,
      one,
    );
    assert.deepEqual((await sqlite().inspect(f.value, root)).records, before!.records);
  });
  it('should inspect and admit assignments while an unrelated task payload needs repair', async () => {
    const f = fixture();
    f.service.dependencies.resetRoot = join(root, 'v2');
    await f.service.run(f.value, root, 'activate');
    const selected = await f.service.select(f.value, root);
    const { store } = selected;
    const journal = selected.dispatch(store.location.root);
    const before = await journal.readEnvelope();
    const damaged = { id: 'a'.repeat(64), createdAt: 'damaged', delivery: { attempted: true } };
    const state = { ...before, records: [damaged] } as unknown as typeof before;
    await storage.agent.saveDispatch(store.location.scope, state, before);
    assert.equal((await f.service.inspect(f.value, root)).status, 'ready');
    const findings = await f.service.contribution().inspect!({
      manifest: f.value,
      workspaceDir: root,
    } as Parameters<NonNullable<ReturnType<OpenClawIntake['contribution']>['inspect']>>[0]);
    assert.ok(findings?.some((finding) => finding.code === 'intake-ready'));
    f.provider.events.push(...intakeFixture().events);
    f.setNow(baseline + 120000);
    const scan = await f.service.run(f.value, root, 'scan');
    assert.equal(scan.status, 'ready');
    assert.ok((await store.read())!.records.length > 0);
    assert.deepEqual((await storage.agent.readDispatch(store.location.scope))?.records, [damaged]);
    await assert.rejects(journal.read(), /dispatch-task-ownership-unresolved/);
  });
  it('should reevaluate a changed policy fingerprint without replacing the intake baseline', async () => {
    const f = fixture();
    f.value.github.notifications.runtimes = ['openclaw', 'codex'];
    await f.service.run(f.value, root, 'activate');
    const { selected, store } = await f.service.select(f.value, root);
    assert.notEqual(selected!.digest, 'previous-policy');
    await store.exclusive(async (state, save) => {
      state!.policyDigest = 'previous-policy';
      await save(state!);
    });
    assert.equal((await f.service.inspect(f.value, root)).status, 'ready');
    assert.equal((await store.read())!.policyDigest, 'previous-policy');
    f.setNow(baseline + 120000);
    assert.equal((await f.service.run(f.value, root, 'scan', 'previous-policy')).status, 'ready');
    assert.equal((await store.read())!.policyDigest, selected!.digest);
  });
  it('should apply ordered routing and preserve admitted work across live scope edits', async () => {
    const f = fixture();
    const policy: GitHubNotificationPolicy = f.value.github.notifications;
    policy.routing = ['!owner/repo', 'owner/*'];
    await f.service.run(f.value, root, 'activate');
    f.provider.events.push(...intakeFixture().events);
    f.setNow(baseline + 120000);
    const denied = await f.service.run(f.value, root, 'scan');
    assert.equal('repositoryScope' in denied && denied.repositoryScope?.[0]?.reason, 'excluded');
    policy.routing.reverse();
    f.setNow(baseline + 180000);
    const included = await f.service.run(f.value, root, 'scan');
    assert.equal('admitted' in included && included.admitted, 1);
    const { store } = await f.service.select(f.value, root);
    const before = (await store.read())!;
    policy.routing = [];
    f.setNow(baseline + 240000);
    await f.service.run(f.value, root, 'scan');
    assert.deepEqual((await store.read())!.records, before.records);
    assert.equal((await store.read())!.baselineAt, baseline);
  });
  it('should retain the baseline and reevaluate live policy independently of saved fingerprints', async () => {
    const f = fixture();
    await f.service.run(f.value, root, 'activate');
    const { store } = await f.service.select(f.value, root);
    await store.exclusive(async (state, save) => {
      state!.policyDigest = originalIntakeDigest(f.value);
      await save(state!);
    });
    assert.equal((await f.service.inspect(f.value, root)).status, 'ready');
    assert.equal((await f.service.run(f.value, root, 'scan', '0'.repeat(64))).status, 'ready');
    assert.equal((await store.read())!.baselineAt, baseline);
  });
  it('should keep activated intake after cadence, capacity and grace changes', async () => {
    const f = fixture();
    const digest = assignmentIntakePolicy(f.value, 'openclaw')!.digest;
    await f.service.run(f.value, root, 'activate');
    f.value.github.notifications.intervalMinutes = 15;
    f.value.github.notifications.maxConcurrentItems = 8;

    f.provider.events.push(...intakeFixture().events);
    f.setNow(baseline + 120000);
    assert.equal((await f.service.run(f.value, root, 'scan', digest)).status, 'ready');
    assert.equal((await f.service.inspect(f.value, root)).records.length, 1);
    f.value.github.notifications.issueAssignment!.allowed = [];
    assert.equal((await f.service.run(f.value, root, 'scan', digest)).status, 'ready');
  });
  it('should restrict both native check and scan to each isolated fixtures selected issue', async () => {
    const f = fixture();
    const digest = assignmentIntakePolicy(f.value, 'openclaw')!.digest;
    const second = new OpenClawIntake({
      ...f.service.dependencies,
      namespace: join(root, 'second-profile'),
    });
    await f.service.run(f.value, root, 'activate');
    await second.run(f.value, root, 'activate');
    f.provider.events.push(...intakeFixture().events);
    f.setNow(baseline + 120000);
    f.provider.client.discoverAssigned = async () => {
      throw Error('must not scan the shared inbox');
    };
    f.provider.client.getItem = async (_owner, _repo, number) => ({
      ...f.provider.item,
      number,
      nodeId: `I_${number}`,
      databaseId: number,
    });
    for (const [service, number] of [
      [f.service, 3],
      [second, 4],
    ] as const) {
      const selector = { itemType: 'issue' as const, repository: 'owner/repo', number };
      const check = await service.run(f.value, root, 'check', digest, undefined, selector);
      assert.equal(check.changed, true);
      assert.equal((await service.inspect(f.value, root)).records.length, 1);
      await service.run(f.value, root, 'scan', digest, undefined, selector);
      assert.deepEqual(
        (await service.inspect(f.value, root)).records.map((record) => record.issue.number),
        [number],
      );
      assert.equal((await service.inspect(f.value, root)).checkpoint, baseline);
    }
    f.provider.client.discoverAssigned = async () => ({
      candidates: [3, 4].map((number) => ({
        itemType: 'issue',
        repositoryPath: '/repos/owner/repo',
        number,
        nodeId: `I_${number}`,
        databaseId: number,
        updatedAt: f.provider.item.updatedAt,
      })),
      incomplete: false,
      truncated: false,
      totalCount: 2,
    });
    await f.service.run(f.value, root, 'scan', digest);
    assert.deepEqual(
      (await f.service.inspect(f.value, root)).records.map((record) => record.issue.number),
      [3, 4],
    );
    assert.equal((await f.service.inspect(f.value, root)).checkpoint, baseline + 120000);
  });

  it('should report supported planning through native doctor and install without starting issue sessions', async () => {
    const f = fixture();
    const unused = async (): Promise<never> => {
      throw Error('unexpected diagnostic');
    };
    const contribution = f.service.contribution();
    const registry = new AgentSystemLifecycleRegistry([contribution]);
    const doctor = new AgentDoctorService({ lifecycleRegistry: registry });
    const context = { manifest: f.value, workspaceDir: root, runtime: 'openclaw' as const };
    assert.deepEqual(contribution.validate!(context)?.diagnostics, []);
    async function inspect(expected: 'healthy' | 'drift', code: string) {
      const output: string[] = [];
      const exits: number[] = [];
      await doctorAgentSystem({
        doctorService: doctor,
        manifestService: {
          loadForAgentId: async () => f.loaded,
          loadForCommandDirectory: async () => f.loaded,
        },
        workspaceDir: root,
        json: true,
        output: { writeStdout: (value) => output.push(value), writeStderr: unused },
        setExitCode: (value) => exits.push(value),
      });
      const result = JSON.parse(output.join(''));
      assert.equal(result.status, expected);
      assert.deepEqual(
        result.findings.map((finding: { code: string }) => finding.code),
        [code],
      );
      assert.deepEqual(exits, expected === 'healthy' ? [] : [1]);
    }
    await inspect('drift', 'intake-activation-required');
    assert.equal(f.connects(), 0);
    const installed = await registry.reconcile(context);
    assert.deepEqual(installed.warnings, []);
    assert.ok(installed.outcomes.some((item) => item.code === 'intake-activated'));
    await inspect('healthy', 'intake-ready');
    const notifications = f.value.github.notifications;
    notifications.intervalMinutes++;
    await inspect('healthy', 'intake-ready');
    notifications.issueAssignment!.feedback = { inherit: true, allowed: [] };
    await inspect('healthy', 'intake-ready');
  });

  it('should keep discovery available for supported work mode', async () => {
    const f = fixture();
    f.value.github.notifications.issueAssignment!.mode = 'work';
    const contribution = f.service.contribution();
    const context = { manifest: f.value, workspaceDir: root, runtime: 'openclaw' as const };
    assert.deepEqual(contribution.validate!(context)?.diagnostics ?? [], []);
    await f.service.run(f.value, root, 'activate');
    assert.equal((await f.service.inspect(f.value, root)).status, 'ready');
    assert.ok(f.connects() > 0);
  });

  it('should carry notification presentation context through the registry without changing serialized records', async () => {
    const f = fixture();
    f.value.github.notifications.issueAssignment!.mode = 'work';
    f.value.github.notifications.issueAssignment!.assessment = { skill: 'replacement-skill' };
    f.value.github.notifications.issueAssignment!.feedback = { inherit: true, allowed: [] };
    f.value.github.notifications.issuePickup = {
      paused: false,
      projects: [],
      windowMinutes: 0,
      timingError: 'issue-pickup-timing-conflict',
    };
    const registry = new AgentSystemLifecycleRegistry([f.service.contribution()]);
    const context = { manifest: f.value, workspaceDir: root, runtime: 'openclaw' as const };
    const validated = registry.validate(context);
    const reconciled = await registry.reconcile(context);
    assert.deepEqual(
      new Set(validated.diagnostics.map(({ fieldPath }) => fieldPath)),
      new Set(['/github/issue-pickup']),
    );
    assert.deepEqual(
      reconciled.warnings.map(getCliDiagnosticContext),
      validated.diagnostics.map(getCliDiagnosticContext),
    );
    assert.ok(
      reconciled.warnings.every((warning) => getCliDiagnosticContext(warning)?.remediation?.length),
    );
    assert.deepEqual(
      JSON.parse(JSON.stringify(reconciled.warnings)),
      reconciled.warnings.map(({ code, component, message }) => ({ code, component, message })),
    );
    assert.deepEqual(
      JSON.parse(JSON.stringify(validated.diagnostics)),
      validated.diagnostics.map(({ code, component, message, fieldPath, severity }) => ({
        code,
        component,
        message,
        fieldPath,
        severity,
      })),
    );
    const installed = { agentId: f.value.agent.id, workspaceDir: root, ...reconciled };
    for (const json of [false, true]) {
      const events: { stream: string; text: string }[] = [];
      await installAgentSystem({
        installService: { install: async () => installed },
        manifestService: {
          loadForCommandDirectory: async () => ({
            ...f.loaded,
            diagnostics: validated.diagnostics,
          }),
        },
        json,
        workspaceDir: root,
        styles: createCliStyles({ NO_COLOR: '1' }),
        terminalColumns: 240,
        output: {
          writeStdout: (text) => events.push({ stream: 'stdout', text }),
          writeStderr: (text) => events.push({ stream: 'stderr', text }),
        },
        setExitCode: () => assert.fail('warnings must not fail install'),
      });
      const stderr = events
        .filter(({ stream }) => stream === 'stderr')
        .map(({ text }) => text)
        .join('');
      assert.equal(events.at(-1)?.stream, 'stderr');
      assert.match(stderr, /code=issue-pickup-timing-conflict/u);
      for (const diagnostic of validated.diagnostics) {
        assert.equal(stderr.split(`field=${diagnostic.fieldPath}`).length - 1, 1);
        assert.equal(
          stderr.split(getCliDiagnosticContext(diagnostic)!.remediation![0]!).length - 1,
          1,
        );
      }
      if (json) assert.equal(events[0]!.text, `${JSON.stringify(installed, undefined, 2)}\n`);
      else assert.match(stderr, /⚠ warning/u);
    }
    assert.ok(f.connects() > 0);
  });

  it('should activate and scan assignments alongside independent reviews', async () => {
    const f = fixture();
    f.value.github.notifications.issueAssignment!.feedback = { inherit: true, allowed: [] };
    f.value.github.notifications.reviewRequest = {
      paused: false,
      allowed: [{ login: 'operator', nodeId: 'U_operator' }],
    };
    const contribution = f.service.contribution();
    const context = { manifest: f.value, workspaceDir: root, runtime: 'openclaw' as const };
    const diagnostics = contribution.validate!(context)?.diagnostics;
    assert.deepEqual(diagnostics ?? [], []);
    assert.equal((await f.service.inspect(f.value, root)).code, 'intake-activation-required');
    assert.equal(f.connects(), 0);
    const result = await contribution.reconcile!(context);
    assert.equal(result.outcomes[0]?.code, 'intake-activated');
    assert.deepEqual(result.warnings ?? [], []);
    const findings = await contribution.inspect!(context);
    assert.ok(findings.some(({ code, status }) => code === 'intake-ready' && status === 'healthy'));
    const warnings = findings.filter(({ status }) => status === 'warning');
    assert.deepEqual(warnings, []);
    assert.ok(!findings.some(({ status }) => status === 'blocked'));
    f.provider.events.push(...intakeFixture().events);
    f.setNow(baseline + 120000);
    const digest = assignmentIntakePolicy(f.value, 'openclaw')!.digest;
    assert.equal((await f.service.run(f.value, root, 'check', digest)).changed, true);
    assert.equal((await f.service.run(f.value, root, 'scan', digest)).admitted, 0);
    assert.equal((await f.service.inspect(f.value, root)).records.length, 1);
    assert.ok(openclawIntakeJobs(f.value).some((job) => job.id === 'github-review-request'));
    assert.equal((await contribution.reconcile!(context)).outcomes[0]?.code, 'intake-retained');
  });

  it('should share the Codex policy contract and isolate runtime identity and V1 files', async () => {
    const f = fixture();
    assert.equal(
      assignmentIntakePolicy(f.value, 'openclaw')!.digest,
      codexIntakePolicy(f.value)!.digest,
    );
    const { store } = await f.service.select(f.value, root);
    const codex = intakeLocation({
      root: join(root, 'v2'),
      namespace: root,
      runtime: 'codex',
      workspaceDir: root,
      agentId: 'receiver',
    });
    assert.notEqual(store.location.scope, codex.scope);
    await writeFile(join(root, 'v1-state.json'), 'untouched');
    await f.service.run(f.value, root, 'activate');
    assert.equal(await readFile(join(root, 'v1-state.json'), 'utf8'), 'untouched');
    assert.equal((await store.read())!.records.length, 0);
  });
  it('should checkpoint discovery once and retain only admission evidence', async () => {
    const f = fixture();
    const digest = assignmentIntakePolicy(f.value, 'openclaw')!.digest;
    const { store } = await f.service.select(f.value, root);
    assert.equal((await f.service.inspect(f.value, root)).code, 'intake-activation-required');
    assert.equal(f.connects(), 0);
    await assert.rejects(f.service.run(f.value, root, 'check', digest), {
      code: 'intake-activation-required',
    });
    assert.equal(await store.read(), undefined);
    await f.service.run(f.value, root, 'activate');
    f.provider.events.push(...intakeFixture().events);
    f.setNow(baseline + 120000);
    const before = JSON.stringify(await store.read());
    assert.equal((await f.service.run(f.value, root, 'check', digest)).changed, true);
    assert.notEqual(JSON.stringify(await store.read()), before);
    assert.equal((await f.service.run(f.value, root, 'scan', digest)).admitted, 0);
    assert.equal((await f.service.run(f.value, root, 'scan', digest)).admitted, 0);
    assert.equal((await f.service.run(f.value, root, 'check', digest)).changed, false);
    const state = (await store.read())!;
    assert.equal(state.baselineAt, baseline);
    assert.equal(state.records.length, 1);
    assert.equal(state.records[0]!.status, 'admitted');
    assert.equal(state.records[0]!.requiresRevalidation, true);
    for (const key of ['session', 'sessionKey', 'assessment', 'workflow', 'issueStatus'])
      assert.equal(key in state.records[0]!, false);
    const context = { manifest: f.value, workspaceDir: root } as never;
    assert.equal(
      (await f.service.contribution().reconcile!(context)).outcomes[0]!.status,
      'unchanged',
    );
    assert.equal((await store.read())!.baselineAt, baseline);
    f.value.github!.notifications!.issueAssignment!.feedback = { inherit: true, allowed: [] };
    assert.equal((await f.service.run(f.value, root, 'scan', digest)).status, 'ready');
    await f.service.contribution().reconcile!(context);
    assert.equal((await store.read())!.baselineAt, baseline);
    assert.equal((await store.read())!.records.length, 1);
  });
  it('should fail closed before credentials on disabled or stale policy and changed workspace authority', async () => {
    const f = fixture();
    const digest = assignmentIntakePolicy(f.value, 'openclaw')!.digest;
    await assert.rejects(f.service.run(f.value, root, 'scan', digest, AbortSignal.abort()), {
      name: 'AbortError',
    });
    await assert.rejects(f.service.run(f.value, root, 'scan', '0'.repeat(64)), {
      code: 'intake-activation-required',
    });
    f.loaded.scope.workspaceDir = '/tmp';
    await assert.rejects(f.service.run(f.value, root, 'scan', digest), {
      code: 'intake-workspace-binding-changed',
    });
    f.value.github!.notifications!.runtimes = ['codex'];
    await assert.rejects(f.service.run(f.value, root, 'scan', digest), {
      code: 'intake-policy-disabled',
    });
    assert.equal(f.connects(), 0);
  });
  it('should persist failed discovery and recover without resetting its baseline', async () => {
    const f = fixture();
    await f.service.run(f.value, root, 'activate');
    const digest = assignmentIntakePolicy(f.value, 'openclaw')!.digest;
    const discover = f.provider.client.discoverAssigned;
    f.provider.client.discoverAssigned = async () => {
      throw Error('provider secret');
    };
    const { store } = await f.service.select(f.value, root);
    const before = JSON.stringify(await store.read());
    const preview = await f.service.run(f.value, root, 'check', digest);
    assert.equal(preview.changed, true);
    assert.equal(preview.code, 'intake-provider-unavailable');
    assert.equal(JSON.stringify(preview).includes('secret'), false);
    assert.notEqual(JSON.stringify(await store.read()), before);
    await f.service.run(f.value, root, 'scan', digest);
    assert.equal((await f.service.run(f.value, root, 'check', digest)).changed, false);
    f.setNow(baseline + 300001);
    f.provider.client.discoverAssigned = discover;
    assert.equal((await f.service.run(f.value, root, 'check', digest)).recovered, true);
    assert.equal((await store.read())!.blocker, undefined);
    await f.service.run(f.value, root, 'scan', digest);
    assert.equal((await store.read())!.blocker, undefined);
  });
  it('should reject the wrong receiving identity without admitting anything', async () => {
    const f = fixture();
    f.provider.client = {
      ...f.provider.client,
      identity: { login: 'other', nodeId: 'U_other', type: 'User' },
    };
    await assert.rejects(f.service.run(f.value, root, 'activate'), {
      code: 'intake-github-identity-mismatch',
    });
    const { store } = await f.service.select(f.value, root);
    assert.equal(await store.read(), undefined);
  });
  it('should derive only the enabled OpenClaw job and preserve its desired trigger on every reconciliation', () => {
    const value = manifest();
    value.models.default = { model: 'openai/gpt-6-astra', effort: 'medium' };
    const [job] = openclawIntakeJobs(value);
    assert.ok(job);
    assert.equal(value.automations, undefined);
    assert.equal(job.schedule.kind, 'every');
    assert.equal(automationThreadSelection(job, 'openclaw')!.group, 'AGENT SYSTEM');
    assert.equal(job.overrides.openclaw!.model, value.models.low.model);
    assert.equal(job.overrides.openclaw!.effort, value.models.low.effort);
    const fallback = { ...value, models: { default: value.models.default } };
    assert.equal(
      openclawIntakeJobs(fallback)[0]!.overrides.openclaw!.model,
      value.models.default.model,
    );
    const desired = projectAutomation(job, { anchorMs: baseline, marker: 'owned' } as never, {
      agentId: 'receiver',
      workspaceDir: root,
      command: [],
      environment: {},
      timezone: 'UTC',
    });
    const current = {
      ...desired,
      id: 'native',
      configRevision: '1',
      state: {},
    } as NativeAutomation;
    assert.equal(desired.name, 'AGENT SYSTEM: github-issue-assignment');
    assert.deepEqual(desired.payload.toolsAllow, ['*']);
    const restricted = {
      ...current,
      payload: { ...current.payload, toolsAllow: ['agent_system_intake'] },
    } as NativeAutomation;
    const restored = automationPatch(restricted, desired);
    assert.deepEqual((restored.payload as Record<string, unknown>).toolsAllow, ['*']);
    assert.deepEqual(automationPatch(current, desired), {});
    const changed = { ...desired, trigger: { script: 'changed' } };
    assert.deepEqual(automationPatch(current, changed), { trigger: { script: 'changed' } });
    const removed = { ...desired };
    delete removed.trigger;
    assert.deepEqual(automationPatch(current, removed), { trigger: null });
    value.github!.notifications!.runtimes = ['codex'];
    assert.equal(openclawIntakeJobs(value).length, 0);
    value.github!.notifications!.runtimes = ['openclaw'];
    value.github!.notifications!.issueAssignment!.paused = true;
    assert.equal(openclawIntakeJobs(value)[0]!.enabled, false);
    value.automations = [job];
    assert.throws(() => openclawIntakeJobs(value), { code: 'intake-automation-id-reserved' });
  });
  it('should observe automation readiness before provider access and suppress acknowledged blockers', async () => {
    const f = fixture();
    await f.service.run(f.value, root, 'activate');
    let inspections = 0;
    f.service.dependencies.readiness = async () => {
      inspections++;
      return 'intake-automation-update-required';
    };
    const before = f.connects();
    const result = await f.service.run(
      f.value,
      root,
      'check',
      (await f.service.select(f.value, root)).selected!.digest,
    );
    assert.equal(result.status, 'blocked');
    assert.equal(result.code, 'intake-automation-update-required');
    assert.equal(inspections, 1);
    assert.equal(f.connects(), before);
    const failure = new Error('scheduler connection failed');
    const failures: unknown[] = [];
    f.service.dependencies.readiness = async () => {
      throw failure;
    };
    f.service.dependencies.readinessFailure = (error) => failures.push(error);
    assert.equal(
      await f.service.readiness(f.value, '/workspace'),
      'automation-observation-unavailable',
    );
    assert.deepEqual(failures, [failure]);
    assert.equal(f.connects(), before);
    const script = openclawIntakeJobs(f.value)[0]!.internalOpenClaw!.trigger.script;
    let output: { fire: boolean } | undefined;
    await runInNewContext(`(async()=>{${script}})()`, {
      agent_system_intake: async () => result,
      agent_system_dispatch: async () => ({ status: 'ready', changed: false }),
      json: (value: { fire: boolean }) => {
        output = value;
      },
    });
    assert.equal(output!.fire, false);
  });

  it('should keep the trigger quiet for empty scans and wake on changes or failed conditions', async () => {
    const script = openclawIntakeJobs(manifest())[0]!.internalOpenClaw!.trigger.script;
    for (const changed of [false, true]) {
      let output: { fire: boolean } | undefined;
      await runInNewContext(`(async()=>{${script}})()`, {
        agent_system_dispatch: async (args: unknown) => {
          assert.equal((args as { action: string }).action, 'check');
          return {
            content: [{ type: 'text', text: JSON.stringify({ status: 'ready', changed }) }],
          };
        },
        json: (value: { fire: boolean }) => {
          output = value;
        },
      });
      assert.equal(output!.fire, changed);
    }
    let invalid: { fire: boolean } | undefined;
    await runInNewContext(`(async()=>{${script}})()`, {
      agent_system_intake: async () => ({}),
      json: (value: { fire: boolean }) => {
        invalid = value;
      },
    });
    assert.equal(invalid!.fire, true);
    let output: unknown;
    await runInNewContext(`(async()=>{${script}})()`, {
      agent_system_intake: async () => {
        throw Error('secret transport diagnostic');
      },
      json: (value: unknown) => {
        output = value;
      },
    });
    assert.equal((output as { fire: boolean }).fire, true);
    assert.equal(JSON.stringify(output).includes('secret'), false);
  });
  it('should pass native structured results to the scheduled quiet condition', async () => {
    const f = fixture();
    await f.service.run(f.value, root, 'activate');
    let factory: Parameters<OpenClawPluginApi['registerTool']>[0] | undefined;
    createIntakeTool(f.service, f.manifests).registerTools(
      {
        registerTool(value) {
          factory = value;
        },
      },
      {} as never,
    );
    if (!factory || typeof factory !== 'object' || !('create' in factory))
      throw Error('missing factory');
    const descriptor = factory;
    const build = (workspaceDir: string) =>
      descriptor.create({ agentId: 'receiver', workspaceDir, assertInvocationCurrent() {} });
    const tool = await build(root);
    assert.ok(tool && !Array.isArray(tool));
    const script = openclawIntakeJobs(f.value)[0]!.internalOpenClaw!.trigger.script;
    const { store } = await f.service.select(f.value, root);
    for (const changed of [false, true]) {
      if (changed) {
        f.provider.events.push(...intakeFixture().events);
        f.setNow(baseline + 120000);
      }
      let output: { fire: boolean; state: { status: string } } | undefined;
      await runInNewContext(`(async()=>{${script}})()`, {
        agent_system_dispatch: async (args: unknown) => {
          assert.equal((args as { action: string }).action, 'check');
          const result = await tool.execute('condition', {
            action: 'check',
          });
          assert.deepEqual(
            result.details,
            JSON.parse((result.content[0] as { text: string }).text),
          );
          return result.details;
        },
        json: (value: typeof output) => {
          output = value;
        },
      });
      assert.equal(output!.fire, changed);
      assert.equal(output!.state.status, 'ready');
      assert.equal((await store.read())!.records.length, changed ? 1 : 0);
    }
  });
  it('should retain the failed check stage and safe diagnostic without exposing raw errors', async () => {
    const script = openclawIntakeJobs(manifest())[0]!.internalOpenClaw!.trigger.script;
    const cases = [
      {
        stage: 'dispatch',
        error: new Error('dispatch-native-caller-unavailable'),
        code: 'dispatch-native-caller-unavailable',
      },
      {
        stage: 'dispatch',
        error: new Error('private transport detail'),
        code: 'dispatch-condition-failed',
      },
      {
        stage: 'dispatch',
        error: { code: 'private-credential-value' },
        code: 'dispatch-condition-failed',
      },
    ];
    for (const sample of cases) {
      let output:
        | {
            fire: boolean;
            message?: string;
            state: { status: string; stage: string; code: string };
          }
        | undefined;
      await runInNewContext(`(async()=>{${script}})()`, {
        agent_system_intake: async () => {
          if (sample.stage === 'intake') throw sample.error;
          return { status: 'ready', changed: false };
        },
        agent_system_dispatch: async () => {
          throw sample.error;
        },
        json: (value: typeof output) => {
          output = value;
        },
      });
      assert.equal(output!.fire, true);
      assert.equal(output!.state.status, 'failed');
      assert.equal(output!.state.stage, sample.stage);
      assert.equal(output!.state.code, sample.code);
      assert.match(output!.message ?? '', /❌ SCAN BLOCKED/);
      assert.equal(JSON.stringify(output).includes('private'), false);
    }
  });
  it('should inspect and wait through public commands using the native durable baseline', async () => {
    const f = fixture();
    await f.service.run(f.value, root, 'activate');
    const connections = f.connects();
    const nativeService = new OpenClawNotifications({
      root: join(root, 'dispatch'),
      intake: f.service,
      async scanSelected() {
        throw Error('read-only commands must not scan');
      },
      async inspectRun() {
        return 'pending' as const;
      },
      async requestRun(): Promise<never> {
        throw Error('read-only commands must not queue');
      },
    });
    const stdout: string[] = [];
    const options = {
      nativeService,
      json: true,
      workspaceDir: root,
      manifestService: { ...f.manifests, loadForCommandDirectory: async () => f.loaded },

      output: {
        writeStdout: (text: string) => stdout.push(text),
        writeStderr: (text: string) => {
          throw Error(text);
        },
      },
      setExitCode: (code: number) => assert.equal(code, 0),
    };
    await notificationStatus(options);
    assert.equal(JSON.parse(stdout.pop()!).baseline.status, 'ready');
    await notificationWait({ ...options, target: 'baseline-ready', refresh: false });
    assert.equal(JSON.parse(stdout.pop()!).status, 'completed');
    assert.equal(f.connects(), connections);
    assert.deepEqual((await f.service.inspect(f.value, root)).records, []);
  });
  it('should bind the tool to the native agent and reject caller-selected identities or activation', async () => {
    const f = fixture();
    let factory: Parameters<OpenClawPluginApi['registerTool']>[0] | undefined;
    createIntakeTool(f.service, f.manifests).registerTools(
      {
        registerTool(value) {
          factory = value;
        },
      },
      {} as never,
    );
    if (!factory || typeof factory !== 'object' || !('create' in factory))
      throw Error('missing factory');
    const descriptor = factory;
    const build = (workspaceDir: string) =>
      descriptor.create({ agentId: 'receiver', workspaceDir, assertInvocationCurrent() {} });
    const tool = await build(root);
    assert.ok(tool && !Array.isArray(tool));
    for (const request of [
      { action: 'activate' },
      { action: 'inspect', agentId: 'other' },
      { action: 'scan', policyDigest: 'invalid' },
      { action: 'scan', policyDigest: assignmentIntakePolicy(f.value, 'openclaw')!.digest },
    ]) {
      await assert.rejects(tool.execute('call', request), { code: 'intake-request-invalid' });
    }
    const blocked = await tool.execute('call', { action: 'scan' });
    const details = JSON.parse((blocked.content[0] as { text: string }).text);
    assert.deepEqual(blocked.details, details);
    assert.equal(details.status, 'blocked');
    assert.equal(details.code, 'intake-activation-required');
    assert.match(details.notice.message, /❌ SCAN BLOCKED/);
    await tool.execute('call', { action: 'inspect' });
    const wrong = await build('/tmp');
    assert.ok(wrong && !Array.isArray(wrong));
    await assert.rejects(wrong.execute('call', { action: 'inspect' }), /bind the active/);
    assert.equal(f.connects(), 0);
  });
  it('should bind native scheduled pickup without host run-context storage and revoke it on run end', async () => {
    const f = fixture();
    const controller = new AbortController();
    const context = {
      agentId: 'receiver',
      sessionKey: 'pickup',
      sessionId: 'session',
      runId: 'run',
      jobId: 'native-job',
      trigger: 'cron',
      workspaceDir: root,
      toolCallId: 'call',
      abortSignal: controller.signal,
    };
    type Hook = (event: Record<string, unknown>, caller: typeof context) => unknown;
    const hooks = new Map<string, Hook[]>();
    const api = {
      on: ((name: string, hook: Hook) => {
        hooks.set(name, [...(hooks.get(name) ?? []), hook]);
      }) as OpenClawPluginApi['on'],
    };
    const invoke = async (name: string, event: Record<string, unknown>, caller = context) => {
      for (const hook of hooks.get(name) ?? []) {
        const result = await hook(event, caller);
        if (result) return result as { block?: boolean; blockReason?: string };
      }
    };
    const authority = new AutomationLifecycleAuthority();
    registerAutomationLifecycleHooks(api, authority);
    let factory: Parameters<OpenClawPluginApi['registerTool']>[0] | undefined;
    let calls = 0;
    f.service.pickup = async (_manifest, _workspace, _input, _timezone, occurrence) => {
      await occurrence!.assertCurrent();
      assert.equal(occurrence!.nativeId, 'native-job');
      calls++;
      return { status: 'idle', allowances: [], changed: false, response: '', instructions: '' };
    };
    createIntakeTool(
      f.service,
      f.manifests,
      async (caller) => {
        const admitted = authority.resolve(caller);
        if (!admitted) throw new AutomationError('automation-run-context-missing');
        return {
          nativeId: admitted.run.jobId,
          async assertCurrent() {
            admitted.assertCurrent();
          },
        };
      },
      api,
    ).registerTools(
      {
        registerTool(value) {
          factory = value;
        },
      },
      {} as never,
    );
    if (!factory || typeof factory !== 'object' || !('create' in factory))
      throw Error('missing factory');
    const tool = factory.create({ ...context, assertInvocationCurrent() {} });
    assert.ok(tool && !Array.isArray(tool));
    const event = {
      toolName: 'agent_system_intake',
      toolCallId: 'call',
      runId: 'run',
      params: { action: 'pickup' },
    };
    assert.equal((await invoke('before_tool_call', event))?.block, true);
    await invoke('before_agent_reply', {}, context);
    assert.equal(await invoke('before_tool_call', event), undefined);
    await tool.execute('call', event.params, controller.signal);
    const successfulPickup = f.service.pickup;
    f.service.pickup = async () => {
      throw new IssuePickupFailure(new Error('issue-pickup-enrollment-changed'));
    };
    assert.equal(await invoke('before_tool_call', event), undefined);
    const failure = await tool.execute('call', event.params, controller.signal);
    const details = failure.details as { status: string; code: string; response: string };
    assert.equal(details.status, 'error');
    assert.equal(details.code, 'issue-pickup-enrollment-changed');
    assert.match(details.response, /❌.*ISSUE PICKUP/);
    f.service.pickup = successfulPickup;
    assert.equal(await invoke('before_tool_call', event, { ...context, runId: '' }), undefined);
    await tool.execute('call', event.params, controller.signal);
    assert.match(
      (await invoke('before_tool_call', { ...event, runId: 'conflict' }))!.blockReason!,
      /run-id-mismatch/,
    );
    assert.equal(
      (
        await invoke(
          'before_tool_call',
          { ...event, runId: 'interactive' },
          { ...context, runId: 'interactive' },
        )
      )?.block,
      true,
    );
    await invoke('before_tool_call', event);
    await invoke('agent_end', {}, context);
    await assert.rejects(tool.execute('call', event.params, controller.signal));
    assert.equal((await invoke('before_tool_call', event))?.block, true);
    assert.equal(calls, 2);
  });

  it('should consume pickup authority once for the exact native call and reject expired or generic calls', async () => {
    const f = fixture();
    type Context = {
      agentId: string;
      sessionKey: string;
      sessionId: string;
      runId: string;
      toolCallId: string;
    };
    const context: Context = {
      agentId: 'receiver',
      sessionKey: 'pickup',
      sessionId: 'session',
      runId: 'run',
      toolCallId: 'call',
    };
    const hooks = new Map<
      string,
      (
        event: { toolName: string; params: object; toolCallId: string },
        context: Context,
      ) => Promise<{ block?: boolean; blockReason?: string } | void>
    >();
    let factory: Parameters<OpenClawPluginApi['registerTool']>[0] | undefined;
    let current = true;
    let failure: Error | undefined;
    let calls = 0;
    const assertCurrent = async () => {
      if (failure) throw failure;
      if (!current) throw Error('expired');
    };
    const path = ['candidates'];
    const digest = 'a'.repeat(64);
    f.service.pickup = async (_manifest, _workspace, input, _timezone, occurrence) => {
      await occurrence!.assertCurrent();
      calls++;
      if (input.material) {
        assert.equal(input.material.digest, digest);
        return {
          status: 'material',
          id: 'scan',
          response: '',
          instructions: '',
          materialPage: { path, digest, length: 2, offset: input.material.offset, text: 'x' },
        };
      }
      return {
        status: 'selection-required',
        id: 'scan',
        response: '',
        instructions: '',
        contextMaterials: {
          version: 1,
          instruction: '',
          aliases: [],
          fields: [
            {
              path,
              digest,
              length: 2,
              request: { action: 'pickup', material: { path, digest, offset: 0 } },
            },
          ],
        },
      };
    };
    createIntakeTool(
      f.service,
      f.manifests,
      async () => {
        await assertCurrent();
        return { nativeId: 'pickup-job', assertCurrent };
      },
      {
        on: ((name: string, hook: never) => {
          hooks.set(name, hook);
        }) as OpenClawPluginApi['on'],
      },
    ).registerTools(
      {
        registerTool(value) {
          factory = value;
        },
      },
      {} as never,
    );
    if (!factory || typeof factory !== 'object' || !('create' in factory))
      throw Error('missing factory');
    const tool = factory.create({ ...context, workspaceDir: root, assertInvocationCurrent() {} });
    assert.ok(tool && !Array.isArray(tool));
    const event = {
      toolName: 'agent_system_intake',
      toolCallId: 'call',
      params: { action: 'pickup' },
    };
    const hook = hooks.get('before_tool_call')!;
    await assert.rejects(tool.execute('call', event.params), /tool-call-authorization-missing/);
    assert.equal(await hook(event, context), undefined);
    await assert.rejects(
      tool.execute('different-call', event.params),
      /tool-call-authorization-missing/,
    );
    await tool.execute('call', event.params);
    // No chat history is available to this tool registration.
    for (const offset of [0, 1]) {
      const page = { action: 'pickup', material: { path, offset } };
      await hook({ ...event, params: page }, context);
      const result = await tool.execute('call', page);
      assert.equal((result.details as { status: string }).status, 'material');
    }
    const page = { action: 'pickup', material: { path, offset: 0 } };
    await hook({ ...event, params: page }, { ...context, runId: 'next-run' });
    await assert.rejects(tool.execute('call', page), /material-native-response-unavailable/);
    await assert.rejects(tool.execute('call', event.params), /tool-call-authorization-missing/);
    await hook(event, context);
    current = false;
    await assert.rejects(tool.execute('call', event.params), /expired/);
    assert.equal((await hook(event, context))?.block, true);
    current = true;
    await hook(event, context);
    await hooks.get('after_tool_call')!(event, context);
    await assert.rejects(tool.execute('call', event.params), /tool-call-authorization-missing/);
    assert.equal(calls, 3);
    assert.match((await hook(event, { ...context, runId: '' }))!.blockReason!, /run-id-missing/);
    for (const component of ['agent-storage', 'agent-system-storage']) {
      const code = component + '-migrations-pending';
      failure = new AgentSystemLifecycleError(component, code, 'private database path');
      const update = await hook(event, context);
      assert.equal(update?.block, true);
      assert.match(update.blockReason!, /✨ UPDATE REQUIRED[\s\S]*Issue pickup/);
      assert.ok(update.blockReason!.includes(code));
      assert.doesNotMatch(update.blockReason!, /private database path|SCAN BLOCKED/);
      await assert.rejects(tool.execute('call', event.params), /tool-call-authorization-missing/);
    }
    failure = new AutomationError('automation-lifecycle-drift');
    assert.match((await hook(event, context))!.blockReason!, /automation-lifecycle-drift/);
    failure = new Error('private filesystem and credential details');
    const denied = (await hook(event, context))!.blockReason!;
    assert.match(denied, /automation-authority-unavailable/);
    assert.equal(denied.includes('private'), false);
  });
});
