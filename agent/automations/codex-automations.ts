import { reviewBaseline } from './review-baseline.ts';
import { reviewAutomationId } from './review-jobs.ts';
import { withRegistrationThread } from '../storage/automation-backend.ts';
import {
  readCodexAutomationSnapshot as snapshot,
  ledgerSchema,
  type Ledger,
  type CodexAutomationDependencies,
} from './codex-automation-snapshot.ts';
import { issuePickupAutomationId } from './issue-pickup-jobs.ts';
import automationReportName from './automation-report-name.ts';
import { retirementConfirmationWindowMs } from './automation-retirement-confirmation.ts';

import { Value } from 'typebox/value';

import { intakeLocation } from '../../channels/github/intake/record-store.ts';
import { inspectSelectedCodexPickup } from './codex-pickup-readiness.ts';
import { inspectSelectedCodexPickupActivation } from './codex-automation-activation.ts';
import assignmentIntakePolicy from './assignment-intake-policy.ts';
import { AutomationError, CodexAutomationError } from './automation-errors.ts';
import { automationHash } from '../automation-hash.ts';
import AutomationThreads, {
  AutomationThreadSettingsError,
  AutomationThreadSettingsHandoff,
  type AutomationThreadModelObservation,
} from './automation-threads.ts';
import { automationThreadSelection } from './automation-thread-selection.ts';
import planCodexAutomations, {
  codexAutomationMarker,
  ownedCodexAutomations,
  savedMatches,
  verifyThread,
  type CodexAutomationAction,
  type CodexAutomationInputs,
  type CodexAutomationPlan,
} from './codex-automation-plan.ts';
import {
  parseAutomationReceipt,
  readCodexAutomationDefaults,
  readCodexAutomations,
  type SavedAutomation,
} from './codex-automation-state.ts';
import { intakeAutomationId } from './codex-intake-policy.ts';
import {
  preflightCodexIntake,
  prepareCodexPickupEnrollment,
  runCodexIntake,
} from '../codex-intake.ts';
import { codexSidebarJournal } from '../storage/codex-storage.ts';
import {
  type default as CodexSidebarJournal,
  type SidebarEffect,
} from '../codex-sidebar-journal.ts';
import { sidebarSections } from '../codex-sidebar-placement.ts';
import { codexThreadAdapter, connectCodexThreads } from '../codex-thread-client.ts';

class SidebarPending extends AutomationError {
  constructor(readonly effect: Exclude<SidebarEffect, { status: 'done' }>) {
    super('automation-thread-group-drift');
  }
}

async function resolveThreads(
  selected: Awaited<ReturnType<typeof snapshot>>,
  inputs: CodexAutomationInputs,
  apply = false,
  doctorPlacement?: { unavailable: boolean; mismatched: Set<string> },
) {
  const jobs = selected.jobs.filter(
    (job) => job.runtimes.includes('codex') && automationThreadSelection(job, 'codex'),
  );
  if (!jobs.length) return new Map<string, { id: string }>();
  const explicitIds = new Set<string>();
  for (const job of jobs) {
    const selection = automationThreadSelection(job, 'codex')!;
    if (!selection.managed) {
      try {
        await verifyThread(inputs.threads ?? [], selection.exact!, selected.workspace);
      } catch (error) {
        if (error instanceof CodexAutomationError) error.automationId = job.id;
        throw error;
      }
      explicitIds.add(selection.exact!);
    }
  }
  let sections: ReturnType<typeof sidebarSections>;
  try {
    sections = sidebarSections(inputs.nativeInventory);
  } catch (error) {
    if (
      !doctorPlacement ||
      !(error instanceof Error) ||
      error.message !== 'automation-sidebar-inventory-required'
    )
      throw error;
    doctorPlacement.unavailable = true;
    sections = [];
  }
  const journals = new Map<string, CodexSidebarJournal>();
  const destinations = new Map<string, string | undefined>();
  const pendingGroups = new Set<string>();
  for (const job of doctorPlacement?.unavailable ? [] : jobs) {
    const selection = automationThreadSelection(job, 'codex')!;
    const group = selection.group!;
    if (journals.has(group)) continue;
    const journal = await codexSidebarJournal(selected.root, selected.codexHome, group);
    const { placement, state } = await journal.inspect(
      inputs.nativeInventory,
      selection.exact ?? 'pending',
      inputs.placementReceipt,
    );
    if (state.pending) pendingGroups.add(group);
    journals.set(group, journal);
    destinations.set(group, placement.sectionId);
  }
  let connection =
    selected.dependencies.threadAdapter ||
    jobs.every((job) => !automationThreadSelection(job, 'codex')!.managed)
      ? undefined
      : await connectCodexThreads(selected.workspace, selected.codexHome);
  try {
    const adapter =
      selected.dependencies.threadAdapter ??
      codexThreadAdapter(
        (method, params) => connection!.request(method, params),
        selected.workspace,
        async (id) => {
          await connection!.close();
          connection = await connectCodexThreads(selected.workspace, selected.codexHome);
          return connection.request('thread/resume', { threadId: id });
        },
        async (id) => {
          await connection!.close();
          connection = await connectCodexThreads(selected.workspace, selected.codexHome);
          return connection.request('thread/read', { threadId: id, includeTurns: false });
        },
      );
    const lookup = async (id: string, fresh = false) => {
      const native = explicitIds.has(id)
        ? { id }
        : await (fresh && adapter.lookupFresh ? adapter.lookupFresh(id) : adapter.lookup(id));
      if (!native) return native;
      const section = sections.find(
        (section) =>
          section.itemKeys.includes(`codex:thread:local:${id}`) &&
          destinations.get(section.name) === section.sectionId,
      );
      return {
        ...native,
        group: section && !pendingGroups.has(section.name) ? section.name : undefined,
      };
    };
    const threads = new AutomationThreads(
      { scope: selected.scope, runtime: 'codex' },
      {
        ...adapter,
        lookup,
        lookupFresh: (id) => lookup(id, true),
        verifySettingsTurn: async (native) => {
          const thread = await verifyThread(
            inputs.threads ?? [],
            native.id,
            selected.workspace,
          ).catch(() => {
            throw new AutomationError('automation-thread-verification-required');
          });
          if (thread.status.type !== 'idle')
            throw new AutomationError('automation-thread-settings-busy');
        },
        setGroup: async (id, group) => {
          const journal = journals.get(group)!;
          const state = await journal.read();
          const receipt =
            state.pending?.digest === inputs.placementReceipt?.digest
              ? inputs.placementReceipt
              : undefined;
          const effect = await journal.apply(selected.scope, inputs.nativeInventory, id, receipt);
          if (effect.status !== 'done') throw new SidebarPending(effect);
          pendingGroups.delete(group);
        },
      },
      selected.agentStorage,
    );
    const bindings = apply
      ? await threads.resolve(jobs, true)
      : await threads.inspectSchedules(
          jobs,
          doctorPlacement &&
            ((id, matches) => {
              if (!doctorPlacement.unavailable && !matches) doctorPlacement.mismatched.add(id);
            }),
        );
    if (apply) {
      // retain the verified destination even when the chat was already correctly placed.
      for (const job of jobs) {
        const group = automationThreadSelection(job, 'codex')!.group!;
        const journal = journals.get(group)!;
        const state = await journal.read();
        if (state.sectionId === destinations.get(group) && !state.pending) continue;
        const effect = await journal.apply(
          selected.scope,
          inputs.nativeInventory,
          bindings.get(job.id)!.id,
        );
        if (effect.status !== 'done') throw new SidebarPending(effect);
      }
    }
    return bindings;
  } finally {
    await connection?.close();
  }
}

