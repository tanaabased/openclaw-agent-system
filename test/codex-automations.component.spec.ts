import { codexAutomationDefinition } from '../agent/automations/codex-automation-plan.ts';
import {
  readCodexAutomationSnapshot,
  type CodexAutomationDependencies,
} from '../agent/automations/codex-automation-snapshot.ts';
import { automationThreadSelection } from '../agent/automations/automation-thread-selection.ts';
import { withRegistrationThread } from '../agent/storage/automation-backend.ts';
import { scheduleHeader, scheduleHeaderRow } from '../agent/storage/automation-rows.ts';
import type { AgentRows } from '../agent/storage/workflow-records.ts';
import { codexInstanceStore } from '../agent/tasks/dispatch/codex-assignment-claims.ts';
import { bindSqliteInstallation } from '../agent/storage/agent-database.ts';
import { codexPickupStore } from '../agent/storage/codex-storage.ts';
import { DatabaseSync } from 'node:sqlite';
import sqliteAgentFixture from './sqlite-agent-fixture.ts';
import selectionFixture from './issue-pickup-selection-fixture.ts';
import checkCodexActivationIsolation from './codex-activation-fixture.ts';
import assert from 'node:assert/strict';
import {
  appendFile,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { parse, stringify } from 'smol-toml';

import { automationHash } from '../agent/automation-hash.ts';
import { AutomationError } from '../agent/automations/automation-errors.ts';
import type {
  AutomationThread,
  AutomationThreadAdapter,
} from '../agent/automations/automation-threads.ts';
import {
  acknowledgeCodexAutomation,
  replaceCodexNotificationCoordinator,
  codexNotificationResetAutomation,
  codexNotificationResetPickupAutomation,
  cancelCodexAutomation,
  inspectCodexAutomations,
  listCodexAutomations,
  codexAutomationRunGap,
  prepareCodexAutomation,
  reconcileCodexAutomationRetirements,
  syncCodexAutomationThreads,
} from '../agent/automations/codex-automations.ts';
import {
  inspectCodexPickupActivation,
  inspectCodexReviewActivation,
} from '../agent/automations/codex-automation-activation.ts';
import codexAutomationSchedule from '../agent/automations/codex-automation-schedule.ts';
import {
  parseSavedAutomation,
  parseAutomationReceipt,
  readCodexAutomations,
  type NativeAutomation,
  type SavedAutomation,
} from '../agent/automations/codex-automation-state.ts';
import {
  bindCodexWorkspace,
  inspectCodexWorkspaceBinding,
} from '../agent/identity/codex-workspace-binding.ts';
import { intakeFixture } from './github-intake-fixture.ts';
import { prepareCodexPickupEnrollment, inspectCodexIntake } from '../agent/codex-intake.ts';
import normalizeAutomationSchedule from '../manifest/automation-schedule.ts';
import { inspectCodexSetup, installCodexSetup } from '../agent/lifecycle/codex-setup.ts';

const capture = (name: string) =>
  readFile(resolve('fixtures', `codex-automation-${name}.approved.txt`), 'utf8');
const rejectsCode = (code: string) => (error: unknown) =>
  !!error && typeof error === 'object' && 'code' in error && error.code === code;

describe('agent/codex-automation-native-contract', () => {
  it('should preserve the reviewed native timezone and schedule edits through saved-state parsing', async () => {
    const captured = JSON.parse(await capture('timezone'));
    const id = 'agent-system-424-timezone-fixture';
    const unrelated = parseSavedAutomation(captured.unrelatedEdit, id);
    const updated = parseSavedAutomation(captured.scheduleEdit, id);
    assert.equal(unrelated.definition.status, 'PAUSED');
    assert.equal(updated.definition.status, 'PAUSED');
    assert.equal(
      unrelated.definition.rrule,
      'DTSTART;TZID=America/New_York:20261024T080000\nRRULE:FREQ=DAILY;BYHOUR=8;BYMINUTE=0;BYSECOND=0',
    );
    assert.equal(
      updated.definition.rrule,
      unrelated.definition.rrule.replace('BYHOUR=8', 'BYHOUR=9'),
    );
  });
  it('should consume the reviewed scheduled execution capture through native parsers', async () => {
    const recorded = JSON.parse(await capture('execution'));
    const id = parseAutomationReceipt(recorded.create.response, 'create');
    const active = parseSavedAutomation(recorded.create.saved, id);
    assert.equal(active.definition.status, 'ACTIVE');
    assert.equal(active.definition.rrule, 'FREQ=MINUTELY;INTERVAL=1');
    const expected = { ...recorded.create.request };
    delete expected.mode;
    assert.deepEqual(active.definition, expected);
    assert.deepEqual(active.cwds, ['/workspace/fixture']);
    assert.equal(recorded.unchangedSync.status, 'aligned');
    assert.deepEqual(recorded.unchangedSync.actions, []);
    assert.equal(parseAutomationReceipt(recorded.pause.response, 'update'), id);
    assert.equal(parseSavedAutomation(recorded.pause.saved, id).definition.status, 'PAUSED');
    const thread = JSON.parse(recorded.scheduledOccurrence.content[0].text);
    assert.equal(thread.thread.cwd, '/workspace/fixture');
    assert.equal(thread.turns[0].status, 'completed');
    assert.equal(recorded.sideEffect.bytes, 'scheduled-197-proof');
    assert.equal(recorded.runGap.code, 'automation-run-now-unsupported');
    assert.equal(recorded.historyGap.code, 'automation-history-unavailable');
    assert.equal(recorded.cleanup.testDefinitionRemoved, true);
  });

  it('should parse recorded project and heartbeat settings without losing target or notification fields', async () => {
    const project = parseSavedAutomation(
      await capture('project'),
      'agent-system-196-paused-fixture',
    );
    assert.equal(project.definition.kind, 'cron');
    if (project.definition.kind !== 'cron') throw new Error('expected cron');
    assert.equal(project.definition.projectId, 'fixture-project');
    assert.deepEqual(project.cwds, ['/workspace/fixture']);
    assert.equal(project.definition.notificationPolicy, 'failed_runs_only');
    const heartbeat = parseSavedAutomation(
      await capture('heartbeat'),
      'agent-system-196-paused-heartbeat-fixture',
    );
    assert.equal(heartbeat.definition.kind, 'heartbeat');
    if (heartbeat.definition.kind !== 'heartbeat') throw new Error('expected heartbeat');
    assert.equal(heartbeat.definition.targetThreadId, 'fixture-thread');
  });

  it('should accept native prompt fingerprints without changing verified automation settings', async () => {
    for (const kind of ['project', 'heartbeat'] as const) {
      const contents = await capture(kind);
      const native = parse(contents);
      const id = native.id as string;
      const expected = parseSavedAutomation(contents, id);
      native.model_prompt_sha256 = 'a'.repeat(64);
      native.native_display_metadata = { revision: 2 };
      assert.deepEqual(parseSavedAutomation(stringify(native), id), expected);
      native.prompt = 'Changed native prompt';
      assert.notDeepEqual(
        parseSavedAutomation(stringify(native), id).definition,
        expected.definition,
      );
      native.prompt = 123;
      assert.throws(
        () => parseSavedAutomation(stringify(native), id),
        rejectsCode('automation-saved-schema-unsupported'),
      );
    }
  });

  it('should require structured native receipts rather than rendered view cards', async () => {
    const native = JSON.parse(await capture('native'));
    assert.equal(
      parseAutomationReceipt(native.create.response, 'create'),
      'agent-system-196-paused-fixture',
    );
    assert.equal(
      parseAutomationReceipt(native.update.response, 'update'),
      'agent-system-196-paused-fixture',
    );
    assert.throws(
      () => parseAutomationReceipt(native.view.response, 'create'),
      rejectsCode('automation-native-receipt-missing'),
    );
    // constructed failure and ambiguity cases retain the recorded response envelope.
    assert.throws(
      () => parseAutomationReceipt({ ...native.create.response, isError: true }, 'create'),
      rejectsCode('automation-native-write-failed'),
    );
    assert.throws(() =>
      parseAutomationReceipt(
        { content: [...native.create.response.content, ...native.create.response.content] },
        'create',
      ),
    );
  });

  it('should reject unsupported versions, malformed owned fields, malformed toml and mismatched ids', async () => {
    const recorded = await capture('project');
    for (const contents of [
      recorded.replace('version = 1', 'version = 2'),
      recorded.replace('status = "PAUSED"', 'status = "UNKNOWN"'),
      recorded.slice(0, 23),
    ]) {
      assert.throws(() => parseSavedAutomation(contents, 'agent-system-196-paused-fixture'));
    }
    assert.throws(() => parseSavedAutomation(recorded, 'another-id'));
  });

  it('should compile recurring declarations to the captured native requests', async () => {
    const native = JSON.parse(await capture('native'));
    const schedules = JSON.parse(await capture('schedules'));
    const cases = [
      ['0 9 * * *', native.create.request.rrule],
      [{ cron: '0 9 * * *' }, native.create.request.rrule],
      [{ cron: '0 9 * * *', timezone: null }, native.create.request.rrule],
      ['0 9 * * 1-5', schedules[0].request.rrule],
      ['0 9 1 * *', schedules[1].request.rrule],
      ['every 15 minutes', schedules[2].request.rrule],
    ];
    for (const [input, expected] of cases)
      assert.equal(codexAutomationSchedule(normalizeAutomationSchedule(input)), expected);
    for (const input of ['in 1 hour', 'every 1 second', '0 9 1 * 1', '0 9 * 1 *']) {
      assert.throws(() => codexAutomationSchedule(normalizeAutomationSchedule(input)));
    }
  });
});

describe('agent/codex-automations', () => {
  let storage: Awaited<ReturnType<typeof sqliteAgentFixture>>;
  let root: string, workspace: string, pluginData: string, codexHome: string;
  let projects: object;
  let nativeInventory: {
    schemaVersion: number;
    unavailableHosts: string[];
    unavailableSources: string[];
    sections: Array<{ sectionId: string; name: string; itemKeys: string[] }>;
  };
  const job = (extra = '') =>
    `  - id: review\n    schedule: every 1 hour\n    prompt: Review this workspace.\n${extra}`;
  const deps = () => ({ codexHome });
  const inputs = () => ({ projects, nativeInventory });
  function applySidebar(effect: unknown) {
    const action = effect as {
      status: string;
      request?: {
        tool: string;
        arguments: { name?: string; sectionId?: string; threadId?: string };
      };
    };
    if (action.status !== 'native-action') return false;
    if (action.request?.tool === 'create_sidebar_section') {
      nativeInventory.sections.push({
        sectionId: `section-${nativeInventory.sections.length}`,
        name: action.request.arguments.name!,
        itemKeys: [],
      });
      return true;
    }
    if (action.request?.tool === 'move_thread_to_sidebar_section') {
      const key = `codex:thread:local:${action.request.arguments.threadId}`;
      for (const section of nativeInventory.sections)
        section.itemKeys = section.itemKeys.filter((item) => item !== key);
      nativeInventory.sections
        .find(({ sectionId }) => sectionId === action.request!.arguments.sectionId)!
        .itemKeys.push(key);
      return true;
    }
    return false;
  }
  async function syncThreads(dependencies: CodexAutomationDependencies) {
    for (let i = 0; i < 6; i++) {
      const plan = await inspectCodexAutomations(pluginData, inputs(), dependencies);
      const effect = await syncCodexAutomationThreads(
        pluginData,
        plan.digest,
        inputs(),
        dependencies,
      );
      if (effect.status === 'verified') return effect;
      assert.ok(applySidebar(effect), JSON.stringify(effect));
    }
    assert.fail('sidebar placement did not converge');
  }
  async function replaceCoordinator(
    before: SavedAutomation,
    dependencies: CodexAutomationDependencies,
    jobId?: string,
  ) {
    for (let i = 0; i < 6; i++) {
      const effect = await replaceCodexNotificationCoordinator(
        pluginData,
        before,
        dependencies,
        inputs(),
        jobId,
      );
      if (!applySidebar(effect)) return effect;
    }
    throw new Error('sidebar placement did not converge');
  }
  const inspect = () => inspectCodexAutomations(pluginData, inputs(), deps());
  async function ownership() {
    const { ledger, writeLedger } = await readCodexAutomationSnapshot(pluginData, deps());
    return { ledger, bytes: JSON.stringify(ledger), writeLedger };
  }
  async function seedHeader(scope: string, value: unknown, agent = storage.agent) {
    await agent.write([
      {
        table: 'automationState',
        action: 'save',
        row: scheduleHeaderRow(scope, value as AgentRows['automationState']['data']),
      },
    ]);
  }
  async function unrelatedDamagedLedger() {
    const binding = { workspace, codexHome: join(root, 'other-codex'), agentId: 'fixture' };
    const scope = automationHash({
      runtime: 'codex',
      profile: binding.codexHome,
      workspaceDir: workspace,
      agentId: binding.agentId,
    });
    const header = { version: 1, scope, binding, pending: { broken: true } };
    await seedHeader(scope, header);
    return { scope, header };
  }
  async function manifest(declaration = job()) {
    await writeFile(
      join(workspace, 'agent.yaml'),
      `schema-version: 1\nagent:\n  id: fixture\nautomations:${declaration ? '\n' + declaration : ' []\n'}`,
    );
  }
  // fake only the native write boundary, using the captured saved shape as its template.
  async function nativeWrite(expected: NativeAutomation, id = 'fixture-native') {
    const saved = parse(await capture(expected.kind === 'cron' ? 'project' : 'heartbeat'));
    saved.model_prompt_sha256 = 'b'.repeat(64);
    Object.assign(saved, {
      id,
      name: expected.name,
      prompt: expected.prompt,
      rrule: expected.rrule,
      status: expected.status,
    });
    if (expected.notificationPolicy) saved.notification_policy = expected.notificationPolicy;
    else delete saved.notification_policy;
    if (expected.kind === 'cron')
      Object.assign(saved, {
        model: expected.model,
        reasoning_effort: expected.reasoningEffort,
        target: { type: 'project', project_id: expected.projectId },
        cwds: [workspace],
      });
    else saved.target_thread_id = expected.targetThreadId;
    await mkdir(join(codexHome, 'automations', id), { recursive: true });
    await writeFile(join(codexHome, 'automations', id, 'automation.toml'), stringify(saved));
  }
  async function syncOne(
    dependencies: CodexAutomationDependencies = deps(),
    nativeId = 'fixture-native',
  ) {
    const plan = await inspectCodexAutomations(pluginData, inputs(), dependencies);
    assert.equal(plan.status, 'requires-native-app-sync');
    const action = plan.actions[0]!;
    const prepared = await prepareCodexAutomation(pluginData, plan.digest, inputs(), dependencies);
    assert.deepEqual(prepared.request, {
      mode: action.mode,
      ...(action.id ? { id: action.id } : {}),
      ...action.expected,
    });
    await nativeWrite(action.expected, action.id ?? nativeId);
    return acknowledgeCodexAutomation(pluginData, plan.digest, undefined, dependencies);
  }
  beforeEach(async () => {
    nativeInventory = {
      schemaVersion: 4,
      unavailableHosts: [],
      unavailableSources: [],
      sections: [],
    };
    root = await mkdtemp(join(tmpdir(), 'codex-automations-'));
    workspace = join(root, 'workspace');
    pluginData = join(root, 'plugin-data');
    codexHome = join(root, 'codex');
    await mkdir(workspace);
    await mkdir(codexHome);
    await writeFile(
      join(codexHome, 'config.toml'),
      'model = "gpt-6-astra"\nmodel_reasoning_effort = "high"\n',
    );
    await manifest();
    await bindCodexWorkspace(pluginData, workspace);
    storage = await sqliteAgentFixture(pluginData, 'fixture');
    projects = JSON.parse(
      (await capture('lookups')).replaceAll('/workspace/fixture', workspace),
    ).projects;
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  for (const target of ['independent', 'thread'] as const)
    it(`should prepare finite ${target} schedules across clock changes and retain exact saved bounds on later syncs`, async () => {
      let time = Date.parse('2026-11-16T12:00:01Z');
      const dependencies = { ...deps(), now: () => time };
      nativeInventory.sections.push({
        sectionId: 'finite-section',
        name: 'AGENT SYSTEM',
        itemKeys: ['codex:thread:local:finite-thread'],
      });
      const finiteInputs = () => ({
        ...inputs(),
        threads: [
          {
            schemaVersion: 1,
            thread: {
              id: 'finite-thread',
              kind: 'codex',
              hostId: 'local',
              cwd: workspace,
              status: { type: 'idle' },
            },
          },
        ],
      });
      const declaration = (extra = '') =>
        job(
          extra +
            (target === 'thread'
              ? '    overrides: { codex: { target: { thread: finite-thread } } }\n'
              : ''),
        );
      for (const bounds of ['count: 3', "until: '2026-11-16T15:00:00Z'"]) {
        await manifest(declaration().replace('every 1 hour', `{ every: 1 hour, ${bounds} }`));
        const plan = await inspectCodexAutomations(pluginData, finiteInputs(), dependencies);
        assert.equal(plan.status, 'requires-native-app-sync', JSON.stringify(plan.findings));
        assert.equal(plan.actions.length, 1, JSON.stringify(plan.findings));
        time += 60_000;
        const later = await inspectCodexAutomations(pluginData, finiteInputs(), dependencies);
        assert.equal(later.digest, plan.digest, JSON.stringify({ plan, later }));
        const prepared = await prepareCodexAutomation(
          pluginData,
          plan.digest,
          finiteInputs(),
          dependencies,
        );
        assert.equal(
          prepared.request.mode,
          plan.actions[0]!.mode === 'create' ? 'suggested_create' : 'update',
        );
        assert.ok('kind' in prepared.request);
        assert.match(prepared.request.rrule, /^DTSTART:20261116T130101Z\n/u);
        assert.ok(
          prepared.request.rrule.endsWith(
            bounds.startsWith('count') ? 'COUNT=3' : 'UNTIL=20261116T150000Z',
          ),
        );
        await nativeWrite(prepared.request);
        await acknowledgeCodexAutomation(pluginData, plan.digest, undefined, dependencies);
        const rule = prepared.request.rrule;
        // simulates inspection long after exhaustion; native execution is not run here.
        time = Date.parse('2027-11-16T12:00:00Z');
        const unchanged = await inspectCodexAutomations(pluginData, finiteInputs(), dependencies);
        assert.equal(unchanged.status, 'aligned');
        assert.deepEqual(unchanged.actions, []);
        await manifest(
          declaration('    enabled: false\n')
            .replace('every 1 hour', `{ every: 1 hour, ${bounds} }`)
            .replace('Review this workspace.', 'Changed prompt.'),
        );
        const edit = await inspectCodexAutomations(pluginData, finiteInputs(), dependencies);
        assert.equal(edit.actions[0]!.expected.rrule, rule);
        const updated = await prepareCodexAutomation(
          pluginData,
          edit.digest,
          finiteInputs(),
          dependencies,
        );
        assert.equal(updated.request.id, 'fixture-native');
        assert.ok('kind' in updated.request);
        assert.equal(updated.request.status, 'PAUSED');
        await nativeWrite(updated.request);
        await acknowledgeCodexAutomation(pluginData, edit.digest, undefined, dependencies);
        time = Date.parse('2026-11-16T12:00:01Z');
      }
    });

  it('should activate bounds on an existing unbounded job without reusing its backdated start', async () => {
    const declaration = (bounds = '') =>
      job().replace('every 1 hour', `{ cron: '0 9 * * *', timezone: UTC${bounds} }`);
    await manifest(declaration());
    const original = await inspect();
    await prepareCodexAutomation(pluginData, original.digest, inputs(), deps());
    await nativeWrite(original.actions[0]!.expected);
    await acknowledgeCodexAutomation(pluginData, original.digest, undefined, deps());
    await manifest(declaration(', count: 1'));
    const dependencies = { ...deps(), now: () => Date.parse('2026-11-16T08:00:01Z') };
    const finite = await inspectCodexAutomations(pluginData, inputs(), dependencies);
    const prepared = await prepareCodexAutomation(
      pluginData,
      finite.digest,
      inputs(),
      dependencies,
    );
    assert.ok('kind' in prepared.request);
    assert.equal(prepared.request.mode, 'update');
    assert.equal(prepared.request.id, 'fixture-native');
    assert.equal(
      prepared.request.rrule,
      'DTSTART:20261116T080002Z\nRRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=0;BYSECOND=0;COUNT=1',
    );
  });

  it('should leave codex jobs with unsupported environment declarations unchanged', async () => {
    await manifest(job());
    await syncOne();
    const before = await listCodexAutomations(pluginData, inputs(), deps());
    await manifest(job('    overrides:\n      codex: {environment: {type: cloud}}\n'));
    const unsupported = await listCodexAutomations(pluginData, inputs(), deps());
    assert.equal(unsupported.status, 'aligned');
    assert.deepEqual(unsupported.actions, []);
    assert.equal(unsupported.jobs[0]?.nativeId, before.jobs[0]?.nativeId);
    assert.equal(unsupported.jobs[0]?.nativeStatus, before.jobs[0]?.nativeStatus);
    assert.ok(
      unsupported.findings.some(
        ({ id, code }) => id === 'review' && code === 'automation-environment-unsupported',
      ),
    );

    await manifest(job('    overrides:\n      codex: {environment: {type: native}}\n'));
    const native = await listCodexAutomations(pluginData, inputs(), deps());
    assert.equal(native.status, 'aligned');
    assert.deepEqual(native.actions, []);
    assert.equal(native.jobs[0]?.nativeId, before.jobs[0]?.nativeId);
  });

  it('should create the new agent schedule once when the old registered job was already deleted', async () => {
    await syncOne();
    const source = await readFile(join(workspace, 'agent.yaml'), 'utf8');
    await writeFile(
      join(workspace, 'agent.yaml'),
      source.replace('id: fixture', 'id: replacement'),
    );
    await sqliteAgentFixture(pluginData, 'replacement');
    await rm(join(codexHome, 'automations', 'fixture-native', 'automation.toml'));
    assert.ok(
      (await inspect()).findings.some(
        (finding) => finding.code === 'automation-retirement-pending',
      ),
    );
    await reconcileCodexAutomationRetirements(pluginData, deps());
    const priorPath = join(storage.sqliteInstallation.agentRoot, 'fixture.sqlite');
    await rename(priorPath, priorPath + '.backup');
    await writeFile(priorPath, 'offline fixture', { mode: 0o600 });
    await installCodexSetup(pluginData, undefined, deps());
    const created = await syncOne(deps(), 'replacement-native');
    assert.equal(created.nativeId, 'replacement-native');
    assert.equal((await inspect()).status, 'aligned');
    await reconcileCodexAutomationRetirements(pluginData, deps());
    assert.equal(
      (await inspectCodexSetup(pluginData, undefined, { ...deps(), automationInputs: inputs() }))
        .automations.status,
      'aligned',
    );
    assert.equal(await readFile(priorPath, 'utf8'), 'offline fixture');
    assert.deepEqual(
      (await readCodexAutomations(codexHome)).map((item) => item.id),
      ['replacement-native'],
    );
  });

  it('should hand off empty bindings without depending on a former agent database', async () => {
    await manifest('');
    await reconcileCodexAutomationRetirements(pluginData, deps());
    const original = await readCodexAutomationSnapshot(pluginData, deps());
    for (const agentId of ['second', 'third']) {
      const directory = join(root, agentId);
      await mkdir(directory);
      await writeFile(
        join(directory, 'agent.yaml'),
        `schema-version: 1\nagent: {id: ${agentId}}\nautomations: []\n`,
      );
      await bindCodexWorkspace(pluginData, directory);
      if (agentId === 'third') await sqliteAgentFixture(pluginData, agentId);
      await reconcileCodexAutomationRetirements(pluginData, deps());
      assert.equal((await inspect()).status, 'aligned');
    }
    await assert.rejects(readFile(join(storage.sqliteInstallation.agentRoot, 'second.sqlite')), {
      code: 'ENOENT',
    });
    await assert.rejects(
      original.writeLedger(original.ledger),
      rejectsCode('automation-journal-busy'),
    );
    assert.equal((await inspect()).status, 'aligned');
  });

  it('should isolate damaged payloads belonging to another codex installation', async () => {
    const expected = await inspect();
    const { scope, header } = await unrelatedDamagedLedger();
    assert.deepEqual(await inspect(), expected);
    assert.deepEqual(
      scheduleHeader(
        (await storage.agent.read({ automationState: { scope } })).automationState[0]!,
      ),
      header,
    );
  });

  it('should reject damaged current, retained and ambiguous automation ownership', async () => {
    for (const binding of [
      { workspace, codexHome, agentId: 'fixture' },
      { workspace: join(root, 'prior-workspace'), codexHome, agentId: 'prior-agent' },
      undefined,
    ]) {
      const scope = binding
        ? automationHash({
            runtime: 'codex',
            profile: binding.codexHome,
            workspaceDir: binding.workspace,
            agentId: binding.agentId,
          })
        : 'a'.repeat(64);
      const { agent } = await sqliteAgentFixture(pluginData, binding?.agentId ?? 'fixture');
      await seedHeader(scope, { version: 1, scope, binding, pending: { broken: true } }, agent);
      await assert.rejects(inspect(), rejectsCode('automation-ownership-invalid'));
      await agent.write([{ table: 'automationState', action: 'clearScope', scope }]);
    }
    const alias = join(root, 'home-alias');
    await symlink(codexHome, alias);
    const binding = { workspace, codexHome: alias, agentId: 'fixture' };
    const scope = automationHash({
      runtime: 'codex',
      profile: alias,
      workspaceDir: workspace,
      agentId: binding.agentId,
    });
    await seedHeader(scope, { version: 1, scope, binding, pending: { broken: true } });
    await assert.rejects(inspect(), rejectsCode('automation-ownership-invalid'));
  });

  it('should reject unrelated ledgers with unverified ownership envelopes', async () => {
    const binding = { workspace, codexHome: join(root, 'other-codex'), agentId: 'fixture' };
    const scope = automationHash({
      runtime: 'codex',
      profile: binding.codexHome,
      workspaceDir: workspace,
      agentId: binding.agentId,
    });
    for (const damaged of [
      { version: 999, scope, binding, records: [] },
      { version: 1, scope: 'a'.repeat(64), binding, records: [] },
      { version: 1, scope, binding: { ...binding, agentId: 'wrong-agent' }, records: [] },
      { version: 1, scope, binding: { codexHome: binding.codexHome }, records: [] },
    ]) {
      await seedHeader(scope, damaged);
      await assert.rejects(inspect(), rejectsCode('automation-ownership-invalid'));
    }
  });

  it('should reconcile only the selected automation while leaving earlier changes pending', async () => {
    await manifest(job() + job().replace('id: review', 'id: selected'));
    await syncOne(deps(), 'review-native');
    await syncOne(deps(), 'selected-native');
    const before = await readCodexAutomations(codexHome);
    for (const saved of before)
      await nativeWrite({ ...saved.definition, status: 'PAUSED' }, saved.id);
    const paused = await readCodexAutomations(codexHome);
    const plan = await inspect();
    assert.deepEqual(
      plan.actions.map((item) => item.manifestId),
      ['review', 'selected'],
    );
    await assert.rejects(
      prepareCodexAutomation(pluginData, plan.digest, inputs(), deps(), 'unknown'),
      rejectsCode('automation-action-not-found'),
    );
    const prepared = await prepareCodexAutomation(
      pluginData,
      plan.digest,
      inputs(),
      deps(),
      'selected',
    );
    const action = plan.actions[1]!;
    assert.deepEqual(prepared.request, { mode: action.mode, id: action.id, ...action.expected });
    await nativeWrite(action.expected, action.id);
    await acknowledgeCodexAutomation(pluginData, plan.digest, undefined, deps());
    const after = await readCodexAutomations(codexHome);
    assert.deepEqual(
      after.find((item) => item.id === 'review-native'),
      paused.find((item) => item.id === 'review-native'),
    );
    assert.equal(after.find((item) => item.id === 'selected-native')!.definition.status, 'ACTIVE');
    assert.deepEqual(
      (await inspect()).actions.map((item) => item.manifestId),
      ['review'],
    );
  });

  it('should rename and remove labels through native updates without replacing jobs', async () => {
    await syncOne();
    const [before] = await readCodexAutomations(codexHome);
    assert.equal(before!.definition.name, 'fixture: review');
    for (const label of ['🔄 NIGHTLY REFRESH', '🔄 RENAMED', undefined]) {
      await manifest(job(label ? `    display-name: "${label}"\n` : ''));
      const plan = await inspect();
      assert.equal(plan.actions.length, 1);
      assert.equal(plan.actions[0]!.mode, 'update');
      assert.equal(plan.actions[0]!.id, before!.id);
      assert.deepEqual(plan.actions[0]!.expected, {
        ...before!.definition,
        name: label ?? 'fixture: review',
      });
      await syncOne();
      const saved = await readCodexAutomations(codexHome);
      assert.equal(saved.length, 1);
      assert.equal(saved[0]!.id, before!.id);
      assert.equal(saved[0]!.definition.name, label ?? 'fixture: review');
      assert.equal((await inspect()).status, 'aligned');
    }
  });

  for (const zone of ['Europe/London', 'UTC']) {
    it(`should require review only when creating a new timezone schedule in ${zone.toLowerCase()}`, async () => {
      await manifest(job().replace('every 1 hour', `{ cron: "0 8 * * *", timezone: "${zone}" }`));
      const plan = await inspect();
      const action = plan.actions[0]!;
      assert.equal(action.mode, 'create');
      assert.equal(action.review, true);
      const prepared = await prepareCodexAutomation(pluginData, plan.digest, inputs(), deps());
      assert.deepEqual(prepared.request, { mode: 'suggested_create', ...action.expected });
      assert.deepEqual(await readCodexAutomations(codexHome), []);
      await assert.rejects(
        acknowledgeCodexAutomation(pluginData, plan.digest, undefined, deps()),
        rejectsCode('automation-review-pending'),
      );
      await assert.rejects(
        prepareCodexAutomation(pluginData, plan.digest, inputs(), deps()),
        rejectsCode('automation-plan-stale-or-blocked'),
      );
      await nativeWrite({ ...action.expected, rrule: 'FREQ=DAILY;BYHOUR=8;BYMINUTE=0' });
      await assert.rejects(
        acknowledgeCodexAutomation(pluginData, plan.digest, undefined, deps()),
        rejectsCode('automation-readback-diverged'),
      );
      await nativeWrite(action.expected);
      await acknowledgeCodexAutomation(pluginData, plan.digest, undefined, deps());
      assert.equal((await inspect()).status, 'aligned');
    });
  }

  it('should directly create supported local-time cron schedules', async () => {
    await manifest(job().replace('every 1 hour', '{ cron: "0 9 * * *" }'));
    const plan = await inspect();
    assert.equal(plan.actions[0]!.mode, 'create');
    assert.equal(plan.actions[0]!.review, undefined);
    const prepared = await prepareCodexAutomation(pluginData, plan.digest, inputs(), deps());
    assert.equal(prepared.request.mode, 'create');
    await nativeWrite(plan.actions[0]!.expected);
    await acknowledgeCodexAutomation(pluginData, plan.digest, undefined, deps());
    assert.equal((await inspect()).status, 'aligned');
  });

  it('should directly create intervals and update timezone schedules in place', async () => {
    const zoned = (zone = 'America/New_York', hour = 9) =>
      job().replace('every 1 hour', `{ cron: "0 ${hour} * * *", timezone: "${zone}" }`);
    const initial = await inspect();
    assert.equal(initial.actions[0]!.mode, 'create');
    assert.equal(initial.actions[0]!.review, undefined);
    await syncOne();

    await manifest(zoned());
    const edit = await inspect();
    assert.equal(edit.actions[0]!.mode, 'update');
    assert.equal(edit.actions[0]!.review, undefined);
    assert.equal(edit.actions[0]!.id, 'fixture-native');
    const prepared = await prepareCodexAutomation(pluginData, edit.digest, inputs(), deps());
    assert.ok('kind' in prepared.request);
    assert.equal(prepared.request.mode, 'update');
    assert.equal(prepared.request.id, 'fixture-native');
    assert.equal(prepared.request.rrule, edit.actions[0]!.expected.rrule);
    assert.ok('projectId' in prepared.request);
    assert.equal(prepared.request.projectId, 'fixture-project');
    assert.equal(prepared.request.status, edit.actions[0]!.expected.status);
    await nativeWrite({ ...edit.actions[0]!.expected, rrule: 'FREQ=HOURLY;BYMINUTE=0' });
    await assert.rejects(
      acknowledgeCodexAutomation(pluginData, edit.digest, undefined, deps()),
      rejectsCode('automation-readback-diverged'),
    );
    await nativeWrite(edit.actions[0]!.expected);
    await acknowledgeCodexAutomation(pluginData, edit.digest, undefined, deps());
    assert.equal((await inspect()).status, 'aligned');
    const [saved] = await readCodexAutomations(codexHome);
    assert.equal(saved!.id, 'fixture-native');
    assert.equal(saved!.definition.rrule, edit.actions[0]!.expected.rrule);
    assert.ok(saved!.definition.kind === 'cron');
    assert.equal(saved!.definition.projectId, 'fixture-project');
    assert.equal(saved!.definition.status, edit.actions[0]!.expected.status);

    for (const declaration of [
      zoned('Europe/London'),
      zoned('UTC'),
      job().replace('every 1 hour', '{ cron: "0 9 * * *" }'),
    ]) {
      await manifest(declaration);
      const next = await inspect();
      assert.equal(next.actions[0]!.mode, 'update');
      assert.equal(next.actions[0]!.review, undefined);
      assert.equal(next.actions[0]!.id, 'fixture-native');
      await syncOne();
      assert.equal((await inspect()).status, 'aligned');
    }
  });

  it('should cancel a failed direct create only when no partial saved create exists', async () => {
    await manifest(job());
    const plan = await inspect();
    await prepareCodexAutomation(pluginData, plan.digest, inputs(), deps());
    await cancelCodexAutomation(pluginData, plan.digest, deps());
    assert.equal((await inspect()).status, 'requires-native-app-sync');
    await prepareCodexAutomation(pluginData, plan.digest, inputs(), deps());
    await nativeWrite({ ...plan.actions[0]!.expected, prompt: 'Reviewer removed the marker.' });
    await assert.rejects(
      cancelCodexAutomation(pluginData, plan.digest, deps()),
      rejectsCode('automation-cancel-recovery-required'),
    );
  });

  it('should enroll one coordinator-free pickup job and preserve its window anchor across pause and repeated installs', async () => {
    const provider = selectionFixture();
    const { agent, sqliteInstallation } = await sqliteAgentFixture(pluginData, 'fixture');
    await bindSqliteInstallation(sqliteInstallation).install();
    await codexInstanceStore(pluginData).identity();
    const source = {
      'schema-version': 1,
      agent: { id: 'fixture' },
      models: {
        default: { model: 'openai/gpt-6-astra', effort: 'high' },
        low: { model: 'openai/gpt-6-luna', effort: 'medium' },
        medium: { model: 'openai/gpt-6.1-sol', effort: 'high' },
        high: { model: 'openai/gpt-6-astra', effort: 'high' },
      },
      github: {
        username: 'receiver',
        runtimes: ['codex'],
        routing: ['owner/*'],
        'issue-assignment': {
          model: 'medium',
          effort: 'low',
          mode: 'plan',
          allowed: [{ login: 'receiver', 'node-id': 'U_receiver' }],
        },
        'issue-pickup': {
          model: 'high',
          effort: 'minimal',
          paused: false,
          start: '10:00',
          window: '1 hour',
          scans: 1,
          projects: [
            { repository: 'owner/repo', milestone: { number: 10, policy: 'only' }, limit: 1 },
          ],
        },
      },
    };
    const saveManifest = () => writeFile(join(workspace, 'agent.yaml'), JSON.stringify(source));
    await saveManifest();
    const conversations = new Map<
      string,
      { id: string; name?: string; model?: string; effort?: string; archived?: boolean }
    >();
    const dependencies = {
      ...deps(),

      intake: { connect: async () => provider.client },
      threadAdapter: {
        async lookup(id: string) {
          return conversations.get(id) ?? null;
        },
        async create(
          _record: unknown,
          save: (id: string) => Promise<void>,
          _fresh: boolean,
          settings?: { model?: string; effort?: string },
        ) {
          const id = `pickup-thread-${conversations.size}`;
          await save(id);
          conversations.set(id, { id, ...settings });
          return id;
        },
        async updateSettings(
          current: { id: string },
          settings: { model?: string; effort?: string },
        ) {
          Object.assign(conversations.get(current.id)!, settings);
        },
        async rename(id: string, name: string) {
          conversations.get(id)!.name = name;
        },
      },
    };
    const reconcile = async () => {
      for (let index = 0; index < 4; index++) {
        const plan = await inspectCodexAutomations(pluginData, inputs(), dependencies);
        if (plan.status === 'aligned') return;
        assert.ok(plan.actions[0], JSON.stringify(plan));
        await syncOne(
          dependencies,
          `pickup-native-${(await readCodexAutomations(codexHome)).length}`,
        );
      }
      assert.fail('pickup installation did not converge');
    };
    // seed an installed old declaration; the native scheduler remains a fixture boundary.
    const legacySource = {
      ...source,
      github: { ...source.github, 'issue-pickup': undefined },
      automations: [
        {
          id: 'github-project-pickup',
          'display-name': '📥 PROJECT PICKUP',
          thread: 'PROJECT PICKUP',
          schedule: { cron: '0 10 * * *' },
          prompt: 'Previous pickup scan.',
          model: 'high',
          effort: 'minimal',
        },
      ],
    };
    await writeFile(join(workspace, 'agent.yaml'), JSON.stringify(legacySource));
    const legacyPlan = await inspectCodexAutomations(pluginData, inputs(), dependencies);
    assert.notEqual(legacyPlan.status, 'blocked', JSON.stringify(legacyPlan));
    await syncThreads(dependencies);
    await reconcile();
    const legacyPickup = (await readCodexAutomations(codexHome)).find(
      ({ definition }) => definition.name === '📥 PROJECT PICKUP',
    )!;
    assert.ok(legacyPickup.definition.kind === 'heartbeat');
    const legacyChat = legacyPickup.definition.targetThreadId;
    const legacyHistory = structuredClone(conversations.get(legacyChat));
    await saveManifest();
    const enrollments = await codexPickupStore(pluginData);
    provider.milestone.state = 'closed';
    provider.client.discoverProject = async () => {
      throw Error('installation must not scan');
    };
    const priorEnrollment = await prepareCodexPickupEnrollment(pluginData, {
      ...dependencies.intake,

      codexHome,
    });
    await enrollments.activate(priorEnrollment.enrollment.id, legacyPickup.id);
    // an explicit shared target must respect the existing one-active-schedule guard.
    await writeFile(
      join(workspace, 'agent.yaml'),
      JSON.stringify({
        ...source,
        github: {
          ...source.github,
          'issue-pickup': { ...source.github['issue-pickup'], thread: { id: legacyChat } },
        },
      }),
    );
    const sharedTarget = await inspectCodexAutomations(pluginData, inputs(), dependencies);
    await syncCodexAutomationThreads(pluginData, sharedTarget.digest, inputs(), dependencies);
    const blocked = await inspectCodexAutomations(pluginData, inputs(), dependencies);
    assert.equal(blocked.status, 'blocked', JSON.stringify(blocked));
    assert.ok(
      blocked.findings.some(
        ({ id, code }) =>
          id === 'github-issue-pickup' && code === 'automation-thread-schedule-conflict',
      ),
      JSON.stringify(blocked),
    );
    await assert.rejects(
      prepareCodexAutomation(pluginData, blocked.digest, inputs(), dependencies),
      rejectsCode('automation-plan-stale-or-blocked'),
    );
    await nativeWrite({ ...legacyPickup.definition, status: 'PAUSED' }, legacyPickup.id);
    const ready = await inspectCodexAutomations(pluginData, inputs(), dependencies);
    assert.ok(!ready.findings.some(({ code }) => code === 'automation-thread-schedule-conflict'));
    await syncThreads(dependencies);
    const sameChat = await inspectCodexAutomations(pluginData, inputs(), dependencies);
    await writeFile(
      join(workspace, 'agent.yaml'),
      (await readFile(join(workspace, 'agent.yaml'), 'utf8')) + '\n# unrelated edit\n',
    );
    assert.equal(
      (await inspectCodexAutomations(pluginData, inputs(), dependencies)).digest,
      sameChat.digest,
    );
    const owned = await readCodexAutomationSnapshot(pluginData, dependencies);
    const assignment = owned.jobs.find((job) => job.id === 'github-issue-assignment')!;
    await withRegistrationThread(
      owned.agentStorage,
      owned.scope,
      () =>
        prepareCodexAutomation(
          pluginData,
          sameChat.digest,
          inputs(),
          dependencies,
          'github-issue-pickup',
        ),
      [automationThreadSelection(assignment, 'codex')!.key],
    );
    await cancelCodexAutomation(pluginData, sameChat.digest, dependencies);
    const sameChatReplacement = sameChat.actions.find(
      ({ manifestId }) => manifestId === 'github-issue-pickup',
    )!;
    assert.equal(sameChatReplacement.mode, 'create');
    assert.ok(sameChatReplacement.expected.kind === 'heartbeat');
    assert.equal(sameChatReplacement.expected.targetThreadId, legacyChat);
    await nativeWrite({ ...legacyPickup.definition, status: 'ACTIVE' }, legacyPickup.id);
    await saveManifest();
    await syncThreads(dependencies);
    await reconcile();
    const installedPickup = (await readCodexAutomations(codexHome)).find(
      ({ definition }) => definition.name === '📥 ISSUE PICKUP',
    )!;
    assert.notEqual(installedPickup.id, legacyPickup.id);
    assert.ok(installedPickup.definition.kind === 'heartbeat');
    assert.notEqual(installedPickup.definition.targetThreadId, legacyChat);
    assert.equal(
      conversations.get(installedPickup.definition.targetThreadId)!.name,
      'ISSUE PICKUP',
    );
    assert.deepEqual(conversations.get(legacyChat), legacyHistory);
    assert.equal(
      (await readCodexAutomations(codexHome)).find(({ id }) => id === legacyPickup.id)!.definition
        .status,
      'PAUSED',
    );
    assert.equal(installedPickup.definition.rrule, legacyPickup.definition.rrule);
    assert.match(
      installedPickup.definition.prompt,
      /Managed by Agent System \(codex:[^:]+:github-issue-pickup\)\./u,
    );
    for (const { name, model, effort } of conversations.values())
      assert.deepEqual(
        { model, effort },
        name === 'ISSUE ASSIGNMENTS'
          ? { model: 'gpt-6.1-sol', effort: 'low' }
          : { model: 'gpt-6-astra', effort: 'minimal' },
      );
    const first = (await enrollments.read()).records[0]!;
    assert.deepEqual(first.enrollment, priorEnrollment.enrollment);
    let bindingReads = 0;
    const inspection = await inspectCodexAutomations(pluginData, inputs(), {
      ...dependencies,
      inspectBinding: async (root) => {
        bindingReads++;
        assert.equal(bindingReads, 1, 'planning must retain its selected binding');
        return inspectCodexWorkspaceBinding(root);
      },
    });
    assert.equal(inspection.status, 'aligned');
    assert.equal(bindingReads, 1);
    await unrelatedDamagedLedger();
    const active = await inspectCodexPickupActivation(pluginData, dependencies);
    assert.equal(active.nativeId, first.nativeId);
    {
      using db = new DatabaseSync(join(storage.sqliteInstallation.agentRoot, 'fixture.sqlite'));
      const projection = await readCodexAutomationSnapshot(
        pluginData,
        dependencies,
        'github-issue-pickup',
      );
      assert.deepEqual(
        projection.ledger.records.map((row) => row.nativeId),
        [active.nativeId],
      );
      await assert.rejects(
        projection.writeLedger(projection.ledger),
        /automation-ownership-invalid/,
      );
      await assert.rejects(projection.confirmOwner(), /automation-ownership-invalid/);
      const update = db.prepare('UPDATE automation_registrations SET data=? WHERE native_job_id=?');
      const sibling = db
        .prepare(
          'SELECT native_job_id, data FROM automation_registrations WHERE native_job_id != ?',
        )
        .get(active.nativeId)!;
      assert.equal(update.run('broken', sibling.native_job_id!).changes, 1);
      await assert.rejects(ownership(), /automation-ownership-invalid/);
      assert.deepEqual(await inspectCodexPickupActivation(pluginData, dependencies), active);
      update.run(sibling.data!, sibling.native_job_id!);
    }
    await checkCodexActivationIsolation(
      codexHome,
      active.nativeId,
      () => inspectCodexPickupActivation(pluginData, dependencies),
      () => inspectCodexAutomations(pluginData, inputs(), dependencies),
    );
    assert.equal((await readCodexAutomations(codexHome)).length, 3);
    assert.equal(conversations.size, 3);
    await saveManifest();
    await reconcile();
    assert.deepEqual((await enrollments.read()).records, [first]);
    source.github['issue-pickup'].model = 'low';
    source.github['issue-pickup'].effort = 'high';
    await saveManifest();
    await syncThreads(dependencies);
    await reconcile();
    const pickupThread = [...conversations.values()].find(
      (thread) => thread.name === 'ISSUE PICKUP',
    )!;
    assert.equal(pickupThread.model, 'gpt-6-luna');
    assert.equal(pickupThread.effort, 'high');
    assert.deepEqual((await enrollments.read()).records, [first]);
    source.github['issue-pickup'].paused = true;
    await saveManifest();
    await reconcile();
    await assert.rejects(
      inspectCodexPickupActivation(pluginData, dependencies),
      rejectsCode('issue-pickup-paused'),
    );
    assert.deepEqual(await inspectCodexPickupActivation(pluginData, dependencies, true), active);

    source.github['issue-pickup'].paused = false;
    await saveManifest();
    await reconcile();
    assert.deepEqual(await inspectCodexPickupActivation(pluginData, dependencies), active);
    assert.deepEqual((await enrollments.read()).records, [first]);
    source.github['issue-pickup'].projects[0]!.limit = 3;
    source.github['issue-pickup'].projects[0]!.milestone.number = 11;
    provider.milestone.number = 11;
    provider.milestone.nodeId = 'MI_next';
    await saveManifest();
    const drift = await inspectCodexAutomations(pluginData, inputs(), dependencies);
    assert.equal(drift.status, 'aligned');
    assert.deepEqual(drift.actions, []);
    assert.deepEqual(await inspectCodexPickupActivation(pluginData, dependencies), active);
    await reconcile();
    const replacement = (await enrollments.read()).records[0]!;
    assert.equal(replacement.nativeId, first.nativeId);
    assert.deepEqual(replacement, first);
    assert.equal(replacement.enrollment.startedAt, first.enrollment.startedAt);
    assert.equal((await readCodexAutomations(codexHome)).length, 3);
    assert.equal(conversations.size, 3);
    const saved = (await readCodexAutomations(codexHome)).find(
      (job) => job.id === active.nativeId,
    )!;
    await nativeWrite({ ...saved.definition, rrule: 'FREQ=DAILY' }, saved.id);
    await assert.rejects(
      inspectCodexPickupActivation(pluginData, dependencies),
      rejectsCode('issue-pickup-automation-drift'),
    );
    await rm(join(codexHome, 'automations', saved.id), { recursive: true });
    await nativeWrite(saved.definition, 'copied-marker');
    await assert.rejects(
      inspectCodexPickupActivation(pluginData, dependencies),
      rejectsCode('issue-pickup-automation-drift'),
    );
    await rm(join(codexHome, 'automations', 'copied-marker'), { recursive: true });
    await nativeWrite({ ...saved.definition, status: 'PAUSED' }, saved.id);
    const resetBefore = await codexNotificationResetPickupAutomation(pluginData, dependencies);
    assert.ok(resetBefore && resetBefore.definition.kind === 'heartbeat');
    conversations.get(resetBefore.definition.targetThreadId)!.archived = true;
    await rm(join(codexHome, 'automations', saved.id), { recursive: true });
    const snapshot = await readCodexAutomationSnapshot(pluginData, dependencies);
    const unrelated = snapshot.jobs.find(
      (job) => job.id !== 'github-issue-pickup' && automationThreadSelection(job, 'codex'),
    )!;
    const resetCreate = await withRegistrationThread(
      snapshot.agentStorage,
      snapshot.scope,
      () => replaceCoordinator(resetBefore, dependencies, 'github-issue-pickup'),
      [automationThreadSelection(unrelated, 'codex')!.key],
    );
    assert.ok(
      resetCreate.status === 'native-action' && resetCreate.request.tool === 'automation_update',
    );
    assert.equal(resetCreate.request.arguments.mode, 'create');
    const resetTarget = String(resetCreate.request.arguments.targetThreadId);
    await nativeWrite(
      { ...resetBefore.definition, targetThreadId: resetTarget },
      'pickup-replaced-native',
    );
    const resetDone = await replaceCoordinator(resetBefore, dependencies, 'github-issue-pickup');
    assert.equal(resetDone.status, 'done');
    const enrollmentAfterReset = (await enrollments.read()).records[0]!;
    assert.deepEqual(enrollmentAfterReset.enrollment, first.enrollment);
    assert.equal(enrollmentAfterReset.nativeId, 'pickup-replaced-native');
    assert.deepEqual(
      await replaceCoordinator(resetBefore, dependencies, 'github-issue-pickup'),
      resetDone,
    );
    assert.equal(
      (await codexNotificationResetPickupAutomation(pluginData, dependencies))?.definition.status,
      'PAUSED',
    );
    await agent.write([
      {
        table: 'pickupEnrollments',
        action: 'remove',
        key: { runtime: 'codex', scope: first.enrollment.scope },
      },
    ]);
    assert.equal(
      (await replaceCoordinator(resetBefore, dependencies, 'github-issue-pickup')).status,
      'done',
    );
    assert.deepEqual((await enrollments.read()).records, []);
    await assert.rejects(
      replaceCoordinator(
        { ...resetBefore, definition: { ...resetBefore.definition, status: 'ACTIVE' } },
        dependencies,
        'github-issue-pickup',
      ),
      /issue-pickup-enrollment-missing/,
    );

    const newWorkspace = join(root, 'replacement');
    await mkdir(newWorkspace);
    await writeFile(
      join(newWorkspace, 'agent.yaml'),
      'schema-version: 1\nagent: {id: replacement}\n',
    );
    await bindCodexWorkspace(pluginData, newWorkspace);
    const cleanup = await inspectCodexAutomations(pluginData, inputs(), dependencies);
    assert.deepEqual(
      cleanup.actions.map(({ manifestId, mode }) => [manifestId, mode]).sort(),
      ['github-issue-assignment', 'github-issue-pickup', 'github-project-pickup'].map((id) => [
        id,
        'delete',
      ]),
    );
    for (const { id } of cleanup.actions) {
      const next = await inspectCodexAutomations(pluginData, inputs(), dependencies);
      const prepared = await prepareCodexAutomation(
        pluginData,
        next.digest,
        inputs(),
        dependencies,
      );
      assert.deepEqual(prepared.request, { mode: 'delete', id });
      await rm(join(codexHome, 'automations', id!, 'automation.toml'));
      await acknowledgeCodexAutomation(pluginData, next.digest, undefined, dependencies);
    }
    const previousPath = join(storage.sqliteInstallation.agentRoot, 'fixture.sqlite');
    await rename(previousPath, previousPath + '.backup');
    await writeFile(previousPath, 'offline fixture', { mode: 0o600 });
    const rebound = await inspectCodexAutomations(pluginData, inputs(), dependencies);
    assert.equal(rebound.status, 'aligned');
    assert.deepEqual(rebound.actions, []);
  });

  for (const unavailable of ['archived', 'missing'] as const)
    it(`should recover ${unavailable} managed codex chat and converge on one paused schedule`, async () => {
      await manifest(
        job('    enabled: false\n    thread: { id: activity, name: Activity }\n').replace(
          'id: review',
          'id: smoke-test',
        ) + job('    enabled: false\n').replace('id: review', 'id: peer'),
      );
      const chats = new Map<string, AutomationThread>();
      let creates = 0;
      const dependencies = {
        ...deps(),
        threadAdapter: {
          async lookup(id: string) {
            return chats.get(id) ?? null;
          },
          async create(_record: unknown, save: (id: string) => Promise<void>) {
            const id = `chat-${++creates}`;
            await save(id);
            chats.set(id, { id });
            return id;
          },
          async rename(id: string, name: string) {
            chats.get(id)!.name = name;
          },
        },
      };
      const before = (await syncThreads(dependencies)).threads['smoke-test']!.id;
      await syncOne(dependencies, 'smoke-schedule');
      await syncOne(dependencies, 'peer-schedule');
      if (unavailable === 'archived') chats.get(before)!.archived = true;
      else {
        chats.delete(before);
        await rm(join(codexHome, 'automations', 'smoke-schedule', 'automation.toml'));
      }

      const doctor = await inspectCodexSetup(pluginData, undefined, {
        ...dependencies,
        automationInputs: inputs(),
      });
      assert.ok(
        doctor.automations.findings.some(
          ({ id, code }) =>
            id === 'smoke-test' && code === 'automation-thread-replacement-required',
        ),
        JSON.stringify(doctor.automations),
      );
      assert.equal(creates, 1);
      const replacement = (await syncThreads(dependencies)).threads['smoke-test']!.id;
      assert.notEqual(replacement, before);
      const plan = await inspectCodexAutomations(pluginData, inputs(), dependencies);
      assert.deepEqual(
        plan.actions.map(({ manifestId, mode, expected }) => [
          manifestId,
          mode,
          expected.status,
          expected.kind === 'heartbeat' && expected.targetThreadId,
        ]),
        [['smoke-test', unavailable === 'archived' ? 'update' : 'create', 'PAUSED', replacement]],
      );
      await syncOne(dependencies, 'replacement-schedule');
      assert.equal((await syncThreads(dependencies)).threads['smoke-test']!.id, replacement);
      assert.equal(
        (await inspectCodexAutomations(pluginData, inputs(), dependencies)).status,
        'aligned',
      );
      assert.equal(creates, 2);
      if (unavailable === 'archived') assert.equal(chats.get(before)?.archived, true);
      const saved = await readCodexAutomations(codexHome);
      assert.equal(saved.length, 2);
      assert.equal(saved.find(({ id }) => id === 'peer-schedule')?.definition.status, 'PAUSED');
    });

  it('should save a changed review cadence without replacing the assignment schedule', async () => {
    const configure = (interval?: number, schedule?: string) =>
      writeFile(
        join(workspace, 'agent.yaml'),
        JSON.stringify({
          'schema-version': 1,
          agent: { id: 'fixture' },
          github: {
            username: 'receiver',
            routing: ['owner/*'],
            'issue-assignment': { model: 'openai/gpt-6-luna', effort: 'medium' },
            'review-request': {
              model: 'openai/gpt-6-luna',
              effort: 'medium',
              'interval-minutes': interval,
              schedule,
            },
          },
        }),
      );
    const chats = new Map<string, AutomationThread>();
    const { client } = intakeFixture();
    const dependencies: CodexAutomationDependencies = {
      ...deps(),
      intake: { connect: async () => client },
      threadAdapter: {
        async lookup(id) {
          return chats.get(id) ?? null;
        },
        async create(_record, save, _fresh, settings) {
          const id = `notification-chat-${chats.size}`;
          await save(id);
          chats.set(id, { id, ...settings });
          return id;
        },
        async rename(id, name) {
          chats.get(id)!.name = name;
        },
      },
    };
    await configure();
    await syncThreads(dependencies);
    await syncOne(dependencies, 'notification-schedule-one');
    await syncOne(dependencies, 'notification-schedule-two');
    await configure(60);
    const plan = await inspectCodexAutomations(pluginData, inputs(), dependencies);
    assert.deepEqual(
      plan.actions.map(({ manifestId }) => manifestId),
      ['github-review-request'],
    );
    await syncOne(dependencies);
    assert.equal(
      (await inspectCodexAutomations(pluginData, inputs(), dependencies)).status,
      'aligned',
    );
    const saved = await readCodexAutomations(codexHome);
    assert.equal(saved.length, 2);
    assert.equal(
      saved.find(({ definition }) => definition.name === '📥 ISSUE ASSIGNMENTS')?.definition.rrule,
      'FREQ=MINUTELY;INTERVAL=5',
    );
    assert.equal(
      saved.find(({ definition }) => definition.name === '🔎 REVIEW REQUESTS')?.definition.rrule,
      'FREQ=HOURLY;INTERVAL=1',
    );
    await configure(60, '*/15 9-10 * * 1-5');
    await syncOne(dependencies);
    const updated = await readCodexAutomations(codexHome);
    assert.equal(
      updated.find(({ definition }) => definition.name === '🔎 REVIEW REQUESTS')?.definition.rrule,
      'FREQ=WEEKLY;BYHOUR=9,10;BYMINUTE=0,15,30,45;BYDAY=MO,TU,WE,TH,FR',
    );
    assert.equal(
      (await inspectCodexAutomations(pluginData, inputs(), dependencies)).status,
      'aligned',
    );
  });

  it('should preserve intake on coordinator repair and retarget a reset only while paused', async () => {
    await writeFile(
      join(workspace, 'agent.yaml'),
      JSON.stringify({
        'schema-version': 1,
        agent: { id: 'fixture' },
        models: {
          default: { model: 'openai/gpt-6-astra', effort: 'high' },
          low: { model: 'openai/gpt-6-luna', effort: 'medium' },
          medium: { model: 'openai/gpt-6.1-sol', effort: 'high' },
          high: { model: 'openai/gpt-6-astra', effort: 'high' },
        },
        github: {
          username: 'receiver',
          'schema-version': 3,
          runtimes: ['codex'],
          routing: ['owner/*'],
          'issue-assignment': {
            mode: 'plan',
            allowed: [{ login: 'receiver', 'node-id': 'U_receiver' }],
          },
        },
      }),
    );
    const conversations = new Map<
      string,
      { id: string; name?: string; archived?: boolean; model?: string; effort?: string }
    >();
    const provider = intakeFixture();
    provider.events.length = 0;
    let creates = 0;
    const dependencies = {
      ...deps(),
      intake: { connect: async () => provider.client },
      threadAdapter: {
        async lookup(id: string) {
          return conversations.get(id) ?? null;
        },
        async create(
          _record: unknown,
          save: (id: string) => Promise<void>,
          _fresh: boolean,
          settings?: { model?: string; effort?: string },
        ) {
          const id = `intake-${++creates}`;
          await save(id);
          conversations.set(id, { id, ...settings });
          return id;
        },
        async rename(id: string, name: string) {
          conversations.get(id)!.name = name;
        },
      },
    };
    const inspect = () => inspectCodexAutomations(pluginData, inputs(), dependencies);
    const binding = await inspectCodexWorkspaceBinding(pluginData);
    assert.ok(
      binding.status === 'bound' &&
        binding.preview.status === 'ready' &&
        binding.preview.manifest.status === 'loaded',
      JSON.stringify(binding),
    );
    await syncThreads(dependencies);
    async function reconcile() {
      for (let iteration = 0; iteration < 5; iteration++) {
        const plan = await inspect();
        if (plan.status === 'aligned') return;
        const action = plan.actions[0]!;
        assert.ok(action, JSON.stringify(plan.findings));
        await prepareCodexAutomation(pluginData, plan.digest, inputs(), dependencies);
        await nativeWrite(action.expected, action.id ?? `intake-job-${creates}-${iteration}`);
        await acknowledgeCodexAutomation(pluginData, plan.digest, undefined, dependencies);
      }
      assert.fail('did not converge');
    }
    await reconcile();
    const before = await inspectCodexIntake(pluginData, dependencies);
    conversations.get('intake-1')!.archived = true;
    const first = await inspect();
    assert.ok(first.findings.some(({ code }) => code === 'automation-thread-replacement-required'));
    assert.equal(creates, 1);
    await syncThreads(dependencies);
    await reconcile();
    assert.equal(creates, 2);
    assert.equal(
      (await inspectCodexIntake(pluginData, dependencies)).baselineAt,
      before.baselineAt,
    );
    const saved = await codexNotificationResetAutomation(pluginData, dependencies);
    assert.equal(saved.definition.kind, 'heartbeat');
    conversations.get('intake-2')!.archived = true;
    await assert.rejects(
      replaceCoordinator(saved, dependencies),
      /notification-reset-automation-changed/u,
    );
    assert.equal(creates, 2);
    await nativeWrite({ ...saved.definition, status: 'PAUSED' }, saved.id);
    const effect = await replaceCoordinator(saved, dependencies);
    assert.equal(effect.status, 'native-action');
    assert.ok(effect.status === 'native-action' && effect.request.tool === 'automation_update');
    assert.equal(effect.request.arguments.status, 'PAUSED');
    const definition = {
      ...saved.definition,
      targetThreadId: 'intake-3',
      status: 'PAUSED' as const,
    };
    await nativeWrite(definition, saved.id);
    const completed = await replaceCoordinator(saved, dependencies);
    assert.equal(completed.status, 'done');
    assert.equal(creates, 3);
    const updated = JSON.parse(completed.automation!);
    assert.equal(updated.definition.targetThreadId, 'intake-3');
    assert.equal(updated.definition.status, 'ACTIVE');
    await nativeWrite(updated.definition, saved.id);
    assert.equal((await inspect()).status, 'aligned');

    // desktop archival removes the heartbeat; recovery must create once and adopt exact readback.
    const retained = await codexNotificationResetAutomation(pluginData, dependencies);
    conversations.get('intake-3')!.archived = true;
    await rm(join(codexHome, 'automations', saved.id), { recursive: true });
    const replacement = await replaceCoordinator(retained, dependencies);
    assert.equal(replacement.status, 'native-action');
    assert.ok(
      replacement.status === 'native-action' && replacement.request.tool === 'automation_update',
    );
    assert.equal(replacement.request.arguments.mode, 'create');
    assert.equal(replacement.request.arguments.status, 'PAUSED');
    assert.equal(creates, 4);
    assert.deepEqual(await replaceCoordinator(retained, dependencies), replacement);
    assert.equal(creates, 4);
    const replacementDefinition = {
      ...retained.definition,
      targetThreadId: 'intake-4',
      status: 'PAUSED' as const,
    };
    await nativeWrite({ ...replacementDefinition, rrule: 'FREQ=DAILY' }, 'replacement');
    await assert.rejects(
      replaceCoordinator(retained, dependencies),
      /notification-reset-automation-changed/u,
    );
    await nativeWrite(replacementDefinition, 'replacement');
    await nativeWrite(replacementDefinition, 'duplicate');
    await assert.rejects(
      replaceCoordinator(retained, dependencies),
      /notification-reset-automation-changed/u,
    );
    await rm(join(codexHome, 'automations', 'duplicate'), { recursive: true });
    const recovered = await replaceCoordinator(retained, dependencies);
    assert.equal(recovered.status, 'done');
    const replacementSaved = JSON.parse(recovered.automation!);
    assert.equal(replacementSaved.id, 'replacement');
    assert.equal(replacementSaved.definition.status, 'ACTIVE');
    assert.deepEqual(await replaceCoordinator(retained, dependencies), recovered);
    assert.equal(creates, 4);
    await nativeWrite(replacementSaved.definition, replacementSaved.id);
    assert.equal((await inspect()).status, 'aligned');
    assert.equal(
      (await inspectCodexIntake(pluginData, dependencies)).baselineAt,
      before.baselineAt,
    );
  });

  it('should retire deleted migration copies and restore their deleted disabled successor', async () => {
    await syncOne();
    let now = 1234;
    const conversations = new Map<string, { id: string; name?: string }>();
    let creates = 0;
    const dependencies = {
      ...deps(),
      now: () => now,
      threadAdapter: {
        async lookup(id: string) {
          return conversations.get(id) ?? null;
        },
        async create(_record: unknown, save: (id: string) => Promise<void>) {
          const id = `thread-${++creates}`;
          await save(id);
          conversations.set(id, { id });
          return id;
        },
        async rename(id: string, name: string) {
          conversations.set(id, { id, name });
        },
      },
    };
    await manifest(job('    thread: { id: activity, name: Activity }\n'));
    const before = await inspectCodexAutomations(pluginData, inputs(), dependencies);
    assert.equal(before.status, 'requires-native-app-sync');
    await syncThreads(dependencies);
    const migration = await inspectCodexAutomations(pluginData, inputs(), dependencies);
    assert.equal(migration.actions[0]?.retire, true);
    assert.equal(migration.actions[0]?.expected.status, 'PAUSED');
    const prepared = await prepareCodexAutomation(
      pluginData,
      migration.digest,
      inputs(),
      dependencies,
    );
    await nativeWrite(migration.actions[0]!.expected);
    await acknowledgeCodexAutomation(pluginData, prepared.digest, undefined, dependencies);
    const old = join(codexHome, 'automations', 'fixture-native', 'automation.toml');
    await rm(old);
    await assert.rejects(
      inspectCodexAutomations(pluginData, inputs(), dependencies),
      rejectsCode('automation-retired-job-diverged'),
    );
    await nativeWrite(migration.actions[0]!.expected);
    const replacement = await inspectCodexAutomations(pluginData, inputs(), dependencies);
    assert.equal(replacement.actions[0]?.mode, 'create');
    assert.equal(replacement.actions[0]?.expected.kind, 'heartbeat');
    await prepareCodexAutomation(pluginData, replacement.digest, inputs(), dependencies);
    await nativeWrite(replacement.actions[0]!.expected, 'replacement');
    await acknowledgeCodexAutomation(pluginData, replacement.digest, undefined, dependencies);
    assert.equal(
      (await inspectCodexAutomations(pluginData, inputs(), dependencies)).status,
      'aligned',
    );
    assert.equal(creates, 1);
    assert.equal(
      (await readCodexAutomations(codexHome)).filter((item) => item.definition.status === 'ACTIVE')
        .length,
      1,
    );
    assert.equal((await readCodexAutomations(codexHome)).length, 2);
    const beforeRename = (await readCodexAutomations(codexHome)).find(
      ({ id }) => id === 'replacement',
    )!;
    assert.equal(beforeRename.definition.name, 'fixture: review');
    for (const [label, expectedName] of [
      ['🔄 NIGHTLY REFRESH', 'NIGHTLY REFRESH'],
      ['🔄 RENAMED', 'RENAMED'],
      [undefined, 'FIXTURE: REVIEW'],
    ]) {
      await manifest(
        job(
          `    thread: { id: activity, name: Activity }\n${label ? `    display-name: "${label}"\n` : ''}`,
        ),
      );
      const plan = await inspectCodexAutomations(pluginData, inputs(), dependencies);
      const action = plan.actions[0]!;
      assert.equal(plan.actions.length, 1);
      assert.equal(action.mode, 'update');
      assert.equal(action.id, 'replacement');
      assert.deepEqual(action.expected, {
        ...beforeRename.definition,
        name: label ?? 'fixture: review',
      });
      await prepareCodexAutomation(pluginData, plan.digest, inputs(), dependencies);
      await nativeWrite(action.expected, action.id);
      await acknowledgeCodexAutomation(pluginData, plan.digest, undefined, dependencies);
      const readback = await inspectCodexAutomations(pluginData, inputs(), dependencies);
      assert.equal(readback.status, 'aligned');
      assert.equal(
        readback.findings.find(({ id }) => id === 'review')?.automationName,
        expectedName,
      );
      assert.equal(creates, 1);
      assert.deepEqual([...conversations.values()], [{ id: 'thread-1', name: 'Activity' }]);
      assert.equal((await readCodexAutomations(codexHome)).length, 2);
    }

    await manifest();
    await syncOne(dependencies);
    await syncOne(dependencies, 'current');
    await nativeWrite({ ...migration.actions[0]!.expected, status: 'ACTIVE' });
    await assert.rejects(
      inspectCodexAutomations(pluginData, inputs(), dependencies),
      rejectsCode('automation-retired-job-diverged'),
    );
    await rm(old);
    await rm(join(codexHome, 'automations', 'replacement', 'automation.toml'));
    await rm(join(codexHome, 'automations', 'current', 'automation.toml'));
    await manifest(job('    enabled: false\n') + job().replace('id: review', 'id: peer'));
    const beforeDeletionRecord = await ownership();
    const doctor = await inspectCodexSetup(pluginData, undefined, {
      ...dependencies,
      automationInputs: inputs(),
    });
    assert.deepEqual(
      doctor.automations.findings
        .filter(({ code }) => code === 'automation-retirement-pending')
        .map(({ nativeId }) => nativeId)
        .sort(),
      ['fixture-native', 'replacement'],
    );
    assert.equal((await ownership()).bytes, beforeDeletionRecord.bytes);

    const unverified = join(codexHome, 'automations', 'unverified');
    await symlink(workspace, unverified);
    await assert.rejects(reconcileCodexAutomationRetirements(pluginData, dependencies));
    assert.equal((await ownership()).bytes, beforeDeletionRecord.bytes);
    await rm(unverified);

    await reconcileCodexAutomationRetirements(pluginData, dependencies);
    const next = await inspectCodexAutomations(pluginData, inputs(), dependencies);
    assert.deepEqual(
      next.actions.map(({ manifestId, mode, expected }) => [manifestId, mode, expected.status]),
      [
        ['review', 'create', 'PAUSED'],
        ['peer', 'create', 'ACTIVE'],
      ],
    );
    const pending = await prepareCodexAutomation(pluginData, next.digest, inputs(), dependencies);
    const expected = next.actions[0]!.expected;
    await nativeWrite({ ...expected, status: 'ACTIVE' });
    await assert.rejects(
      acknowledgeCodexAutomation(pluginData, pending.digest, undefined, dependencies),
      rejectsCode('automation-readback-diverged'),
    );
    await nativeWrite(expected);
    await nativeWrite(expected, 'duplicate');
    await assert.rejects(
      acknowledgeCodexAutomation(pluginData, pending.digest, undefined, dependencies),
      rejectsCode('automation-readback-diverged'),
    );
    await rm(join(codexHome, 'automations', 'duplicate'), { recursive: true });
    await nativeWrite({ ...beforeRename.definition, prompt: 'Unexpected job' }, 'replacement');
    await assert.rejects(
      acknowledgeCodexAutomation(pluginData, pending.digest, undefined, dependencies),
      rejectsCode('automation-retired-job-diverged'),
    );
    await rm(join(codexHome, 'automations', 'replacement', 'automation.toml'));
    const pendingPlan = await inspectCodexAutomations(pluginData, inputs(), dependencies);
    assert.ok('pendingDigest' in pendingPlan);
    assert.equal(pendingPlan.pendingDigest, pending.digest);
    assert.deepEqual(pendingPlan.actions, []);
    const restored = await acknowledgeCodexAutomation(
      pluginData,
      pending.digest,
      undefined,
      dependencies,
    );
    assert.equal(restored.nativeId, 'fixture-native');
    await syncOne(dependencies, 'peer-native');
    const confirmed = await ownership();
    assert.deepEqual(
      confirmed.ledger.retired!.map(({ retired }) => retired),
      Array(2).fill({ atMs: 1234, reason: 'native-job-absent' }),
    );
    now += 24 * 60 * 60 * 1000 - 1;
    await reconcileCodexAutomationRetirements(pluginData, dependencies);
    const recent = await listCodexAutomations(pluginData, inputs(), dependencies);
    assert.equal(recent.status, 'aligned');
    assert.deepEqual(recent.actions, []);
    assert.equal(recent.unmanagedCount, 0);
    assert.equal(recent.findings.filter(({ code }) => code === 'automation-retired').length, 2);
    const restoredDoctor = await inspectCodexSetup(pluginData, undefined, {
      ...dependencies,
      automationInputs: inputs(),
    });
    assert.ok(
      restoredDoctor.automations.findings.some(
        ({ id, code }) => id === 'review' && code === 'automation-disabled',
      ),
    );
    now++;
    assert.equal(
      restoredDoctor.automations.findings.filter(({ code }) => code === 'automation-retired')
        .length,
      2,
    );
    const expired = await inspectCodexSetup(pluginData, undefined, {
      ...dependencies,
      automationInputs: inputs(),
    });
    assert.equal(expired.automations.status, 'aligned');
    assert.ok(!expired.automations.findings.some(({ code }) => code === 'automation-retired'));
    assert.equal((await ownership()).bytes, confirmed.bytes);
    assert.deepEqual(
      (await readCodexAutomations(codexHome)).map(({ id }) => id),
      ['fixture-native', 'peer-native'],
    );

    await nativeWrite(beforeRename.definition, 'replacement');
    await assert.rejects(
      inspectCodexAutomations(pluginData, inputs(), dependencies),
      rejectsCode('automation-retired-job-diverged'),
    );
  });

  for (const failure of ['busy', 'denied', 'uncertain', 'conflict', 'unreadable'] as const) {
    it(`should isolate only a safe pending model change from schedule sync: ${failure}`, async () => {
      const declaration = (model: string, interval: number) =>
        job(
          `    thread: {name: Review}\n    overrides:\n      codex: {model: ${model}, effort: high}\n`,
        ).replace('every 1 hour', `every ${interval} hours`) +
        job().replace('id: review', 'id: peer').replace('every 1 hour', `every ${interval} hours`);
      await manifest(declaration('original', 1));
      let current: AutomationThread | null = null;
      let writes = 0;
      const adapter: AutomationThreadAdapter = {
        async lookup() {
          return current;
        },
        async create(_record, save, _fresh, settings) {
          await save('thread-1');
          current = { id: 'thread-1', incarnation: 'original', ...settings };
          return 'thread-1';
        },
        async rename(_id, name) {
          current!.name = name;
        },
        async updateSettings() {
          writes++;
          if (failure === 'conflict') current!.incarnation = 'different';
          if (failure === 'unreadable') current = null;
          if (failure === 'uncertain') throw new Error('connection lost');
          throw new AutomationError(
            `automation-thread-settings-${failure === 'denied' ? 'denied' : 'busy'}`,
          );
        },
      };
      const dependencies = { ...deps(), threadAdapter: adapter };
      await syncThreads(dependencies);
      await syncOne(dependencies, 'review-native');
      await syncOne(dependencies, 'peer-native');
      await manifest(declaration('desired', 2));
      const drift = await inspectCodexAutomations(pluginData, inputs(), dependencies);
      assert.equal(drift.actions.length, 2);
      assert.equal(writes, 0);
      await assert.rejects(
        syncCodexAutomationThreads(pluginData, drift.digest, inputs(), dependencies),
      );
      assert.equal(writes, 1);
      const pending = await inspectCodexAutomations(pluginData, inputs(), dependencies);
      if (failure !== 'busy') {
        assert.deepEqual(pending.actions, []);
        await assert.rejects(
          prepareCodexAutomation(pluginData, pending.digest, inputs(), dependencies),
        );
        assert.equal(writes, 1);
        return;
      }
      assert.equal(pending.actions.length, 2);
      assert.deepEqual(
        pending.findings.find(({ code }) => code === 'automation-thread-settings-busy')?.settings,
        {
          requested: { model: 'desired', effort: 'high' },
          observed: { model: 'original', effort: 'high' },
        },
      );
      await syncOne(dependencies);
      await syncOne(dependencies);
      const synced = await inspectCodexAutomations(pluginData, inputs(), dependencies);
      assert.deepEqual(synced.actions, []);
      assert.equal(synced.status, 'requires-native-app-sync');
      assert.ok(synced.findings.some(({ code }) => code === 'automation-thread-settings-busy'));
      assert.equal(writes, 1);
      assert.equal(current!.model, 'original');
      assert.ok(
        (await readCodexAutomations(codexHome)).every(({ definition }) =>
          definition.rrule.includes('INTERVAL=2'),
        ),
      );
      current!.model = 'desired';
      await syncThreads(dependencies);
      assert.equal(
        (await inspectCodexAutomations(pluginData, inputs(), dependencies)).status,
        'aligned',
      );
      assert.equal(writes, 1);
    });
  }

  it('should prepare one native settings turn for an idle owned chat and reconcile without replay', async () => {
    const declaration = (model: string) =>
      job(
        `    thread: {name: Review}\n    overrides:\n      codex: {model: ${model}, effort: high}\n`,
      );
    await manifest(declaration('original'));
    let current: AutomationThread | null = null;
    let writes = 0,
      creates = 0;
    const adapter: AutomationThreadAdapter = {
      async lookup() {
        return current;
      },
      async create(_record, save, _fresh, settings) {
        creates++;
        await save('thread-1');
        current = { id: 'thread-1', incarnation: 'original', ...settings };
        return 'thread-1';
      },
      async rename(_id, name) {
        current!.name = name;
      },
      async updateSettings() {
        writes++;
        throw new AutomationError('automation-thread-settings-busy');
      },
    };
    const { agent, sqliteInstallation } = await sqliteAgentFixture(pluginData, 'fixture');
    const installation = bindSqliteInstallation(sqliteInstallation);
    await installation.install();
    const dependencies = { ...deps(), threadAdapter: adapter };
    await syncThreads(dependencies);
    assert.ok((await installation.read({ sidebarPlacements: {} })).sidebarPlacements[0]?.sectionId);
    await syncOne(dependencies);
    await manifest(declaration('desired'));
    const drift = await inspectCodexAutomations(pluginData, inputs(), dependencies);
    await assert.rejects(
      syncCodexAutomationThreads(pluginData, drift.digest, inputs(), dependencies),
      rejectsCode('automation-thread-verification-required'),
    );
    assert.equal(writes, 1);
    const nativeInput = (status: string) => ({
      ...inputs(),
      threads: [
        {
          schemaVersion: 1,
          thread: {
            id: 'thread-1',
            kind: 'codex',
            hostId: 'local',
            cwd: workspace,
            status: { type: status },
          },
        },
      ],
    });
    const pending = await inspectCodexAutomations(pluginData, inputs(), dependencies);
    await assert.rejects(
      syncCodexAutomationThreads(pluginData, pending.digest, nativeInput('active'), dependencies),
      rejectsCode('automation-thread-settings-busy'),
    );
    assert.equal(writes, 1);
    const effect = await syncCodexAutomationThreads(
      pluginData,
      pending.digest,
      nativeInput('idle'),
      dependencies,
    );
    const readThread = async () =>
      (await agent.read({ automationThreads: {} })).automationThreads[0];
    assert.equal((await readThread())?.data.settingsUpdate?.phase, 'uncertain');
    assert.equal(effect.status, 'native-action');
    assert.ok('request' in effect && effect.request.tool === 'send_message_to_thread');
    assert.equal(effect.request.arguments.threadId, 'thread-1');
    assert.equal(effect.request.arguments.model, 'desired');
    assert.equal(effect.request.arguments.thinking, 'high');
    assert.equal(effect.request.arguments.hostId, 'local');
    assert.match(effect.request.arguments.prompt, /configuration-only/u);
    assert.match(effect.request.arguments.prompt, /Do not invoke tools/u);
    const uncertain = await inspectCodexAutomations(pluginData, nativeInput('idle'), dependencies);
    assert.ok(
      uncertain.findings.some(({ code }) => code === 'automation-thread-settings-uncertain'),
    );
    await assert.rejects(
      syncCodexAutomationThreads(pluginData, uncertain.digest, nativeInput('idle'), dependencies),
    );
    assert.equal(writes, 1);
    current!.model = 'desired';
    const converged = await inspectCodexAutomations(pluginData, nativeInput('idle'), dependencies);
    assert.equal(converged.status, 'aligned');
    assert.equal(
      (
        await syncCodexAutomationThreads(
          pluginData,
          converged.digest,
          nativeInput('idle'),
          dependencies,
        )
      ).status,
      'verified',
    );
    const repeated = await inspectCodexAutomations(pluginData, nativeInput('idle'), dependencies);
    assert.equal(repeated.status, 'aligned');
    assert.deepEqual(repeated.actions, []);
    assert.equal(
      (
        await syncCodexAutomationThreads(
          pluginData,
          repeated.digest,
          nativeInput('idle'),
          dependencies,
        )
      ).status,
      'verified',
    );
    assert.equal(writes, 1);
    assert.equal(creates, 1);
    const ready = await readThread();
    assert.equal(ready?.nativeId, 'thread-1');
    assert.equal(ready?.data.settingsUpdate, undefined);
  });

  it('should preserve doctor schedule findings when sidebar placement cannot be checked', async () => {
    const managed = job('    thread: {name: Review}\n');
    await manifest(
      managed + managed.replace('id: review', 'id: audit').replace('name: Review', 'name: Audit'),
    );
    const conversations = new Map<string, AutomationThread>();
    const dependencies = {
      ...deps(),
      threadAdapter: {
        async lookup(id) {
          return conversations.get(id) ?? null;
        },
        async create(_record, save) {
          const id = `thread-${conversations.size + 1}`;
          await save(id);
          conversations.set(id, { id });
          return id;
        },
        async rename(id, name) {
          conversations.get(id)!.name = name;
        },
      } satisfies AutomationThreadAdapter,
    };
    await syncThreads(dependencies);
    await syncOne(dependencies, 'fixture-review');
    await syncOne(dependencies, 'fixture-audit');

    const doctor = (withSidebar: boolean) =>
      inspectCodexSetup(pluginData, undefined, {
        ...dependencies,
        automationInputs: withSidebar ? inputs() : { projects },
      });
    const summarize = ({ findings }: Awaited<ReturnType<typeof doctor>>['automations']) =>
      Object.fromEntries(findings.map(({ id, code }) => [id, code]));
    const healthy = { review: 'automation-healthy', audit: 'automation-healthy' };

    const full = (await doctor(true)).automations;
    assert.equal(full.status, 'aligned');
    assert.equal(full.sidebarPlacement, undefined);
    assert.deepEqual(summarize(full), healthy);
    const partial = (await doctor(false)).automations;
    assert.equal(partial.status, 'aligned');
    assert.deepEqual(partial.sidebarPlacement, {
      status: 'unavailable',
      code: 'automation-sidebar-inventory-required',
    });
    assert.deepEqual(summarize(partial), healthy);
    assert.deepEqual(partial.actions, []);

    const section = nativeInventory.sections.find(({ itemKeys }) =>
      itemKeys.includes('codex:thread:local:thread-1'),
    )!;
    section.itemKeys = section.itemKeys.filter((key) => key !== 'codex:thread:local:thread-1');
    const mismatch = (await doctor(true)).automations;
    assert.equal(mismatch.status, 'requires-native-app-sync');
    assert.deepEqual(summarize(mismatch), {
      review: 'automation-thread-group-drift',
      audit: 'automation-healthy',
    });
    assert.deepEqual(mismatch.actions, []);

    const repairPlan = await inspectCodexAutomations(pluginData, { projects }, dependencies);
    assert.equal(repairPlan.status, 'blocked');
    assert.deepEqual(repairPlan.actions, []);
  });

  it('should identify settings and thread failures while retaining full read-only codex evidence', async () => {
    await manifest(
      job(
        '    thread: {name: Review}\n    overrides:\n      codex: {model: selected, effort: high}\n',
      ),
    );
    const conversations = new Map<string, AutomationThread>();
    const adapter: AutomationThreadAdapter = {
      async lookup(id) {
        return conversations.get(id) ?? null;
      },
      async create(_record, save, _fresh, settings) {
        await save('thread-1');
        conversations.set('thread-1', { id: 'thread-1', ...settings });
        return 'thread-1';
      },
      async rename(id, name) {
        conversations.get(id)!.name = name;
      },
      async updateSettings() {
        assert.fail('inspection must not change settings');
      },
    };
    const dependencies = { ...deps(), threadAdapter: adapter };
    await syncThreads(dependencies);
    const current = conversations.get('thread-1')!;
    const plan = await inspectCodexAutomations(pluginData, inputs(), dependencies);
    await prepareCodexAutomation(pluginData, plan.digest, inputs(), dependencies);
    await nativeWrite(plan.actions[0]!.expected);
    await acknowledgeCodexAutomation(pluginData, plan.digest, undefined, dependencies);
    const healthy = await inspectCodexAutomations(pluginData, inputs(), dependencies);
    assert.equal(healthy.status, 'aligned');
    assert.ok(
      healthy.findings.some(({ id, code }) => id === 'review' && code === 'automation-healthy'),
    );
    assert.equal(
      healthy.findings.find(({ id }) => id === 'review')?.automationName,
      'FIXTURE: REVIEW',
    );
    assert.deepEqual(healthy.conversations?.[0]?.settings, {
      requested: { model: 'selected', effort: 'high' },
      observed: { model: 'selected', effort: 'high' },
    });
    const saved = await readCodexAutomations(codexHome);
    for (const dimension of ['model', 'effort'] as const) {
      current[dimension] = 'different';
      const drift = await inspectCodexAutomations(pluginData, inputs(), dependencies);
      const finding = drift.findings.find(({ code }) => code === 'automation-thread-model-drift');
      assert.equal(finding?.id, 'review');
      assert.equal(finding?.automationName, 'FIXTURE: REVIEW');
      assert.deepEqual(finding?.settings, {
        requested: { model: 'selected', effort: 'high' },
        observed: { model: 'selected', effort: 'high', [dimension]: 'different' },
      });
      assert.equal(drift.status, 'requires-native-app-sync');
      assert.deepEqual(drift.actions, []);
      assert.equal(current[dimension], 'different');
      current[dimension] = dimension === 'model' ? 'selected' : 'high';
    }
    adapter.validateSettings = async () => {
      throw new AutomationError('automation-model-unsupported');
    };
    const unsupported = await inspectCodexAutomations(pluginData, inputs(), dependencies);
    assert.equal(unsupported.status, 'blocked');
    assert.ok(
      unsupported.findings.some(
        ({ id, code, settings }) =>
          id === 'review' &&
          code === 'automation-model-unsupported' &&
          settings?.requested.model === 'selected',
      ),
    );
    delete adapter.validateSettings;
    current.name = 'Other';
    const failed = await inspectCodexAutomations(pluginData, inputs(), dependencies);
    assert.ok(
      failed.findings.some(
        ({ id, code }) => id === 'review' && code === 'automation-thread-name-drift',
      ),
    );
    assert.deepEqual(await readCodexAutomations(codexHome), saved);
    assert.equal(conversations.size, 1);
  });

  it('should initialize a legacy review registration once using verified native activation or upgrade time', async () => {
    await writeFile(
      join(workspace, 'agent.yaml'),
      JSON.stringify({
        'schema-version': 1,
        agent: { id: 'fixture' },
        models: { default: { model: 'openai/gpt-6-astra', effort: 'high' } },
        github: {
          username: 'receiver',
          runtimes: ['codex'],
          routing: ['owner/*'],
          'review-request': { allowed: [{ login: 'receiver', 'node-id': 'U_receiver' }] },
        },
      }),
    );
    let now = Date.parse('2026-12-01T12:00:00Z');
    const dependencies = { ...deps(), now: () => now };
    const selected = await readCodexAutomationSnapshot(pluginData, dependencies);
    const job = selected.jobs.find((job) => job.id === 'github-review-request');
    assert.ok(job?.payload.kind === 'prompt');
    const nativeId = 'fixture-review';
    const definition: NativeAutomation = {
      ...codexAutomationDefinition({ ...job, payload: job.payload }, selected.scope, 'fixture'),
      kind: 'heartbeat',
      destination: 'thread',
      targetThreadId: 'review-chat',
      notificationPolicy: null,
    };
    await nativeWrite(definition, nativeId);
    selected.ledger.records.push({ id: job.id, nativeId, removed: false, definition });
    selected.ledger.binding = {
      agentId: 'fixture',
      workspace: selected.workspace,
      codexHome: selected.codexHome,
    };
    await selected.writeLedger(selected.ledger);
    const savedPath = join(codexHome, 'automations', nativeId, 'automation.toml');
    const saved = parse(await readFile(savedPath, 'utf8'));
    for (const unchanged of [false, true]) {
      const original = await ownership();
      delete original.ledger.records[0]!.reviewBaseline;
      await original.writeLedger(original.ledger);
      const created = now - 60000;
      saved.created_at = created;
      saved.updated_at = unchanged ? created : now - 2000;
      await writeFile(savedPath, stringify(saved));
      const cutoff = unchanged ? created : now;
      const activation = await inspectCodexReviewActivation(pluginData, dependencies);
      const stale = await inspectCodexReviewActivation(pluginData, dependencies);
      using db = new DatabaseSync(join(storage.sqliteInstallation.agentRoot, 'fixture.sqlite'));
      db.prepare(
        "INSERT INTO automation_registrations(scope,id,position,data,is_removed) VALUES (?,'sibling',99,'broken',0)",
      ).run(selected.scope);
      assert.equal(await activation.baseline('receiver'), cutoff);
      await assert.rejects(stale.baseline('receiver'), /automation-journal-busy/);
      assert.equal(
        db
          .prepare("DELETE FROM automation_registrations WHERE id='sibling' AND data='broken'")
          .run().changes,
        1,
      );
      now += 1000;
      const restarted = await inspectCodexReviewActivation(pluginData, dependencies);
      assert.equal(await restarted.baseline('receiver'), cutoff);
      assert.deepEqual((await ownership()).ledger.records[0]!.reviewBaseline, {
        login: 'receiver',
        at: cutoff,
        source: unchanged ? 'activation' : 'upgrade',
      });
    }
  });
  it('should list owned state through the planner and report native occurrence gaps without writes', async () => {
    const before = await readdir(pluginData);
    const initial = await listCodexAutomations(pluginData, inputs(), deps());
    assert.equal(initial.jobs[0]!.nativeId, null);
    assert.equal(initial.status, 'requires-native-app-sync');
    const gap = await codexAutomationRunGap(pluginData, 'review', 'run', deps());
    assert.equal(gap.code, 'automation-run-now-unsupported');
    assert.equal(gap.manualTask!.schedulerOccurrence, false);
    assert.equal(gap.manualTask!.consumesOneShot, false);
    assert.deepEqual(await readdir(pluginData), before);
    await assert.rejects(
      codexAutomationRunGap(pluginData, 'missing', 'run', deps()),
      rejectsCode('automation-id-missing'),
    );
    await syncOne();
    const listed = await listCodexAutomations(pluginData, inputs(), deps());
    assert.equal(listed.jobs[0]!.nativeId, 'fixture-native');
    assert.equal(listed.jobs[0]!.nativeStatus, 'ACTIVE');
    assert.equal(
      (await codexAutomationRunGap(pluginData, 'review', 'runs', deps())).code,
      'automation-history-unavailable',
    );
  });

  it('should create, stay unchanged, update, pause, remove and reintroduce the same owned job', async () => {
    const before = await readdir(pluginData);
    const planned = await inspect();
    assert.deepEqual(await readdir(pluginData), before);
    assert.equal(planned.actions[0]?.expected.kind, 'cron');
    assert.deepEqual(planned.telemetry, { execution: 'unavailable', delivery: 'unavailable' });
    const first = await syncOne();
    assert.equal((await inspect()).status, 'aligned');
    assert.deepEqual((await inspect()).actions, []);
    await manifest(job().replace('Review this workspace.', 'Review its changes.'));
    assert.equal((await syncOne()).nativeId, first.nativeId);
    await manifest(job('    enabled: false\n'));
    await syncOne();
    assert.equal((await inspect()).findings[0]?.code, 'automation-disabled');
    await manifest('');
    await syncOne();
    assert.equal((await inspect()).findings[0]?.code, 'automation-disabled-retained');
    await manifest();
    assert.equal((await syncOne()).nativeId, first.nativeId);
    assert.equal((await inspect()).status, 'aligned');
  });

  it('should activate a new job independently of pausing a removed job', async () => {
    await syncOne();
    await manifest(job().replace('id: review', 'id: update'));
    const plan = await inspect();
    const prepared = await prepareCodexAutomation(pluginData, plan.digest, inputs(), deps());
    assert.equal(prepared.request.mode, 'create');
    assert.ok('kind' in prepared.request);
    assert.equal(prepared.request.status, 'ACTIVE');
    await nativeWrite(plan.actions[0]!.expected, 'replacement');
    await acknowledgeCodexAutomation(pluginData, plan.digest, undefined, deps());
    const pause = await inspect();
    assert.equal(pause.actions.length, 1);
    assert.equal(pause.actions[0]!.id, 'fixture-native');
    assert.equal(pause.actions[0]!.expected.status, 'PAUSED');
    await syncOne();
    assert.equal((await inspect()).status, 'aligned');
    assert.equal(
      (await readCodexAutomations(codexHome)).find(({ id }) => id === 'replacement')!.definition
        .status,
      'ACTIVE',
    );
  });

  for (const status of ['active', 'paused']) {
    it(`should retire a deleted ${status} job through fresh automation sync after setup and retain its history`, async () => {
      await syncOne();
      const [old] = await readCodexAutomations(codexHome);
      if (status === 'paused') {
        await manifest('');
        await syncOne();
      }
      let now = 1234;
      const dependencies = { ...deps(), automationInputs: inputs(), now: () => now };
      const before = await ownership();
      await manifest(job().replace('id: review', 'id: update'));
      await rm(join(codexHome, 'automations', 'fixture-native', 'automation.toml'));
      for (const name of ['.run-jitter-salt', 'unrelated-file'])
        await writeFile(join(codexHome, 'automations', name), 'not an automation definition');
      const plan = await inspect();
      assert.ok(plan.findings.some(({ code }) => code === 'automation-retirement-pending'));
      assert.deepEqual(plan.actions, []);
      assert.equal(
        (await inspectCodexSetup(pluginData, undefined, dependencies)).automations.status,
        'blocked',
      );
      assert.equal((await ownership()).bytes, before.bytes);
      const installed = await installCodexSetup(pluginData, undefined, dependencies);
      assert.equal(installed.automations.status, 'requires-fresh-inspection');
      assert.equal((await ownership()).bytes, before.bytes);
      await reconcileCodexAutomationRetirements(pluginData, dependencies);
      assert.equal((await inspect()).actions[0]!.manifestId, 'update');
      const retired = await ownership();
      assert.deepEqual(retired.ledger.records[0], {
        ...before.ledger.records[0],
        removed: true,
        retired: { atMs: 1234, reason: 'native-job-absent' },
      });
      await syncOne(deps(), 'replacement');
      const final = await ownership();
      assert.equal(
        (await inspectCodexSetup(pluginData, undefined, dependencies)).automations.status,
        'aligned',
      );
      assert.equal(
        (await installCodexSetup(pluginData, undefined, dependencies)).automations.status,
        'requires-fresh-inspection',
      );
      assert.equal((await ownership()).bytes, final.bytes);
      assert.equal((await readCodexAutomations(codexHome)).length, 1);
      const doctorHasRetirement = async () =>
        (await inspectCodexSetup(pluginData, undefined, dependencies)).automations.findings.some(
          ({ id, code }) => id === 'review' && code === 'automation-retired',
        );
      now += 24 * 60 * 60 * 1000 - 1;
      assert.equal(await doctorHasRetirement(), true);
      now++;
      assert.equal(await doctorHasRetirement(), false);
      assert.equal((await ownership()).bytes, final.bytes);
      const history = (await listCodexAutomations(pluginData, inputs(), dependencies)).jobs.find(
        ({ id }) => id === 'review',
      )!;
      assert.equal(history.retired, true);
      assert.equal(history.nativeId, 'fixture-native');
      assert.equal(history.nativeStatus, null);
      await manifest();
      const reuse = await inspect();
      assert.equal(reuse.status, 'blocked');
      assert.ok(reuse.findings.some(({ code }) => code === 'automation-retired-id'));
      await manifest('');
      for (const id of ['fixture-native', 'imposter']) {
        await nativeWrite(old!.definition, id);
        await assert.rejects(inspect(), rejectsCode('automation-ownership-conflict'));
        assert.equal((await ownership()).bytes, final.bytes);
        await rm(join(codexHome, 'automations', id, 'automation.toml'));
      }
    });
  }

  for (const obstruction of [
    'missing-root',
    'symlink',
    'unreadable',
    'reappeared',
    'manifest-changed',
    'ownership-changed',
  ]) {
    it(`should preserve deletion evidence when retirement inspection is ${obstruction}`, async () => {
      await syncOne();
      const [old] = await readCodexAutomations(codexHome);
      await manifest(job().replace('id: review', 'id: update'));
      await rm(join(codexHome, 'automations', 'fixture-native', 'automation.toml'));
      const before = await ownership();
      if (obstruction === 'missing-root')
        await rm(join(codexHome, 'automations'), { recursive: true });
      if (obstruction === 'symlink')
        await symlink(workspace, join(codexHome, 'automations', 'link'));
      if (obstruction === 'unreadable') {
        await mkdir(join(codexHome, 'automations', 'unknown'));
        await writeFile(
          join(codexHome, 'automations', 'unknown', 'automation.toml'),
          'version = 99',
        );
      }
      let reads = 0;
      let concurrentBytes = before.bytes;
      await assert.rejects(
        reconcileCodexAutomationRetirements(pluginData, {
          ...deps(),
          async readAutomations(home, options) {
            assert.equal(options?.requireComplete, true);
            reads++;
            if (reads === 2 && obstruction === 'reappeared') await nativeWrite(old!.definition);
            if (reads === 2 && obstruction === 'manifest-changed') await manifest();
            if (reads === 2 && obstruction === 'ownership-changed') {
              before.ledger.records[0]!.removed = true;
              concurrentBytes = JSON.stringify(before.ledger);
              await before.writeLedger(before.ledger);
            }
            return readCodexAutomations(home, options);
          },
        }),
      );
      assert.equal((await ownership()).bytes, concurrentBytes);
      assert.equal((await ownership()).ledger.records[0]!.retired, undefined);
    });
  }

  for (const pending of ['old-pause', 'other-create']) {
    it(`should refuse deletion retirement while ${pending} remains unresolved`, async () => {
      await syncOne();
      if (pending === 'old-pause') await manifest('');
      else await manifest(job() + job().replace('id: review', 'id: update'));
      const plan = await inspect();
      await prepareCodexAutomation(pluginData, plan.digest, inputs(), deps());
      await manifest(job().replace('id: review', 'id: update'));
      await rm(join(codexHome, 'automations', 'fixture-native', 'automation.toml'));
      const before = await ownership();
      await reconcileCodexAutomationRetirements(pluginData, deps());
      assert.equal((await ownership()).bytes, before.bytes);
    });
  }

  it('should restore a deleted enabled job from its current declaration without duplicate writes', async () => {
    await syncOne();
    await rm(join(codexHome, 'automations', 'fixture-native', 'automation.toml'));
    await manifest(job().replace('Review this workspace.', 'Review the updated workspace.'));
    const before = await ownership();
    await reconcileCodexAutomationRetirements(pluginData, deps());
    const plan = await inspect();
    assert.equal((await ownership()).bytes, before.bytes);
    assert.equal(plan.actions.length, 1);
    assert.equal(plan.actions[0]?.mode, 'create');
    assert.equal(plan.actions[0]?.expected.status, 'ACTIVE');
    assert.match(plan.actions[0]!.expected.prompt, /^Review the updated workspace\./u);

    const prepared = await prepareCodexAutomation(pluginData, plan.digest, inputs(), deps());
    assert.equal(prepared.request.mode, 'create');
    assert.ok('kind' in prepared.request);
    assert.equal(prepared.request.status, 'ACTIVE');
    const pending = await inspect();
    assert.equal(pending.status, 'blocked');
    assert.deepEqual(pending.actions, []);
    await assert.rejects(
      prepareCodexAutomation(pluginData, plan.digest, inputs(), deps()),
      rejectsCode('automation-plan-stale-or-blocked'),
    );
    await assert.rejects(
      acknowledgeCodexAutomation(pluginData, plan.digest, undefined, deps()),
      rejectsCode('automation-readback-diverged'),
    );
    const inventory = join(codexHome, 'automations');
    await rm(inventory, { recursive: true });
    await assert.rejects(
      cancelCodexAutomation(pluginData, plan.digest, deps()),
      rejectsCode('automation-saved-inspection-failed'),
    );
    await mkdir(inventory);
    await nativeWrite(plan.actions[0]!.expected, 'restored');
    const result = await acknowledgeCodexAutomation(pluginData, plan.digest, undefined, deps());
    assert.equal(result.nativeId, 'restored');
    assert.equal((await ownership()).ledger.records[0]!.nativeId, 'restored');
    await reconcileCodexAutomationRetirements(pluginData, deps());
    assert.equal((await inspect()).status, 'aligned');
    assert.deepEqual(
      (await readCodexAutomations(codexHome)).map(({ id }) => id),
      ['restored'],
    );
  });

  it('should reject retirement ownership conflicts without adopting matching names', async () => {
    await syncOne();
    const [old] = await readCodexAutomations(codexHome);
    await manifest(job().replace('id: review', 'id: update'));
    await nativeWrite({ ...old!.definition, prompt: 'unmanaged' });
    const before = await ownership();
    await assert.rejects(
      reconcileCodexAutomationRetirements(pluginData, deps()),
      rejectsCode('automation-ownership-conflict'),
    );
    assert.equal((await ownership()).bytes, before.bytes);
  });

  it('should retain heartbeat history after retiring a deleted job', async () => {
    const conversations = new Map<string, { id: string; name?: string }>();
    const dependencies = {
      ...deps(),
      threadAdapter: {
        async lookup(id: string) {
          return conversations.get(id) ?? null;
        },
        async create(_record: unknown, save: (id: string) => Promise<void>) {
          const id = `thread-${conversations.size}`;
          await save(id);
          conversations.set(id, { id });
          return id;
        },
        async rename(id: string, name: string) {
          conversations.set(id, { id, name });
        },
      },
    };
    const declaration = (id: string) =>
      job('    thread: { name: Activity }\n').replace('id: review', `id: ${id}`);
    await manifest(declaration('nightly-refresh'));
    await syncThreads(dependencies);
    await syncOne(dependencies, 'old');
    const old = (await readCodexAutomations(codexHome))[0]!.definition;
    assert.equal(old.kind, 'heartbeat');
    await manifest(declaration('update'));
    await syncThreads(dependencies);
    const history = structuredClone(conversations.get('thread-0'));
    await rm(join(codexHome, 'automations', 'old', 'automation.toml'));
    await reconcileCodexAutomationRetirements(pluginData, dependencies);
    await syncOne(dependencies, 'replacement');
    const replacement = (await readCodexAutomations(codexHome)).find(
      ({ id }) => id === 'replacement',
    )!.definition;
    assert.equal(replacement.status, 'ACTIVE');
    assert.equal(replacement.kind, 'heartbeat');
    assert.notEqual(replacement.targetThreadId, old.targetThreadId);
    assert.deepEqual(conversations.get('thread-0'), history);
    assert.equal(conversations.size, 2);
    assert.equal(
      (await inspectCodexAutomations(pluginData, inputs(), dependencies)).status,
      'aligned',
    );
  });

  it('should materialize defaults, detect referenced-content drift and preserve unrelated jobs and notification preferences', async () => {
    const unrelated = parseSavedAutomation(
      await capture('project'),
      'agent-system-196-paused-fixture',
    ).definition;
    await nativeWrite(unrelated, 'personal');
    const path = join(codexHome, 'automations', 'personal', 'automation.toml');
    const before = await readFile(path, 'utf8');
    await writeFile(join(workspace, 'prompt.md'), 'Read the latest changes.');
    await manifest(job().replace('prompt: Review this workspace.', 'prompt: {file: prompt.md}'));
    await syncOne();
    assert.equal((await inspect()).unmanagedCount, 1);
    await writeFile(join(workspace, 'prompt.md'), 'Read the latest changes and report.');
    assert.equal((await inspect()).actions.length, 1);
    await syncOne();
    await writeFile(
      join(codexHome, 'config.toml'),
      'model = "gpt-6-astra"\nmodel_reasoning_effort = "medium"\n',
    );
    assert.equal((await inspect()).actions.length, 1);
    await syncOne();
    assert.equal(await readFile(path, 'utf8'), before);
  });

  it('should reject a stale plan and serialize pending writes until exact recovery', async () => {
    const { agent } = await sqliteAgentFixture(pluginData, 'fixture');
    const dependencies = { ...deps() };
    const inspectSelected = () => inspectCodexAutomations(pluginData, inputs(), dependencies);
    const plan = await inspectSelected();
    await manifest(job().replace('Review this workspace.', 'Changed prompt.'));
    await assert.rejects(
      prepareCodexAutomation(pluginData, plan.digest, inputs(), dependencies),
      rejectsCode('automation-plan-stale-or-blocked'),
    );
    const fresh = await inspectSelected();
    const ready = Promise.withResolvers<void>();
    let readers = 0;
    const contenders = await Promise.allSettled(
      Array.from({ length: 6 }, () =>
        prepareCodexAutomation(pluginData, fresh.digest, inputs(), {
          ...dependencies,
          readAutomations: async (...args) => {
            // Release only after every caller has loaded the same ledger snapshot.
            if (++readers === 6) ready.resolve();
            await ready.promise;
            return readCodexAutomations(...args);
          },
        }),
      ),
    );
    const winners = contenders.filter((result) => result.status === 'fulfilled');
    assert.equal(winners.length, 1);
    assert.equal(winners[0]!.value.status, 'prepared');
    for (const result of contenders)
      if (result.status === 'rejected') assert.equal(result.reason.code, 'automation-journal-busy');
    await assert.rejects(prepareCodexAutomation(pluginData, fresh.digest, inputs(), dependencies));
    await assert.rejects(
      acknowledgeCodexAutomation(pluginData, fresh.digest, undefined, dependencies),
      rejectsCode('automation-readback-diverged'),
    );
    assert.equal((await inspectSelected()).status, 'blocked');
    const pending = await agent.read({ automationState: {}, automationRegistrations: {} });
    assert.equal(pending.automationState[0]?.data.pending?.digest, fresh.digest);
    assert.equal(pending.automationRegistrations.length, 0);
    await nativeWrite(fresh.actions[0]!.expected);
    await assert.rejects(cancelCodexAutomation(pluginData, fresh.digest, dependencies));
    await acknowledgeCodexAutomation(pluginData, fresh.digest, undefined, dependencies);
    assert.equal((await inspectSelected()).status, 'aligned');
    const verified = await agent.read({ automationState: {}, automationRegistrations: {} });
    assert.equal(verified.automationState[0]?.data.pending, undefined);
    assert.deepEqual(
      verified.automationRegistrations.map(({ id, nativeId }) => [id, nativeId]),
      [['review', 'fixture-native']],
    );
  });

  for (const change of ['chat lock', 'prompt edit']) {
    it(`retires an absent schedule independently of another job's ${change}`, async () => {
      await syncOne();
      await rm(join(codexHome, 'automations', 'fixture-native', 'automation.toml'));
      const other = job('    thread: {name: Other}\n').replace('id: review', 'id: other');
      await manifest(other);
      const selected = await readCodexAutomationSnapshot(pluginData, deps());
      const retire = () =>
        reconcileCodexAutomationRetirements(pluginData, {
          ...deps(),
          async readAutomations(home, options) {
            if (change === 'prompt edit')
              await manifest(other.replace('Review this workspace.', 'New prompt.'));
            return readCodexAutomations(home, options);
          },
        });
      if (change === 'chat lock')
        await withRegistrationThread(selected.agentStorage, selected.scope, retire, [
          automationThreadSelection(selected.jobs[0]!, 'codex')!.key,
        ]);
      else await retire();
      assert.equal((await ownership()).ledger.records[0]?.retired?.reason, 'native-job-absent');
    });
  }

  it('should cancel a failed native write under an unrelated binding lease', async () => {
    const plan = await inspect();
    await prepareCodexAutomation(pluginData, plan.digest, inputs(), deps());
    const selected = await readCodexAutomationSnapshot(pluginData, deps());
    await withRegistrationThread(
      selected.agentStorage,
      selected.scope,
      () => cancelCodexAutomation(pluginData, plan.digest, deps()),
      ['unrelated'],
    );
    assert.equal((await inspect()).status, 'requires-native-app-sync');
  });

  it('should stop on readback divergence and preserve earlier verified writes', async () => {
    await syncOne();
    await manifest(job().replace('Review this workspace.', 'Changed prompt.'));
    const plan = await inspect();
    await prepareCodexAutomation(pluginData, plan.digest, inputs(), deps());
    await nativeWrite({ ...plan.actions[0]!.expected, prompt: 'Truncated response' });
    await assert.rejects(
      acknowledgeCodexAutomation(pluginData, plan.digest, undefined, deps()),
      rejectsCode('automation-readback-diverged'),
    );
    const { ledger } = await ownership();
    assert.equal(ledger.records.length, 1);
    assert.ok(ledger.pending);
  });

  it('should fail closed on unsupported settings, missing project bindings and unknown saved schemas', async () => {
    for (const declaration of [
      job('    timeout-seconds: 5\n'),
      job().replace('every 1 hour', 'in 1 hour'),
      job().replace('prompt: Review this workspace.', 'run: echo hello'),
    ]) {
      await manifest(declaration);
      const plan = await inspect();
      assert.equal(plan.status, 'blocked');
      assert.deepEqual(plan.actions, []);
    }
    await manifest();
    assert.equal(
      (await inspectCodexAutomations(pluginData, {}, deps())).findings[0]?.code,
      'automation-projects-required',
    );
    await mkdir(join(codexHome, 'automations', 'unknown'), { recursive: true });
    await writeFile(join(codexHome, 'automations', 'unknown', 'automation.toml'), 'version = 99');
    await assert.rejects(
      readCodexAutomations(codexHome),
      rejectsCode('automation-saved-schema-unsupported'),
    );
  });

  it('should require an explicit verified thread and reject model overrides on heartbeats', async () => {
    await manifest(job('    overrides:\n      codex:\n        target: {thread: fixture-thread}\n'));
    await appendFile(
      join(workspace, 'agent.yaml'),
      '\nmodels:\n  default:\n    model: openai/default\n    effort: high\n',
    );
    assert.equal((await inspect()).findings[0]?.code, 'automation-thread-verification-required');
    assert.ok(
      (await inspect()).findings
        .filter(({ code }) => code === 'automation-thread-verification-required')
        .every(({ id }) => id === 'review'),
    );
    const threads = [
      JSON.parse((await capture('lookups')).replaceAll('/workspace/fixture', workspace)).thread,
    ];
    nativeInventory.sections.push({
      sectionId: 'existing-section',
      name: 'AGENT SYSTEM',
      itemKeys: ['codex:thread:local:fixture-thread'],
    });
    const plan = await inspectCodexAutomations(pluginData, { ...inputs(), threads }, deps());
    assert.equal(plan.actions[0]?.expected.kind, 'heartbeat');
    await syncCodexAutomationThreads(pluginData, plan.digest, { ...inputs(), threads }, deps());
    nativeInventory.sections.push({
      sectionId: 'later-duplicate',
      name: 'AGENT SYSTEM',
      itemKeys: [],
    });
    const retained = await inspectCodexAutomations(pluginData, { ...inputs(), threads }, deps());
    assert.equal(
      retained.actions[0]?.expected.kind,
      'heartbeat',
      JSON.stringify(retained.findings),
    );
    await manifest(
      job(
        '    overrides:\n      codex:\n        model: gpt-6-astra\n        target: {thread: fixture-thread}\n',
      ),
    );
    assert.equal((await inspect()).findings[0]?.code, 'automation-thread-settings-unowned');
  });

  it('should move an explicit chat after a group change without rewriting its schedule', async () => {
    const target =
      '    runtimes: [codex]\n    overrides:\n      codex:\n        target: {thread: fixture-thread}\n';
    await manifest(job(target));
    nativeInventory.sections.push({
      sectionId: 'default',
      name: 'AGENT SYSTEM',
      itemKeys: ['codex:thread:local:fixture-thread'],
    });
    const threads = [
      JSON.parse((await capture('lookups')).replaceAll('/workspace/fixture', workspace)).thread,
    ];
    const lookup = () => ({ ...inputs(), threads });
    const plan = await inspectCodexAutomations(pluginData, lookup(), deps());
    await prepareCodexAutomation(pluginData, plan.digest, lookup(), deps());
    await nativeWrite(plan.actions[0]!.expected);
    await acknowledgeCodexAutomation(pluginData, plan.digest, undefined, deps());
    const before = await readCodexAutomations(codexHome);
    await manifest(job(target + '    group: operations\n'));
    for (let i = 0; i < 3; i++) {
      const current = await inspectCodexAutomations(pluginData, lookup(), deps());
      assert.ok(current.findings.some(({ code }) => code === 'automation-thread-group-drift'));
      const effect = await syncCodexAutomationThreads(pluginData, current.digest, lookup(), deps());
      if (i < 2) assert.ok(applySidebar(effect), JSON.stringify(effect));
      else assert.equal(effect.status, 'verified');
    }
    assert.equal((await inspectCodexAutomations(pluginData, lookup(), deps())).status, 'aligned');
    assert.deepEqual(await readCodexAutomations(codexHome), before);
    assert.deepEqual(nativeInventory.sections.find(({ name }) => name === 'OPERATIONS')!.itemKeys, [
      'codex:thread:local:fixture-thread',
    ]);
    assert.deepEqual(nativeInventory.sections[0]!.itemKeys, []);
  });

  it('should preserve native notification preferences without declaring drift', async () => {
    const plan = await inspect();
    await syncOne();
    await nativeWrite({ ...plan.actions[0]!.expected, notificationPolicy: 'failed_runs_only' });
    assert.equal((await inspect()).status, 'aligned');
    await manifest(job().replace('Review this workspace.', 'Changed prompt.'));
    assert.equal((await inspect()).actions[0]?.expected.notificationPolicy, 'failed_runs_only');
  });

  it('should block missing-job recovery for incomplete inventory or conflicting ownership', async () => {
    const plan = await inspect();
    await nativeWrite(plan.actions[0]!.expected);
    assert.equal((await inspect()).status, 'blocked');
    await rm(join(codexHome, 'automations', 'fixture-native'), { recursive: true });
    await syncOne();
    await rm(join(codexHome, 'automations'), { recursive: true });
    await assert.rejects(inspect(), rejectsCode('automation-saved-inspection-failed'));
    await mkdir(join(codexHome, 'automations'));
    const missing = await inspect();
    for (const [id, definition] of [
      ['fixture-native', { ...plan.actions[0]!.expected, prompt: 'Unmanaged job.' }],
      ['imposter', plan.actions[0]!.expected],
    ] as const) {
      await nativeWrite(definition, id);
      const conflict = await inspect();
      assert.equal(conflict.status, 'blocked');
      assert.deepEqual(conflict.actions, []);
      await assert.rejects(
        prepareCodexAutomation(pluginData, missing.digest, inputs(), deps()),
        rejectsCode('automation-plan-stale-or-blocked'),
      );
      await rm(join(codexHome, 'automations', id, 'automation.toml'));
    }
    assert.equal((await ownership()).ledger.pending, undefined);
  });

  it('should validate every applicable job before preparing any native action', async () => {
    await manifest(
      job() + job().replace('id: review', 'id: other').replace('every 1 hour', 'in 1 hour'),
    );
    const plan = await inspect();
    assert.equal(plan.status, 'blocked');
    assert.deepEqual(plan.actions, []);
    await assert.rejects(prepareCodexAutomation(pluginData, plan.digest, inputs(), deps()));
    assert.deepEqual(await readCodexAutomations(codexHome), []);
  });

  it('should reject wrong receipts and acknowledge the prepared write after valid manifest edits', async () => {
    const plan = await inspect();
    await prepareCodexAutomation(pluginData, plan.digest, inputs(), deps());
    await nativeWrite(plan.actions[0]!.expected);
    const native = JSON.parse(await capture('native'));
    await assert.rejects(
      acknowledgeCodexAutomation(pluginData, plan.digest, native.create.response, deps()),
      rejectsCode('automation-readback-diverged'),
    );
    await manifest(job().replace('Review this workspace.', 'Changed prompt.'));
    await acknowledgeCodexAutomation(pluginData, plan.digest, undefined, deps());
    const next = await inspect();
    assert.equal(next.status, 'requires-native-app-sync');
    assert.equal(next.actions[0]?.mode, 'update');
    assert.equal(next.actions[0]?.id, 'fixture-native');
    assert.match(next.actions[0]!.expected.prompt, /Changed prompt/u);
  });

  it('prepares a managed change across personal schedule and other runtime edits', async () => {
    const personal = parseSavedAutomation(
      await capture('project'),
      'agent-system-196-paused-fixture',
    ).definition;
    await nativeWrite(personal, 'personal');
    const plan = await inspect();
    await nativeWrite({ ...personal, prompt: 'Personal edit' }, 'personal');
    await manifest(job() + job('    runtimes: [openclaw]\n').replace('id: review', 'id: other'));
    const prepared = await prepareCodexAutomation(pluginData, plan.digest, inputs(), deps());
    assert.equal(prepared.status, 'prepared');
    assert.deepEqual((await ownership()).ledger.pending?.action, plan.actions[0]);
  });

  it('verifies an outstanding native receipt while a different declared chat is locked', async () => {
    const plan = await inspect();
    await prepareCodexAutomation(pluginData, plan.digest, inputs(), deps());
    await nativeWrite(plan.actions[0]!.expected);
    await manifest(job() + job('    thread: {name: Other}\n').replace('id: review', 'id: other'));
    const selected = await readCodexAutomationSnapshot(pluginData, deps());
    const other = selected.jobs.find(({ id }) => id === 'other')!;
    const result = await withRegistrationThread(
      selected.agentStorage,
      selected.scope,
      () => acknowledgeCodexAutomation(pluginData, plan.digest, undefined, deps()),
      [automationThreadSelection(other, 'codex')!.key],
    );
    assert.equal(result.status, 'verified');
  });

  it('should recover successful writes despite unrelated edits and manifest comments', async () => {
    const unrelated = parseSavedAutomation(
      await capture('project'),
      'agent-system-196-paused-fixture',
    ).definition;
    await nativeWrite(unrelated, 'personal');
    const plan = await inspect();
    await prepareCodexAutomation(pluginData, plan.digest, inputs(), deps());
    await nativeWrite(plan.actions[0]!.expected);
    await nativeWrite({ ...unrelated, prompt: 'An edited personal task.' }, 'personal');
    await writeFile(
      join(workspace, 'agent.yaml'),
      (await readFile(join(workspace, 'agent.yaml'), 'utf8')) + '\n# unrelated comment\n',
    );
    await acknowledgeCodexAutomation(pluginData, plan.digest, undefined, deps());
    assert.equal((await inspect()).status, 'aligned');
    assert.equal(
      (await readCodexAutomations(codexHome)).find((item) => item.id === 'personal')?.definition
        .prompt,
      'An edited personal task.',
    );
  });

  it('should cancel failed creates and updates despite unrelated edits', async () => {
    const unrelated = parseSavedAutomation(
      await capture('project'),
      'agent-system-196-paused-fixture',
    ).definition;
    await nativeWrite(unrelated, 'personal');
    for (const mode of ['create', 'update']) {
      const plan = await inspect();
      assert.equal(plan.actions[0]?.mode, mode);
      await prepareCodexAutomation(pluginData, plan.digest, inputs(), deps());
      await nativeWrite({ ...unrelated, prompt: `Personal edit during ${mode}.` }, 'personal');
      await cancelCodexAutomation(pluginData, plan.digest, deps());
      assert.equal((await inspect()).status, 'requires-native-app-sync');
      await syncOne();
      await manifest(job().replace('Review this workspace.', 'Updated review.'));
    }
  });

  it('should retain pending creates when an unattributed native job appears', async () => {
    const plan = await inspect();
    await prepareCodexAutomation(pluginData, plan.digest, inputs(), deps());
    await nativeWrite({
      ...plan.actions[0]!.expected,
      prompt: 'A truncated prompt without its marker.',
    });
    await assert.rejects(
      cancelCodexAutomation(pluginData, plan.digest, deps()),
      rejectsCode('automation-cancel-recovery-required'),
    );
    assert.equal((await inspect()).status, 'blocked');
  });

  it('should recover older pending journals without discarding their ownership state', async () => {
    for (const completed of [false, true]) {
      const plan = await inspect();
      const before = await readCodexAutomations(codexHome);
      await prepareCodexAutomation(pluginData, plan.digest, inputs(), deps());
      const { ledger, writeLedger } = await ownership();
      delete ledger.pending!.targetBefore;
      ledger.pending!.beforeHash = automationHash(before);
      ledger.pending!.othersHash = automationHash(before);
      await writeLedger(ledger);
      if (completed) {
        await nativeWrite(plan.actions[0]!.expected);
        await manifest(job().replace('Review this workspace.', 'Updated review.'));
        await acknowledgeCodexAutomation(pluginData, plan.digest, undefined, deps());
      } else await cancelCodexAutomation(pluginData, plan.digest, deps());
      assert.equal((await inspect()).status, 'requires-native-app-sync');
    }
  });

  it('should retain pending updates when their target changes or its marker is duplicated', async () => {
    await syncOne();
    await manifest(job().replace('Review this workspace.', 'Updated review.'));
    const plan = await inspect();
    await prepareCodexAutomation(pluginData, plan.digest, inputs(), deps());
    await nativeWrite({ ...plan.actions[0]!.expected, prompt: 'A divergent target.' });
    await assert.rejects(
      cancelCodexAutomation(pluginData, plan.digest, deps()),
      rejectsCode('automation-cancel-recovery-required'),
    );
    await nativeWrite(plan.actions[0]!.expected);
    await nativeWrite(
      {
        ...plan.actions[0]!.expected,
        prompt: `${plan.actions[0]!.expected.prompt}\nCopied marker.`,
      },
      'duplicate',
    );
    await assert.rejects(
      acknowledgeCodexAutomation(pluginData, plan.digest, undefined, deps()),
      rejectsCode('automation-readback-diverged'),
    );
  });
});
