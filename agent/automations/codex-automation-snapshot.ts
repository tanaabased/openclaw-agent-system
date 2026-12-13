import { reviewAutomationId } from './review-jobs.ts';
import { isOpenClawLedger } from './automation-store.ts';
import { realpath } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { Value } from 'typebox/value';
import codexStorageLocation, {
  canonicalCodexHome,
  codexPickupStore,
} from '../storage/codex-storage.ts';
import automationLedgerStorage from '../storage/automation-backend.ts';
import { bindStorage } from '../storage/backend.ts';
import {
  codexScheduleStores,
  requireCurrentStorage,
  verifiedEmptyScheduleOwner,
} from '../storage/storage-lifecycle.ts';
import {
  issuePickupAutomationId,
  issuePickupConfigurationCode,
  issuePickupErrorCode,
} from './issue-pickup-jobs.ts';
import { IntakeError } from '../../channels/github/intake/record-store.ts';
import type { ResolvedAutomation } from '../../manifest/automation-schema.ts';
import type { AgentManifest } from '../../manifest/types.ts';
import { AutomationError, CodexAutomationError } from './automation-errors.ts';
import { automationHash } from '../automation-hash.ts';
import type { AutomationThreadAdapter } from './automation-threads.ts';
import type { readCodexAutomations } from './codex-automation-state.ts';
import { codexIntakeJobs } from './codex-intake-policy.ts';
import type { CodexIntakeDependencies } from '../codex-intake.ts';
import { inspectCodexWorkspaceBinding } from '../identity/codex-workspace-binding.ts';

import {
  validCodexScheduleOwner,
  validateCodexLedger,
  ledgerSchema,
  type Ledger,
} from './codex-automation-ledger.ts';
export { ledgerSchema, type Ledger } from './codex-automation-ledger.ts';

export interface CodexAutomationDependencies {
  codexHome?: string;
  readAutomations?: typeof readCodexAutomations;
  now?: () => number;
  inspectBinding?: typeof inspectCodexWorkspaceBinding;
  threadAdapter?: AutomationThreadAdapter;
  intake?: CodexIntakeDependencies;
}

function hasSchedules(ledger: Ledger) {
  return (
    !!ledger.pending ||
    [...ledger.records, ...(ledger.retired ?? [])].some((record) => !record.retired)
  );
}