function inspectMigrationRetirements(
  selected: Awaited<ReturnType<typeof snapshot>>,
  saved: SavedAutomation[],
) {
  const { ledger, workspace } = selected;
  const savedById = new Map(saved.map((item) => [item.id, item]));
  const owners = new Map(ledger.records.map(({ nativeId, id }) => [nativeId, id]));
  const pending = ledger.pending;
  // only an exact create readback absent at preparation can claim a retired native ID.
  if (pending?.action.mode === 'create' && pending.targetBefore && ledger.retired?.length) {
    const { action } = pending;
    const [candidate, duplicate] = pendingTargets(saved, selected.scope, action);
    if (
      candidate &&
      !duplicate &&
      !pending.targetBefore.nativeIds.includes(candidate.id) &&
      savedMatches(candidate, action.expected, workspace)
    ) {
      const owner = owners.get(candidate.id);
      if (owner !== undefined && owner !== action.manifestId)
        throw new CodexAutomationError('automation-retired-job-diverged');
      owners.set(candidate.id, action.manifestId);
    }
  }
  const replacements = new Set(ledger.records.map(({ id }) => id));
  const awaitingConfirmation: Ledger['records'] = [];
  const findings: CodexAutomationPlan['findings'] = [];
  const now = (selected.dependencies.now ?? Date.now)();
  let presentCount = 0;
  // migration acknowledgments append in order; a later paused copy also proves replacement.
  for (const retired of (ledger.retired ?? []).toReversed()) {
    const { id, nativeId, definition } = retired;
    const owner = owners.get(nativeId);
    // confirmed history may share its ID with a newer incarnation of the same declaration.
    const actual = owner === undefined ? savedById.get(nativeId) : undefined;
    if (
      (owner !== undefined && (owner !== id || !retired.retired)) ||
      definition.status !== 'PAUSED' ||
      (actual && (retired.retired || !savedMatches(actual, definition, workspace))) ||
      (!actual && !retired.retired && !replacements.has(id))
    )
      throw new CodexAutomationError('automation-retired-job-diverged');
    owners.set(nativeId, id);
    replacements.add(id);
    if (actual) {
      presentCount++;
    } else if (!retired.retired) {
      awaitingConfirmation.push(retired);
      findings.push({ id, nativeId, code: 'automation-retirement-pending' });
    } else if (now - retired.retired.atMs < retirementConfirmationWindowMs) {
      findings.push({ id, nativeId, code: 'automation-retired' });
    }
  }
  return { awaitingConfirmation, findings, presentCount };
}

// On rebind, the saved native ID and its registered definition must agree before deletion.
function reboundPlan(selected: Awaited<ReturnType<typeof snapshot>>, saved: SavedAutomation[]) {
  const { scope, ledger, workspace } = selected;
  const owned = ownedCodexAutomations(scope, saved, ledger.records);
  const registrations = [...ledger.records, ...(ledger.retired ?? [])].filter(
    (record) => !record.retired,
  );
  const byId = new Map(registrations.map((record) => [record.nativeId, record]));
  if (
    byId.size !== registrations.length ||
    [...owned].some(([id, item]) => byId.get(item.id)?.id !== id)
  )
    throw new CodexAutomationError('automation-ownership-conflict');
  const actions: CodexAutomationAction[] = [];
  const findings: CodexAutomationPlan['findings'] = [];
  const absent = new Set<string>();
  for (const record of registrations) {
    const { id, nativeId, definition } = record;
    const actual = saved.find((item) => item.id === nativeId);
    if (!actual) {
      absent.add(nativeId);
      findings.push({ id, nativeId, code: 'automation-retirement-pending' });
      continue;
    }
    const marker = codexAutomationMarker(scope, id);
    const expectedMarker = ledger.records.includes(record)
      ? marker
      : marker.replace('Managed by', 'Retired by');
    if (
      !definition.prompt.endsWith(expectedMarker) ||
      !savedMatches(actual, { ...definition, status: actual.definition.status }, workspace)
    )
      throw new CodexAutomationError('automation-ownership-conflict');
    actions.push({
      manifestId: id,
      mode: 'delete',
      id: nativeId,
      expected: actual.definition,
      removed: true,
    });
    findings.push({ id, nativeId, code: 'automation-rebind-deletion-pending' });
  }
  const blocked = absent.size > 0;
  const result: CodexAutomationPlan = {
    status: blocked ? 'blocked' : 'requires-native-app-sync',
    actions: blocked ? [] : actions,
    findings,
    unmanagedCount: saved.length - actions.length,
    digest: automationHash({ scope, target: selected.loaded.digest, ledger, saved }),
    telemetry: { execution: 'unavailable' as const, delivery: 'unavailable' as const },
  };
  return { saved, result, absent };
}

