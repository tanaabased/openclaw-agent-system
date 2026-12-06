import { Type } from 'typebox';
import { Value } from 'typebox/value';
import { defaultManagedGroup } from '../utils/managed-group-name.ts';
import { nativeObject } from '../utils/native-object.ts';
import { automationHash } from './automation-hash.ts';
import {
  readCodexAutomations,
  type SavedAutomation,
} from './automations/codex-automation-state.ts';
import {
  codexNotificationResetAutomation,
  codexNotificationResetPickupAutomation,
  replaceCodexNotificationCoordinator,
} from './automations/codex-automations.ts';
import { type DispatchRecord } from './tasks/dispatch/codex-dispatch-state.ts';
import { type CodexIntakeDependencies } from './codex-intake.ts';
import { connectCodexGitHub } from './codex-github-client.ts';
import { selectCodexTaskContext } from './tasks/context/codex-task-context.ts';
import notificationResetBaseline from './notification-reset-baseline.ts';
import observeResetThread from './codex-reset-observation.ts';
import codexRetirementNative from './tasks/retirement/codex-retirement-native.ts';
import { codexSidebarJournal } from './storage/codex-storage.ts';
import { sidebarReceiptSchema } from './codex-sidebar-journal.ts';
import {
  codexThreadAdapter,
  CodexThreadRpcError,
  connectCodexThreads,
} from './codex-thread-client.ts';
import waitForCodexWorktreeRemoval from './tasks/retirement/codex-worktree-removal.ts';
import {
  agentCommandAuthorityEnvironmentName,
  agentCommandCapabilityEnvironmentName,
} from './command-authority.ts';
import { issuePickupAutomationId } from './automations/issue-pickup-jobs.ts';
import { dispatchAdmission, managedIssueState } from './tasks/managed-issue.ts';
import {
  notificationResetResources,
  resetInventoryRevision,
  encodeResetInventory,
  type ResetInventory,
} from './notification-reset-inventory.ts';
import notificationResetPickup from './notification-reset-pickup.ts';
import NotificationResetStore, {
  type NotificationResetRecord,
} from './notification-reset-state.ts';
import resetNotifications, {
  previewNotificationReset,
  type NotificationResetAdapter,
} from './notification-reset.ts';

const schema = Type.Object(
  {
    agent: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
    all: Type.Optional(Type.Boolean()),
    yes: Type.Optional(Type.Boolean()),
    purge: Type.Optional(Type.Boolean()),
    fresh: Type.Optional(Type.Boolean()),
    confirmation: Type.Optional(Type.String()),
    nativeInventory: Type.Optional(Type.Unknown()),
    placementReceipt: Type.Optional(sidebarReceiptSchema),
  },
  { additionalProperties: false },
);

interface Dependencies extends CodexIntakeDependencies {
  caller?: string;
  threads?: typeof connectCodexThreads;
  automation?: typeof codexNotificationResetAutomation;
  pickupAutomation?: typeof codexNotificationResetPickupAutomation;
  replaceCoordinator?: typeof replaceCodexNotificationCoordinator;
}