export async function readCodexAutomationSnapshot(
  pluginData: string,
  dependencies: CodexAutomationDependencies,
  readOnlyJob?: string,
) {
  const inspection = await (dependencies.inspectBinding ?? inspectCodexWorkspaceBinding)(
    pluginData,
  );
  const codexHome = await canonicalCodexHome(dependencies.codexHome);
  const root = resolve(pluginData);
  if (
    inspection.status !== 'bound' ||
    inspection.preview.status !== 'ready' ||
    inspection.preview.manifest.status !== 'loaded'
  )
    throw new CodexAutomationError('automation-binding-unavailable');
  const bound = inspection.preview.manifest;
  const location = codexStorageLocation(root, bound.manifest);
  const { agent, installation } = await bindStorage(
    bound.manifest.agent.id,
    location,
    bound.manifest.storage?.backend,
  );
  const shared = await requireCurrentStorage(installation);
  const current = await requireCurrentStorage(agent);
  const retained: { ledger: Ledger; agent: typeof agent }[] = [];
  const currentScope = automationHash({
    runtime: 'codex',
    profile: codexHome,
    workspaceDir: inspection.preview.workspaceDir,
    agentId: bound.manifest.agent.id,
  });
  const savedOwner =
    shared.status === 'healthy' ? await installation.readScheduleOwner(codexHome) : undefined;
  const currentAgent = bound.manifest.agent.id;
  for await (const owner of codexScheduleStores(location, savedOwner?.agentId, currentAgent)) {
    if (owner.agentId === currentAgent && current.code === 'agent-storage-missing') continue;
    if (owner.agentId !== currentAgent) await requireCurrentStorage(owner.agent);
    const headers = await owner.agent.listScheduleOwners();
    for (const { scope, savedScope, version, codexHome: home, workspace, agentId } of headers) {
      const header = {
        version,
        scope: savedScope,
        ...(home !== null || workspace !== null || agentId !== null
          ? { binding: { codexHome: home, workspace, agentId } }
          : {}),
      };
      if (!validCodexScheduleOwner(header, scope, owner.agentId))
        throw new CodexAutomationError('automation-ownership-invalid');
      if (scope === currentScope) continue;
      if (
        header.binding &&
        isAbsolute(header.binding.codexHome) &&
        header.binding.codexHome !== codexHome
      ) {
        const ownerHome = await realpath(header.binding.codexHome).catch(
          (error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return resolve(header.binding!.codexHome);
            throw error;
          },
        );
        // aliases of this home are not evidence of unrelated ownership.
        if (ownerHome !== codexHome) continue;
      }
      const value = await automationLedgerStorage('codex', scope, owner.agent).read();
      if (!validCodexScheduleOwner(value, scope, owner.agentId))
        throw new CodexAutomationError('automation-ownership-invalid');
      if (!header.binding && isOpenClawLedger(value)) continue;
      if (!Value.Check(ledgerSchema, value))
        throw new CodexAutomationError('automation-ownership-invalid');
      if (
        value.binding?.codexHome === codexHome &&
        (value.binding.workspace !== inspection.preview.workspaceDir ||
          value.binding.agentId !== bound.manifest.agent.id) &&
        hasSchedules(value)
      )
        retained.push({ ledger: value, agent: owner.agent });
    }
  }
  const previousOwner = retained.sort(
    (a, b) =>
      Number(Boolean(b.ledger.pending)) - Number(Boolean(a.ledger.pending)) ||
      a.ledger.scope.localeCompare(b.ledger.scope),
  )[0];
  const previousLedger = previousOwner?.ledger;
  const previous = previousLedger?.binding;
  const rebound = Boolean(previous);
  let cleanupOnly = rebound;
  const workspace = previous?.workspace ?? inspection.preview.workspaceDir;
  const loaded: { digest: string; manifest: AgentManifest } = previous
    ? {
        digest: automationHash({ target: inspection.preview.workspaceDir, manifest: bound.digest }),
        manifest: { schemaVersion: 1, agent: { id: previous.agentId } },
      }
    : bound;
  const scope = previousLedger?.scope ?? currentScope;
  const agentStorage = previousOwner?.agent ?? agent;
  const storage = automationLedgerStorage('codex', scope, agentStorage);
  let ledger: Ledger;
  try {
    const contents =
      previousLedger ??
      (await storage.read(readOnlyJob === undefined ? undefined : { id: readOnlyJob }));
    const parsed = contents === undefined ? { version: 1, scope, records: [] } : contents;
    ledger = validateCodexLedger(parsed, scope, loaded.manifest.agent.id);
  } catch {
    throw new CodexAutomationError('automation-ownership-invalid');
  }
  const expected = structuredClone(ledger);
  const owner = { scope: codexHome, revision: savedOwner?.revision ?? 0 };
  const pickupStore = () => codexPickupStore(pluginData, bound.manifest);
  let jobs: ResolvedAutomation[] = [];
  let policyBlocker: string | undefined;
  let pickupBlocker: string | undefined;
  if (!cleanupOnly) {
    try {
      jobs = codexIntakeJobs(loaded.manifest, {
        entrypoint: resolve(process.argv[1]!),
        pluginData: root,
      });
      const policy = loaded.manifest.github?.notifications;
      if (policy?.issuePickup) {
        pickupBlocker = issuePickupConfigurationCode(policy);
        if (!pickupBlocker) {
          try {
            await (await pickupStore()).owner();
          } catch (error) {
            pickupBlocker = issuePickupErrorCode(error);
          }
        }
        if (pickupBlocker) jobs = jobs.filter((job) => job.id !== issuePickupAutomationId);
      }
    } catch (error) {
      cleanupOnly = true;
      policyBlocker =
        error instanceof IntakeError || error instanceof AutomationError
          ? error.code
          : 'intake-policy-invalid';
    }
  }
  return {
    loaded,
    workspace,
    codexHome,
    scope,
    agentStorage,
    confirmOwner: async () => {
      if (readOnlyJob !== undefined) throw new CodexAutomationError('automation-ownership-invalid');
      if (shared.status !== 'healthy' || rebound) return;
      const agentId = hasSchedules(ledger) ? currentAgent : verifiedEmptyScheduleOwner;
      // Sync also fences a writer from a previous empty binding, even when both have no jobs.
      if (agentId === verifiedEmptyScheduleOwner || savedOwner?.agentId !== agentId)
        await installation.saveScheduleOwner({ ...owner, agentId });
    },
    updateReviewBaseline: async (
      baseline: NonNullable<Ledger['records'][number]['reviewBaseline']>,
    ) => {
      const record = expected.records[0];
      if (
        rebound ||
        readOnlyJob !== reviewAutomationId ||
        record?.id !== reviewAutomationId ||
        expected.pending?.action.manifestId === reviewAutomationId
      )
        throw new CodexAutomationError('automation-ownership-invalid');
      const next = { ...expected, records: [{ ...record, reviewBaseline: baseline }] };
      validateCodexLedger(next, scope, currentAgent);
      await agentStorage.saveAutomationLedger(
        'codex',
        next,
        expected,
        { ...owner, agentId: currentAgent },
        'review-baseline',
      );
    },
    writeLedger: async (next: Ledger) => {
      if (readOnlyJob !== undefined) throw new CodexAutomationError('automation-ownership-invalid');
      const active = hasSchedules(next);
      let agentId: string | null = active ? currentAgent : verifiedEmptyScheduleOwner;
      if (rebound && (active || retained.length > 1)) {
        // Keep incomplete discovery until the last former owner's work is verified.
        agentId =
          savedOwner?.agentId === verifiedEmptyScheduleOwner
            ? currentAgent
            : (savedOwner?.agentId ?? null);
      } else if (rebound) {
        const currentLedger = await automationLedgerStorage('codex', currentScope, agent).read();
        if (
          currentLedger !== undefined &&
          hasSchedules(validateCodexLedger(currentLedger, currentScope, currentAgent))
        )
          agentId = currentAgent;
      }
      await agentStorage.saveAutomationLedger('codex', next, expected, { ...owner, agentId });
    },
    ledger,
    root,
    dependencies,
    cleanupOnly,
    rebound,
    jobs,
    policyBlocker,
    pickupBlocker,
    pickupStore,
  };
}

export type CodexAutomationSnapshot = Awaited<ReturnType<typeof readCodexAutomationSnapshot>>;