function forgetSchedules(ledger: Ledger, ids: Set<string>): Ledger {
  const keep = (record: Ledger['records'][number]) => record.retired || !ids.has(record.nativeId);
  return {
    ...ledger,
    pending: undefined,
    records: ledger.records.filter(keep),
    retired: ledger.retired?.filter(keep),
  };
}

async function plan(
  selected: Awaited<ReturnType<typeof snapshot>>,
  inputs: CodexAutomationInputs,
  doctor = false,
) {
  const { loaded, workspace, scope, codexHome, ledger } = selected;
  const jobs = selected.jobs;
  const requireComplete = Boolean(
    selected.rebound || ledger.retired?.length || (!selected.cleanupOnly && ledger.records.length),
  );
  const saved =
    jobs.some((job) => job.runtimes.includes('codex')) ||
    ledger.records.length ||
    ledger.retired?.length ||
    ledger.pending
      ? await (selected.dependencies.readAutomations ?? readCodexAutomations)(
          codexHome,
          requireComplete ? { requireComplete } : undefined,
        )
      : [];
  if (selected.rebound && ledger.pending) {
    const { action, digest } = ledger.pending;
    const result: CodexAutomationPlan & { pendingDigest: string } = {
      status: 'blocked',
      digest,
      pendingDigest: digest,
      actions: [],
      findings: [{ id: action.manifestId, code: 'automation-pending-readback-required' }],
      unmanagedCount: saved.filter(
        (item) =>
          !ledger.records.some((record) => record.nativeId === item.id) &&
          !ledger.retired?.some((record) => record.nativeId === item.id) &&
          !pendingTargets([item], scope, action).length,
      ).length,
      telemetry: { execution: 'unavailable', delivery: 'unavailable' },
    };
    return { saved, result };
  }
  if (selected.rebound) return reboundPlan(selected, saved);
  const migration = inspectMigrationRetirements(selected, saved);
  const needsDefaults = jobs.some(
    (job) =>
      job.runtimes.includes('codex') &&
      job.payload.kind === 'prompt' &&
      !automationThreadSelection(job, 'codex') &&
      (!job.overrides.codex?.model || !job.overrides.codex?.effort),
  );
  const defaults = needsDefaults
    ? await readCodexAutomationDefaults(codexHome).catch(() => undefined)
    : undefined;
  let bindings:
    | Map<
        string,
        { id: string; settings?: AutomationThreadModelObservation; settingsCode?: string }
      >
    | undefined;
  let threadSettings: AutomationThreadModelObservation | undefined;
  let threadCode: string | undefined;
  let threadAutomationId: string | undefined;
  const placement = doctor ? { unavailable: false, mismatched: new Set<string>() } : undefined;
  try {
    bindings = await resolveThreads(selected, inputs, false, placement);
  } catch (error) {
    if (error instanceof AutomationError || error instanceof CodexAutomationError)
      threadAutomationId = error.automationId;
    if (error instanceof AutomationThreadSettingsError) threadSettings = error.settings;
    threadCode =
      error instanceof AutomationError || error instanceof CodexAutomationError
        ? error.code
        : error instanceof Error && error.message.startsWith('automation-sidebar-')
          ? error.message
          : 'automation-thread-inspection-failed';
  }
  const refreshIds = new Set<string>();
  if (
    !selected.pickupBlocker &&
    jobs.some((job) => job.id === issuePickupAutomationId && job.enabled) &&
    ledger.records.some((record) => record.id === issuePickupAutomationId)
  ) {
    const findings = await inspectSelectedCodexPickup(
      await selected.pickupStore(),
      assignmentIntakePolicy(loaded.manifest, 'codex')?.policy,
      intakeLocation({
        runtime: 'codex',
        root: selected.root,
        namespace: codexHome,
        workspaceDir: workspace,
        agentId: loaded.manifest.agent.id,
      }).scope,
      () => inspectSelectedCodexPickupActivation(selected),
    );
    if (findings.some((finding) => finding.status === 'drift'))
      refreshIds.add(issuePickupAutomationId);
  }
  const result = await planCodexAutomations({
    scope,
    workspace,
    agentId: loaded.manifest.agent.id,
    manifestDigest: automationHash({
      agent: loaded.manifest.agent.id,
      github: loaded.manifest.github,
      storage: loaded.manifest.storage,
    }),
    jobs,
    saved: selected.cleanupOnly
      ? saved.filter((item) =>
          ledger.records.some(
            (record) => record.id === intakeAutomationId && record.nativeId === item.id,
          ),
        )
      : saved,
    records: selected.cleanupOnly
      ? ledger.records.filter((record) => record.id === intakeAutomationId)
      : ledger.records,
    inputs,
    defaults,
    bindings,
    refreshIds,
    now: new Date(selected.dependencies.now?.() ?? Date.now()),
  });
  result.unmanagedCount = selected.cleanupOnly
    ? saved.length - ledger.records.filter((record) => record.id === intakeAutomationId).length
    : result.unmanagedCount - migration.presentCount;
  const pendingSettings = [...(bindings ?? [])].flatMap(([id, binding]) =>
    binding.settingsCode ? [{ id, code: binding.settingsCode, settings: binding.settings }] : [],
  );
  if (pendingSettings.length) {
    result.findings.push(...pendingSettings);
    if (result.status === 'aligned') result.status = 'requires-native-app-sync';
    result.digest = automationHash({ plan: result.digest, pendingSettings });
  }
  if (selected.policyBlocker) {
    result.findings.push({ id: intakeAutomationId, code: selected.policyBlocker });
    if (!result.actions.length) result.status = 'blocked';
  }
  if (selected.pickupBlocker) {
    result.findings.push({ id: issuePickupAutomationId, code: selected.pickupBlocker });
    if (!result.actions.length) result.status = 'blocked';
  }
  if (threadCode) {
    result.findings.push({
      id: threadAutomationId ?? 'threads',
      code: threadCode,
      ...(threadSettings ? { settings: threadSettings } : {}),
    });
    result.actions = [];
    const synchronizable = new Set([
      'automation-thread-sync-required',
      'automation-thread-replacement-required',
      'automation-thread-name-drift',
      'automation-thread-model-drift',
      'automation-thread-settings-busy',
      'automation-thread-settings-unsupported',
      'automation-thread-group-drift',
      'automation-missing',
      'automation-drift',
      'automation-healthy',
      'automation-disabled',
      'automation-disabled-retained',
      'automation-retired',
      'automation-removal-pending',
      'automation-target-migration-pending',
      'automation-environment-unsupported',
    ]);
    result.status = result.findings.every((finding) => synchronizable.has(finding.code))
      ? 'requires-native-app-sync'
      : 'blocked';
    result.digest = automationHash({
      plan: result.digest,
      threadCode,
      nativeInventory: inputs.nativeInventory,
    });
  }
  if (placement?.unavailable) {
    result.sidebarPlacement = {
      status: 'unavailable',
      code: 'automation-sidebar-inventory-required',
    };
  }
  if (placement?.mismatched.size) {
    result.findings = result.findings.map((finding) =>
      placement.mismatched.has(finding.id) &&
      ['automation-healthy', 'automation-disabled'].includes(finding.code)
        ? { ...finding, code: 'automation-thread-group-drift' }
        : finding,
    );
    for (const id of placement.mismatched) {
      if (
        !result.findings.some(
          (finding) => finding.id === id && finding.code === 'automation-thread-group-drift',
        )
      )
        result.findings.push({ id, code: 'automation-thread-group-drift' });
    }
    if (result.status === 'aligned') result.status = 'requires-native-app-sync';
  }
  result.findings.push(...migration.findings);
  if (migration.awaitingConfirmation.length) {
    result.status = 'blocked';
    result.actions = [];
  }
  if (ledger.pending)
    return {
      saved,
      result: {
        ...result,
        status: 'blocked' as const,
        actions: [],
        findings: [
          ...result.findings,
          { id: ledger.pending.action.manifestId, code: 'automation-pending-readback-required' },
        ],
        pendingDigest: ledger.pending.digest,
      },
    };
  return { saved, result };
}