/** a bound Codex workspace has one agent; all means that binding, never other installations. */
export default async function runCodexNotificationReset(
  pluginData: string,
  input: unknown,
  deps: Dependencies = {},
) {
  if (
    process.env[agentCommandAuthorityEnvironmentName] ||
    process.env[agentCommandCapabilityEnvironmentName] ||
    (process.env.CODEX_THREAD_ID && process.env.OPENCLAW_STATE_DIR)
  )
    throw new Error('notification-reset-operator-required');
  if (!Value.Check(schema, input) || (input.all && input.agent?.length))
    throw new Error('notification-reset-options-invalid');
  if (!input.all && !input.agent?.length)
    throw new Error('notification-reset-explicit-bound-agent-required');
  const current = await selectCodexTaskContext(pluginData, deps, { inspectionOnly: true });
  if (!input.all && (input.agent?.length !== 1 || input.agent[0] !== current.agentId))
    throw new Error('notification-reset-explicit-bound-agent-required');
  const journal = current.journal;
  const store = new NotificationResetStore(
    current.store.location.scope,
    current.store.agentStorage,
  );
  const retained = await store.read();
  const parse = (record: NotificationResetRecord) =>
    JSON.parse(record.inventory) as Omit<ResetInventory, 'records'> & { records: DispatchRecord[] };
  const records = retained ? parse(retained).records : (await journal.read()).records;
  const caller = deps.caller ?? process.env.CODEX_THREAD_ID;
  if (
    caller &&
    records.some((record) =>
      [record.threadId, record.receiptThreadId, record.sourceThreadId].includes(caller),
    )
  )
    throw new Error('notification-reset-operator-required');
  const withNative = async <T>(
    run: (connection: Awaited<ReturnType<typeof connectCodexThreads>>) => Promise<T>,
  ) => {
    const connection = await (deps.threads ?? connectCodexThreads)(
      current.workspace,
      current.codexHome,
    );
    try {
      return await run(connection);
    } finally {
      await connection.close();
    }
  };
  const observe = async (record: NotificationResetRecord) =>
    withNative(async ({ request }) => {
      const saved = JSON.parse(record.automation) as SavedAutomation;
      const sources = new Set(parse(record).records.map(({ sourceThreadId }) => sourceThreadId));
      if ('targetThreadId' in saved.definition) sources.add(saved.definition.targetThreadId);
      for (const threadId of sources) {
        // only the coordinator belongs to the bound workspace; manual launch origins may differ.
        if (
          'targetThreadId' in saved.definition &&
          threadId === saved.definition.targetThreadId &&
          !(await codexThreadAdapter(request, current.workspace).lookup(threadId))
        )
          continue;
        let thread: unknown;
        try {
          ({ thread } = await request('thread/read', { threadId, includeTurns: false }));
        } catch (error) {
          if (
            error instanceof CodexThreadRpcError &&
            error.code === -32600 &&
            error.message === `no rollout found for thread id ${threadId}`
          )
            continue;
          throw error;
        }
        if (!nativeObject(thread) || thread.id !== threadId || !nativeObject(thread.status))
          throw new Error('notification-reset-coordinator-observation-unavailable');
        if (!['idle', 'notLoaded'].includes(String(thread.status.type))) return false;
        const turns = await request('thread/turns/list', {
          threadId,
          itemsView: 'notLoaded',
          sortDirection: 'desc',
          limit: 1,
        });
        if (!Array.isArray(turns.data))
          throw new Error('notification-reset-coordinator-observation-unavailable');
        const last = turns.data[0];
        if (
          last &&
          (!nativeObject(last) ||
            !['completed', 'failed', 'interrupted'].includes(String(last.status)) ||
            typeof last.completedAt !== 'number' ||
            !Number.isFinite(last.completedAt) ||
            last.completedAt <= 0)
        )
          return false;
      }
      for (const entry of parse(record).records) {
        const thread = await observeResetThread(request, entry);
        if (!entry.threadId && !entry.worktree && !entry.receiptThreadId && !thread) continue;
        if (!entry.threadId || !entry.worktree)
          throw new Error('notification-reset-native-creation-unresolved');
        if (!thread || thread.cwd !== entry.worktree)
          throw new Error('notification-reset-native-identity-changed');
        if (!['idle', 'notLoaded'].includes(thread.status) || !thread.turnEnded) return false;
      }
      return true;
    });
  const automation = async (pickup = false) => {
    const saved = pickup
      ? await (deps.pickupAutomation ?? codexNotificationResetPickupAutomation)(pluginData, deps)
      : await (deps.automation ?? codexNotificationResetAutomation)(pluginData, deps);
    if (!saved) return;
    if (
      caller &&
      'targetThreadId' in saved.definition &&
      saved.definition.targetThreadId === caller
    )
      throw new Error('notification-reset-operator-required');
    return saved;
  };
  const toggle = async (record: NotificationResetRecord, restore: boolean, pickup: boolean) => {
    const before = JSON.parse(record.automation) as SavedAutomation;
    const actual = await automation(pickup);
    if (!actual) throw new Error('notification-reset-automation-missing');
    const withoutStatus = (job: SavedAutomation) => ({
      ...job,
      definition: { ...job.definition, status: 'PAUSED' },
    });
    if (automationHash(withoutStatus(actual)) !== automationHash(withoutStatus(before)))
      throw new Error('notification-reset-automation-changed');
    const status = restore ? before.definition.status : 'PAUSED';
    if (actual.definition.status === status) return { status: 'done' as const };
    return {
      status: 'native-action' as const,
      code: 'notification-reset-automation-action-required',
      request: {
        tool: 'automation_update',
        arguments: { ...actual.definition, id: actual.id, mode: 'update', status },
      },
      instruction:
        'execute this native update once, then rerun notifications reset with the same selection to verify saved state',
    };
  };
  const participant = (pickup: boolean): NotificationResetAdapter => ({
    inventoryRevision: () => resetInventoryRevision(journal),
    fence: (run) => current.store.exclusive(() => journal.exclusive(() => run(), true)),
    snapshot: async () => {
      const records = (await journal.read()).records;
      const state =
        managedIssueState(await current.store.read(), records) ??
        (await notificationResetBaseline({
          scope: current.store.location.scope,
          workspace: current.workspace,
          agentId: current.agentId,
          policy: current.policy,
          identity: async () =>
            (
              await (deps.connect ?? connectCodexGitHub)(
                current.workspace,
                AbortSignal.timeout(30_000),
              )
            ).identity,
        }));
      if (state.agentId !== current.agentId || state.workspaceDir !== current.workspace)
        throw new Error('notification-reset-scope-changed');
      const contents = { intake: state, records };
      const saved = await automation(pickup);
      if (!saved) throw new Error('notification-reset-automation-missing');
      if (saved.definition.kind !== 'heartbeat')
        throw new Error('notification-reset-coordinator-missing');
      return {
        runtime: 'codex',
        agentId: current.agentId,
        workspace: current.workspace,
        scope: current.store.location.scope,
        automation: JSON.stringify(saved),
        inventory: encodeResetInventory(contents),
        resources: [
          {
            id: `coordinator:${saved.definition.targetThreadId}`,
            kind: 'coordinator',
            description: saved.definition.targetThreadId,
            identity: saved.id,
            details: [
              'archive the notification conversation and create a fresh coordinator; reconnect the paused schedule',
            ],
            state: 'pending',
          },
          ...(input.purge && !pickup ? notificationResetResources(contents) : []),
        ],
      };
    },
    pause: (record) => toggle(record, false, pickup),
    idle: async (record) =>
      (await observe(record))
        ? { status: 'done' }
        : {
            status: 'waiting',
            code: 'notification-reset-turns-active',
            instruction:
              'wait for managed turns to finish, then repeat the same reset; do not abort turns automatically',
          },
    clear: async (record) => {
      await journal.reset(record.id);
    },
    baseline: async (record) => {
      await current.store.reset(record.baselineAt!, parse(record).intake);
    },
    coordinator: async (record) => {
      const before = JSON.parse(record.automation) as SavedAutomation;
      if (before.definition.kind !== 'heartbeat')
        throw new Error('notification-reset-coordinator-missing');
      const id = before.definition.targetThreadId;
      const archive = await withNative(async ({ request }) => {
        const thread = await codexThreadAdapter(request, current.workspace).lookup(id);
        if (!thread || thread.archived) return;
        if ((await automation(pickup))?.definition.status !== 'PAUSED')
          throw new Error('notification-reset-pause-required');
        const ui = input.nativeInventory;
        if (
          !nativeObject(ui) ||
          ui.schemaVersion !== 4 ||
          !Array.isArray(ui.pinnedThreads) ||
          !Array.isArray(ui.unavailableHosts) ||
          ui.unavailableHosts.includes('local') ||
          !Array.isArray(ui.unavailableSources) ||
          ui.unavailableSources.includes('codex')
        )
          return {
            status: 'incomplete' as const,
            code: 'notification-reset-native-inventory-required',
            instruction:
              'read native list_threads and supply its complete result as nativeInventory when repeating this reset',
          };
        if (ui.pinnedThreads.some((row) => !nativeObject(row) || row.id === id))
          throw new Error('notification-reset-resource-protected');
        const jobs = await readCodexAutomations(current.codexHome);
        if (
          jobs.some(
            (job) =>
              job.id !== before.id &&
              'targetThreadId' in job.definition &&
              job.definition.targetThreadId === id,
          )
        )
          throw new Error('notification-reset-resource-protected');
        const { thread: observed } = await request('thread/read', {
          threadId: id,
          includeTurns: false,
        });
        if (
          !nativeObject(observed) ||
          !nativeObject(observed.status) ||
          !['idle', 'notLoaded'].includes(String(observed.status.type))
        )
          return { status: 'waiting' as const, code: 'notification-reset-turns-active' };
        return {
          status: 'native-action' as const,
          request: {
            tool: 'set_thread_archived',
            arguments: { threadId: id, archived: true, hostId: 'local' },
          },
          instruction:
            'archive this notification chat once, then repeat the same reset to verify and replace it',
        };
      });
      if (archive) return archive;
      const replacement = await (deps.replaceCoordinator ?? replaceCodexNotificationCoordinator)(
        pluginData,
        before,
        deps,
        { nativeInventory: input.nativeInventory, placementReceipt: input.placementReceipt },
        pickup ? issuePickupAutomationId : undefined,
      );
      if (replacement.status !== 'done') return replacement;
      const saved = JSON.parse(replacement.automation) as SavedAutomation;
      if (saved.definition.kind !== 'heartbeat')
        throw new Error('notification-reset-coordinator-missing');
      const journal = await codexSidebarJournal(pluginData, current.codexHome, defaultManagedGroup);
      const pending = (await journal.read()).pending;
      const receipt =
        pending?.digest === input.placementReceipt?.digest ? input.placementReceipt : undefined;
      const placement = await journal.apply(
        `reset:${current.store.location.scope}`,
        input.nativeInventory,
        saved.definition.targetThreadId,
        receipt,
      );
      return placement.status === 'done' ? replacement : placement;
    },
    restore: (record) => toggle(record, true, pickup),
    purge: async (record, resource) => {
      const inventory = parse(record);
      const entry = inventory.records.find(({ id }) => id === resource.identity);
      if (!entry) throw new Error('notification-reset-resource-identity-missing');
      const item = dispatchAdmission(entry, inventory.intake.records);
      if (!item) throw new Error('notification-reset-intake-identity-missing');
      if (resource.kind === 'pull-request')
        throw new Error('notification-reset-remote-effect-forbidden');
      if (resource.kind === 'worktree') {
        if (await waitForCodexWorktreeRemoval(entry.worktree!)) return { status: 'done' };
        return {
          status: 'incomplete',
          code: 'notification-reset-native-worktree-removal-required',
          instruction:
            'the managed worktree remains after waiting 30 seconds for native cleanup; retry the same reset if cleanup is still running, or use native worktree controls in its owning Codex chat if it is stuck; its recovery inventory is retained',
        };
      }
      return withNative(async ({ request }) => {
        const thread = await observeResetThread(request, entry);
        if (!thread) throw new Error('notification-reset-native-identity-changed');
        if (thread.archived) return { status: 'done' };
        if (!(await observe(record)))
          return { status: 'waiting', code: 'notification-reset-turns-active' };
        const ui = input.nativeInventory;
        if (
          !nativeObject(ui) ||
          ui.schemaVersion !== 4 ||
          !Array.isArray(ui.pinnedThreads) ||
          !Array.isArray(ui.unavailableHosts) ||
          ui.unavailableHosts.includes('local') ||
          !Array.isArray(ui.unavailableSources) ||
          ui.unavailableSources.includes('codex')
        )
          return {
            status: 'incomplete',
            code: 'notification-reset-native-inventory-required',
            instruction:
              'read native list_threads and supply its complete result as nativeInventory when repeating this reset',
          };
        if (ui.pinnedThreads.some((row) => !nativeObject(row) || row.id === entry.threadId))
          throw new Error('notification-reset-resource-protected');
        const jobs = await readCodexAutomations(current.codexHome);
        if (
          jobs.some(
            (job) =>
              ('targetThreadId' in job.definition &&
                job.definition.targetThreadId === entry.threadId) ||
              job.cwds?.includes(entry.worktree!),
          )
        )
          throw new Error('notification-reset-resource-protected');
        const owners = new Set(
          inventory.records
            .filter((row) => row.worktree === entry.worktree)
            .map((row) => row.threadId!),
        );
        if (
          (await codexRetirementNative(request).worktreeUsers(entry.worktree!, owners)).some(
            (id) => !owners.has(id),
          )
        )
          throw new Error('notification-reset-worktree-shared');
        return {
          status: 'native-action',
          request: {
            tool: 'set_thread_archived',
            arguments: { threadId: entry.threadId, archived: true, hostId: 'local' },
          },
          instruction: 'execute this native archive once, then rerun the same reset to verify it',
        };
      });
    },
  });
  const adapter = notificationResetPickup(participant(false), participant(true), async () =>
    (await automation(true)) ? participant(true).snapshot() : undefined,
  );
  const preview = await previewNotificationReset(
    store,
    adapter,
    input.purge === true,
    input.fresh === true,
  );
  const confirmation = automationHash([preview.purge, preview.fingerprint]);
  if (
    input.confirmation &&
    (!preview.continuing || preview.restarting) &&
    input.confirmation !== confirmation
  )
    throw new Error('notification-reset-preview-changed');
  if (!input.yes)
    return {
      status: 'confirmation-required',
      confirmation,
      agentId: preview.agentId,
      workspace: preview.workspace,
      purge: preview.purge,
      continuing: preview.continuing,
      fresh: preview.fresh,
      jobs: ['github-issue-assignment', ...(preview.pickup ? [issuePickupAutomationId] : [])],
      resources: preview.resources,
      instruction:
        'confirm the selection, then repeat notifications reset with yes:true; both installed notification jobs pause and managed turns must finish before reset',
    };
  return resetNotifications({ store, adapter, preview });
}
