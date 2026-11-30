import { isOpenClawLedger } from './automation-store.ts';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { Value } from 'typebox/value';
import codexStorageLocation, { codexPickupStore } from '../storage/codex-storage.ts';
import automationLedgerStorage from '../storage/automation-backend.ts';
import { bindStorage, listAgentStores } from '../storage/backend.ts';
import { requireCurrentStorage } from '../storage/storage-lifecycle.ts';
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

export async function readCodexAutomationSnapshot(
  pluginData: string,
  dependencies: CodexAutomationDependencies,
) {
  const inspection = await (dependencies.inspectBinding ?? inspectCodexWorkspaceBinding)(
    pluginData,
  );
  const requestedHome = resolve(
    dependencies.codexHome ?? process.env.CODEX_HOME ?? join(homedir(), '.codex'),
  );
  const codexHome = await realpath(requestedHome).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return requestedHome;
    throw error;
  });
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
  await requireCurrentStorage(installation);
  await requireCurrentStorage(agent);
  const retained: { ledger: Ledger; agent: typeof agent }[] = [];
  const currentScope = automationHash({
    runtime: 'codex',
    profile: codexHome,
    workspaceDir: inspection.preview.workspaceDir,
    agentId: bound.manifest.agent.id,
  });
  for await (const owner of listAgentStores(location)) {
    if (owner.agentId !== bound.manifest.agent.id) await requireCurrentStorage(owner.agent);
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
        (value.pending ||
          [...value.records, ...(value.retired ?? [])].some((record) => !record.retired))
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
    const contents = previousLedger ?? (await storage.read());
    const parsed = contents === undefined ? { version: 1, scope, records: [] } : contents;
    ledger = validateCodexLedger(parsed, scope, loaded.manifest.agent.id);
  } catch {
    throw new CodexAutomationError('automation-ownership-invalid');
  }
  const expected = structuredClone(ledger);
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
    writeLedger: (next: Ledger) => storage.write(next, expected),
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