/** inspect desired and saved settings only; no locks, ledger writes, or scheduled execution. */
export async function inspectCodexAutomations(
  pluginData: string,
  inputs: CodexAutomationInputs = {},
  dependencies: CodexAutomationDependencies = {},
  { doctor = false } = {},
) {
  const selected = await snapshot(pluginData, dependencies);
  const { result, saved } = await plan(selected, inputs, doctor);
  const owned = ownedCodexAutomations(selected.scope, saved, selected.ledger.records);
  return {
    ...result,
    findings: result.findings.map((finding) => ({
      ...finding,
      automationName: automationReportName(
        finding.nativeId === undefined
          ? owned.get(finding.id)?.definition.name
          : selected.ledger.retired?.find(({ nativeId }) => nativeId === finding.nativeId)
              ?.definition.name,
        finding.id,
      ),
    })),
  };
}

/** explicit native conversation sync; schedules remain owned by the desktop app tools. */
export async function syncCodexAutomationThreads(
  pluginData: string,
  digest: string,
  inputs: CodexAutomationInputs = {},
  dependencies: CodexAutomationDependencies = {},
) {
  const initial = await snapshot(pluginData, dependencies);
  return withJournal(initial, async () => {
    const selected = await snapshot(pluginData, dependencies);
    const { result } = await plan(selected, inputs);
    if (selected.scope !== initial.scope || selected.ledger.pending || result.digest !== digest)
      throw new CodexAutomationError('automation-plan-stale-or-blocked');
    const allowed = new Set([
      'automation-thread-sync-required',
      'automation-thread-name-drift',
      'automation-thread-model-drift',
      'automation-thread-settings-busy',
      'automation-thread-settings-unsupported',
      'automation-thread-group-drift',
      'automation-thread-recovery-required',
      'automation-thread-replacement-required',
      'automation-healthy',
      'automation-disabled',
      'automation-disabled-retained',
      'automation-retired',
      'automation-missing',
      'automation-drift',
      'automation-removal-pending',
      'automation-target-migration-pending',
      'automation-environment-unsupported',
    ]);
    if (result.findings.some((finding) => !allowed.has(finding.code)))
      throw new CodexAutomationError('automation-plan-stale-or-blocked');
    const bindings = await resolveThreads(selected, inputs, true).catch((error) => {
      if (error instanceof SidebarPending) return error.effect;
      if (error instanceof AutomationThreadSettingsHandoff)
        return {
          status: 'native-action' as const,
          digest: result.digest,
          request: {
            tool: 'send_message_to_thread' as const,
            arguments: {
              threadId: error.nativeId,
              hostId: 'local' as const,
              model: error.settings.model,
              thinking: error.settings.effort,
              prompt:
                'Agent System Install configuration-only turn. The native send operation supplies this automation chat’s requested model and reasoning settings. This is not a scheduled occurrence. Do not invoke tools, scan or assign issues, resume prior work, change files, or send messages. Reply only: “configuration turn complete.” Install will independently verify the saved settings; do not claim they were verified.',
            },
          },
        };
      throw new CodexAutomationError(
        error instanceof AutomationError ? error.code : 'automation-thread-sync-failed',
      );
    });
    const current = await snapshot(pluginData, dependencies);
    if (current.loaded.digest !== selected.loaded.digest)
      throw new CodexAutomationError('automation-plan-stale-or-blocked');
    if (!(bindings instanceof Map)) return bindings;
    return { status: 'verified', routing: 'per-automation', threads: Object.fromEntries(bindings) };
  });
}

/** operator inventory uses the same saved-state planner as doctor and install. */
export async function listCodexAutomations(
  pluginData: string,
  inputs: CodexAutomationInputs = {},
  dependencies: CodexAutomationDependencies = {},
) {
  const selected = await snapshot(pluginData, dependencies);
  const { saved, result } = await plan(selected, inputs);
  const jobs = selected.jobs;
  const ids = new Set([
    ...jobs.map(({ id }) => id),
    ...selected.ledger.records.map(({ id }) => id),
  ]);
  return {
    runtime: 'codex',
    workspaceDir: selected.workspace,
    ...result,
    jobs: [...ids].map((id) => {
      const declared = jobs.find((job) => job.id === id);
      const record = selected.ledger.records.find((entry) => entry.id === id);
      const actual = record ? saved.find((entry) => entry.id === record.nativeId) : undefined;
      return {
        id,
        declared: Boolean(declared),
        applicable: declared?.runtimes.includes('codex') ?? true,
        enabled: declared?.enabled ?? false,
        nativeId: record?.nativeId ?? null,
        nativeStatus: actual?.definition.status ?? null,
        ...(record?.reviewBaseline && { reviewBaseline: record.reviewBaseline }),
        removed: record?.removed ?? false,
        retired: Boolean(record?.retired),
        findings: result.findings.filter((finding) => finding.id === id),
      };
    }),
  };
}

/** reset may prepare native changes, but only the desktop tool can change a saved schedule. */
export async function codexNotificationResetAutomation(
  pluginData: string,
  dependencies: CodexAutomationDependencies = {},
  jobId = intakeAutomationId,
) {
  const selected = await snapshot(pluginData, dependencies);
  if (selected.rebound) throw new CodexAutomationError('automation-binding-changed');
  if (selected.ledger.pending) throw new Error('notification-reset-automation-operation-pending');
  const record = selected.ledger.records.find(({ id }) => id === jobId);
  if (!record?.nativeId || record.removed) throw new Error('notification-reset-automation-missing');
  const saved = (await readCodexAutomations(selected.codexHome)).find(
    ({ id }) => id === record.nativeId,
  );
  if (
    !saved ||
    !savedMatches(
      saved,
      { ...record.definition, status: saved.definition.status },
      selected.workspace,
    )
  )
    throw new Error('notification-reset-automation-changed');
  return saved;
}
export async function codexNotificationResetPickupAutomation(
  pluginData: string,
  dependencies: CodexAutomationDependencies = {},
) {
  const selected = await snapshot(pluginData, dependencies);
  const record = selected.ledger.records.find((entry) => entry.id === issuePickupAutomationId);
  if (!record || record.removed) return;
  return codexNotificationResetAutomation(pluginData, dependencies, issuePickupAutomationId);
}

/** reset owns paused schedule replacement after native archival; no unrelated jobs. */
export async function replaceCodexNotificationCoordinator(
  pluginData: string,
  before: SavedAutomation,
  dependencies: CodexAutomationDependencies = {},
  inputs: CodexAutomationInputs = {},
  jobId = intakeAutomationId,
) {
  const initial = await snapshot(pluginData, dependencies);
  const targets = initial.jobs.filter(({ id }) => id === jobId);
  return withJournal({ ...initial, jobs: targets }, async () => {
    const selected = await snapshot(pluginData, dependencies);
    if (
      selected.rebound ||
      automationHash(selected.jobs.filter(({ id }) => id === jobId)) !== automationHash(targets)
    )
      throw new CodexAutomationError('automation-binding-changed');
    if (selected.ledger.pending || selected.scope !== initial.scope)
      throw new Error('notification-reset-automation-operation-pending');
    if (before.definition.kind !== 'heartbeat')
      throw new Error('notification-reset-coordinator-missing');
    const record = selected.ledger.records.find(({ id }) => id === jobId);
    const matches = pendingTargets(await readCodexAutomations(selected.codexHome), selected.scope, {
      manifestId: jobId,
      mode: 'update',
      id: before.id,
      expected: before.definition,
      removed: false,
    });
    const actual = matches[0];
    if (
      !record ||
      record.removed ||
      matches.length > 1 ||
      (record.nativeId !== before.id && record.nativeId !== actual?.id) ||
      (actual &&
        (actual.definition.kind !== 'heartbeat' ||
          actual.definition.status !== 'PAUSED' ||
          !savedMatches(
            actual,
            {
              ...before.definition,
              targetThreadId: actual.definition.targetThreadId,
              status: 'PAUSED',
            },
            selected.workspace,
          )))
    )
      throw new Error('notification-reset-automation-changed');
    const jobs = selected.jobs.filter(({ id }) => id === jobId);
    const bindings = await resolveThreads({ ...selected, jobs }, inputs, true).catch((error) => {
      if (error instanceof SidebarPending) return error.effect;
      throw error;
    });
    if (!(bindings instanceof Map)) return bindings;
    const target = bindings.get(jobId)?.id;
    if (!target || target === before.definition.targetThreadId)
      throw new Error('notification-reset-coordinator-not-replaced');
    const definition = { ...before.definition, targetThreadId: target };
    // native chat archival can delete its heartbeat; the reset journal retains the create request.
    if (!actual)
      return {
        status: 'native-action' as const,
        request: {
          tool: 'automation_update',
          arguments: { ...definition, status: 'PAUSED', mode: 'create' },
        },
        instruction: 'create this paused schedule once, then repeat the same reset to verify it',
      };
    if (actual.definition.kind !== 'heartbeat')
      throw new Error('notification-reset-automation-changed');
    if (actual.definition.targetThreadId !== target) {
      if (
        actual.id !== before.id ||
        actual.definition.targetThreadId !== before.definition.targetThreadId
      )
        throw new Error('notification-reset-automation-changed');
      return {
        status: 'native-action' as const,
        request: {
          tool: 'automation_update',
          arguments: { ...definition, status: 'PAUSED', id: before.id, mode: 'update' },
        },
        instruction: 'retarget this paused schedule once, then repeat the same reset to verify it',
      };
    }
    if (jobId === issuePickupAutomationId) {
      const enrollments = await selected.pickupStore();
      const matches = (await enrollments.read()).records.filter(
        (entry) =>
          entry.enrollment.workspaceDir === selected.workspace &&
          entry.enrollment.agentId === selected.loaded.manifest.agent.id &&
          entry.enrollment.runtime === 'codex' &&
          entry.nativeId !== undefined,
      );
      if (
        matches.length > 1 ||
        (!matches.length && before.definition.status === 'ACTIVE') ||
        matches.some((entry) => ![before.id, actual.id].includes(entry.nativeId!))
      )
        throw new Error('issue-pickup-enrollment-missing');
      const enrollment = matches[0];
      if (enrollment && enrollment.nativeId !== actual.id)
        await enrollments.activate(enrollment.enrollment.id, actual.id, before.id);
    }
    record.nativeId = actual.id;
    record.definition = definition;
    await selected.writeLedger(selected.ledger);
    return {
      status: 'done' as const,
      automation: JSON.stringify({ ...before, id: actual.id, definition }),
    };
  });
}

/** no native occurrence or history API is available; never silently create a manual substitute. */
export async function codexAutomationRunGap(
  pluginData: string,
  id: string,
  action: 'run' | 'runs',
  dependencies: CodexAutomationDependencies = {},
) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(id))
    throw new CodexAutomationError('automation-id-invalid');
  const selected = await snapshot(pluginData, dependencies);
  const declared = selected.jobs.find((job) => job.id === id);
  const record = selected.ledger.records.find((entry) => entry.id === id);
  if (!declared && !(action === 'runs' && record))
    throw new CodexAutomationError('automation-id-missing');
  if (declared && !declared.runtimes.includes('codex'))
    throw new CodexAutomationError('automation-runtime-unsupported');
  return {
    runtime: 'codex',
    status: 'unsupported',
    id,
    nativeId: record?.nativeId ?? null,
    code: action === 'run' ? 'automation-run-now-unsupported' : 'automation-history-unavailable',
    telemetry: { execution: 'unavailable', delivery: 'unavailable' },
    ...(action === 'run'
      ? {
          manualTask: {
            requiresExplicitRequest: true,
            schedulerOccurrence: false,
            history: 'separate-task',
            consumesOneShot: false,
            guidance:
              'An explicitly requested manual task is separate from the saved scheduler job and does not prove scheduled execution.',
          },
        }
      : {}),
  };
}

/** serialize journal transitions across app-tool calls; a crash leaves an explicit recovery barrier. */
async function withJournal<T>(
  selected: Awaited<ReturnType<typeof snapshot>>,
  run: () => Promise<T>,
) {
  const keys = selected.jobs.flatMap((job) => {
    const target = job.runtimes.includes('codex') && automationThreadSelection(job, 'codex');
    return target ? [target.key] : [];
  });
  return keys.length
    ? withRegistrationThread(selected.agentStorage, selected.scope, run, keys)
    : run();
}

/** explicit install/sync records verified deletion of undeclared jobs and completed migration copies. */
export async function reconcileCodexAutomationRetirements(
  pluginData: string,
  dependencies: CodexAutomationDependencies = {},
): Promise<void> {
  const initial = await snapshot(pluginData, dependencies);
  await initial.confirmOwner();
  const declared = (selected: typeof initial) =>
    new Set(selected.jobs.filter((job) => job.runtimes.includes('codex')).map(({ id }) => id));
  if (
    (initial.cleanupOnly && !initial.rebound) ||
    initial.ledger.pending ||
    (!initial.ledger.retired?.some((record) => !record.retired) &&
      !initial.ledger.records.some(
        (record) => !record.retired && !declared(initial).has(record.id),
      ))
  )
    return;
  const selected = await snapshot(pluginData, dependencies);
  const initialIds = declared(initial);
  const unchanged = (current: typeof initial) => {
    const currentIds = declared(current);
    return (
      current.rebound === initial.rebound &&
      current.scope === initial.scope &&
      current.cleanupOnly === initial.cleanupOnly &&
      (initial.rebound
        ? current.loaded.digest === initial.loaded.digest
        : initial.ledger.records.every(({ id }) => currentIds.has(id) === initialIds.has(id))) &&
      automationHash(current.ledger) === automationHash(initial.ledger)
    );
  };
  if (!unchanged(selected)) throw new CodexAutomationError('automation-plan-stale-or-blocked');
  const read = dependencies.readAutomations ?? readCodexAutomations;
  const saved = await read(selected.codexHome, { requireComplete: true });
  if (selected.rebound) {
    const { absent } = reboundPlan(selected, saved);
    if (!absent.size) return;
    const fresh = await read(selected.codexHome, { requireComplete: true });
    if (
      automationHash(saved) !== automationHash(fresh) ||
      !unchanged(await snapshot(pluginData, dependencies))
    )
      throw new CodexAutomationError('automation-plan-stale-or-blocked');
    await selected.writeLedger(forgetSchedules(selected.ledger, absent));
    return;
  }
  const owned = ownedCodexAutomations(selected.scope, saved, selected.ledger.records);
  const { awaitingConfirmation } = inspectMigrationRetirements(selected, saved);
  for (const id of owned.keys())
    if (!selected.ledger.records.some((record) => record.id === id))
      throw new CodexAutomationError('automation-ownership-recovery-required');
  const candidates = [];
  const declaredIds = declared(selected);
  for (const record of selected.ledger.records) {
    if (record.retired) {
      if (declaredIds.has(record.id)) throw new CodexAutomationError('automation-retired-id');
      continue;
    }
    const actual = owned.get(record.id);
    if (actual?.id === record.nativeId) continue;
    if (actual || saved.some((item) => item.id === record.nativeId))
      throw new CodexAutomationError('automation-ownership-conflict');
    if (!declaredIds.has(record.id)) candidates.push(record);
  }
  if (!candidates.length && !awaitingConfirmation.length) return;
  // Recheck native absence and declared ownership before committing retirement.
  const fresh = await read(selected.codexHome, { requireComplete: true });
  if (automationHash(fresh) !== automationHash(saved))
    throw new CodexAutomationError('automation-native-snapshot-diverged');
  if (!unchanged(await snapshot(pluginData, dependencies)))
    throw new CodexAutomationError('automation-plan-stale-or-blocked');
  const atMs = (dependencies.now ?? Date.now)();
  for (const record of [...candidates, ...awaitingConfirmation]) {
    record.removed = true;
    record.retired = { atMs, reason: 'native-job-absent' };
  }
  if (!Value.Check(ledgerSchema, selected.ledger))
    throw new CodexAutomationError('automation-ownership-invalid');
  await selected.writeLedger(selected.ledger);
}

function pendingTargets(saved: SavedAutomation[], scope: string, action: CodexAutomationAction) {
  const marker = codexAutomationMarker(scope, action.manifestId);
  return saved.filter((item) => item.id === action.id || item.definition.prompt.includes(marker));
}

/** persist one exact next action before handing it to the native app. */
export async function prepareCodexAutomation(
  pluginData: string,
  digest: string,
  inputs: CodexAutomationInputs = {},
  dependencies: CodexAutomationDependencies = {},
  id?: string,
) {
  const selected = await snapshot(pluginData, dependencies);
  const { saved, result } = await plan(selected, inputs);
  if (
    result.status !== 'requires-native-app-sync' ||
    result.digest !== digest ||
    !result.actions[0]
  ) {
    throw new CodexAutomationError('automation-plan-stale-or-blocked');
  }
  const action =
    id === undefined ? result.actions[0] : result.actions.find((item) => item.manifestId === id);
  if (!action) throw new CodexAutomationError('automation-action-not-found');
  if (
    !selected.rebound &&
    action.manifestId === issuePickupAutomationId &&
    action.expected.status === 'ACTIVE'
  )
    await prepareCodexPickupEnrollment(pluginData, {
      ...dependencies.intake,

      codexHome: selected.codexHome,
      inspectBinding: dependencies.inspectBinding,
    });
  if (
    !selected.rebound &&
    action.manifestId === intakeAutomationId &&
    action.expected.status === 'ACTIVE'
  ) {
    const verified = await preflightCodexIntake(pluginData, {
      ...dependencies.intake,

      codexHome: selected.codexHome,
      inspectBinding: dependencies.inspectBinding,
    });
    const fresh = await snapshot(pluginData, dependencies);
    if (
      verified.manifestDigest !== selected.loaded.digest ||
      fresh.loaded.digest !== selected.loaded.digest ||
      fresh.scope !== selected.scope
    )
      throw new CodexAutomationError('automation-plan-stale-or-blocked');
  }
  const jobs = selected.jobs.filter((job) => job.id === action.manifestId);
  return withJournal({ ...selected, jobs }, async () => {
    const live = await snapshot(pluginData, dependencies);
    if (
      live.scope !== selected.scope ||
      live.loaded.digest !== selected.loaded.digest ||
      live.ledger.pending
    )
      throw new CodexAutomationError('automation-plan-stale-or-blocked');
    if (jobs.some((job) => automationThreadSelection(job, 'codex'))) {
      const checked = await plan(live, inputs);
      if (checked.result.status !== 'requires-native-app-sync' || checked.result.digest !== digest)
        throw new CodexAutomationError('automation-plan-stale-or-blocked');
    }
    const ledger: Ledger = {
      ...selected.ledger,
      binding: {
        workspace: selected.workspace,
        codexHome: selected.codexHome,
        agentId: selected.loaded.manifest.agent.id,
      },
      pending: {
        digest,
        manifestDigest: selected.loaded.digest,
        action,
        targetBefore: {
          hash: automationHash(pendingTargets(saved, selected.scope, action)),
          nativeIds: saved.map((item) => item.id),
        },
      },
    };
    await selected.writeLedger(ledger);
    return {
      status: 'prepared',
      digest,
      request: {
        mode: action.review ? `suggested_${action.mode}` : action.mode,
        ...(action.id ? { id: action.id } : {}),
        ...(action.mode === 'delete' ? {} : action.expected),
      },
    };
  });
}

/** acknowledge only exact saved state; missing receipts can recover solely from the pending marker. */
export async function acknowledgeCodexAutomation(
  pluginData: string,
  digest: string,
  receipt?: unknown,
  dependencies: CodexAutomationDependencies = {},
) {
  const initial = await snapshot(pluginData, dependencies);
  const expected = initial.ledger.pending;
  if (!expected || expected.digest !== digest)
    throw new CodexAutomationError('automation-pending-stale');
  const jobs = initial.jobs.filter((job) => job.id === expected.action.manifestId);
  return withJournal({ ...initial, jobs }, async () => {
    const selected = await snapshot(pluginData, dependencies);
    const pending = selected.ledger.pending;
    if (
      selected.scope !== initial.scope ||
      !pending ||
      automationHash(pending) !== automationHash(expected)
    )
      throw new CodexAutomationError('automation-pending-stale');
    const { action } = pending;
    const previous =
      action.mode === 'create'
        ? selected.ledger.records.find(({ id }) => id === action.manifestId)
        : undefined;
    const checkRetirements = action.mode === 'create' && Boolean(selected.ledger.retired?.length);
    const saved = await (dependencies.readAutomations ?? readCodexAutomations)(
      selected.codexHome,
      action.mode === 'delete' || previous || checkRetirements
        ? { requireComplete: true }
        : undefined,
    );
    const matches = pendingTargets(saved, selected.scope, action);
    const actual = matches.length === 1 ? matches[0] : undefined;
    const receiptId =
      receipt === undefined ? undefined : parseAutomationReceipt(receipt, action.mode);
    if (action.mode === 'delete') {
      if (
        !action.id ||
        (receiptId && receiptId !== action.id) ||
        !reboundPlan(selected, saved).absent.has(action.id)
      )
        throw new CodexAutomationError('automation-readback-diverged');
      await selected.writeLedger(forgetSchedules(selected.ledger, new Set([action.id])));
      return { status: 'verified', manifestId: action.manifestId, nativeId: action.id, digest };
    }
    if (action.review && (!actual || automationHash(matches) === pending.targetBefore?.hash))
      throw new CodexAutomationError('automation-review-pending');
    if (
      !actual ||
      (action.id && actual.id !== action.id) ||
      (previous && saved.some((item) => item.id === previous.nativeId && item.id !== actual.id)) ||
      (receiptId && receiptId !== actual.id) ||
      !savedMatches(actual, action.expected, selected.workspace)
    ) {
      throw new CodexAutomationError('automation-readback-diverged');
    }
    if (checkRetirements) inspectMigrationRetirements(selected, saved);
    if (
      action.manifestId === intakeAutomationId &&
      action.expected.status === 'ACTIVE' &&
      !selected.cleanupOnly &&
      selected.loaded.digest === pending.manifestDigest &&
      selected.jobs.some((job) => job.id === intakeAutomationId)
    ) {
      const intake = await runCodexIntake(pluginData, true, {
        ...dependencies.intake,

        codexHome: selected.codexHome,
        inspectBinding: dependencies.inspectBinding,
      });
      if (intake.status !== 'ready') throw new CodexAutomationError('intake-activation-blocked');
    }
    if (
      !selected.rebound &&
      action.manifestId === issuePickupAutomationId &&
      action.expected.status === 'ACTIVE'
    ) {
      if (selected.loaded.digest !== pending.manifestDigest)
        throw new CodexAutomationError('automation-plan-stale-or-blocked');
      const enrollment = await prepareCodexPickupEnrollment(pluginData, {
        ...dependencies.intake,

        codexHome: selected.codexHome,
        inspectBinding: dependencies.inspectBinding,
      });
      await (
        await selected.pickupStore()
      ).activate(enrollment.enrollment.id, actual.id, enrollment.nativeId);
    }
    const records = selected.ledger.records.filter((record) => record.id !== action.manifestId);
    const prior = selected.ledger.records.find((record) => record.id === action.manifestId);
    const receiver = selected.loaded.manifest.github?.username;
    const wasActive =
      prior?.nativeId === actual.id && !prior.removed && prior.definition.status === 'ACTIVE';
    const completed = {
      ...(action.manifestId === reviewAutomationId &&
        action.expected.status === 'ACTIVE' &&
        typeof receiver === 'string' && {
          reviewBaseline: reviewBaseline(
            receiver,
            wasActive ? prior.reviewBaseline : undefined,
            (dependencies.now ?? Date.now)(),
            wasActive ? 'upgrade' : 'activation',
          ),
        }),
      id: action.manifestId,
      nativeId: actual.id,
      definition: action.expected,
      removed: action.removed,
    };
    const retired = [...(selected.ledger.retired ?? [])];
    if (action.retire) retired.push(completed);
    else records.push(completed);
    await selected.writeLedger({
      version: 1,
      scope: selected.scope,
      binding: selected.ledger.binding,
      records,
      ...(retired.length ? { retired } : {}),
    });
    return { status: 'verified', manifestId: action.manifestId, nativeId: actual.id, digest };
  });
}

/** abandon a failed request only when its target is unchanged and no create is unaccounted for. */
export async function cancelCodexAutomation(
  pluginData: string,
  digest: string,
  dependencies: CodexAutomationDependencies = {},
) {
  // No conversation handoff: compare the original pending receipt at SQLite commit.
  const selected = await snapshot(pluginData, dependencies);
  const pending = selected.ledger.pending;
  if (!pending || pending.digest !== digest) {
    throw new CodexAutomationError('automation-cancel-recovery-required');
  }
  const recovering =
    pending.action.mode === 'create' &&
    selected.ledger.records.some(({ id }) => id === pending.action.manifestId);
  const saved = await readCodexAutomations(
    selected.codexHome,
    recovering || pending.action.mode === 'delete' ? { requireComplete: true } : undefined,
  );
  const before = pending.targetBefore;
  const unchanged = before
    ? automationHash(pendingTargets(saved, selected.scope, pending.action)) === before.hash &&
      (pending.action.mode !== 'create' ||
        saved.every((item) => before.nativeIds.includes(item.id)))
    : automationHash(saved) === pending.beforeHash;
  if (!unchanged) throw new CodexAutomationError('automation-cancel-recovery-required');
  await selected.writeLedger({ ...selected.ledger, pending: undefined });
  return { status: 'cancelled', digest };
}
