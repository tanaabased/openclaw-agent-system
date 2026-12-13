import type { ReplyDraft as Draft, ReplyInput } from '../tasks/feedback/reply-store.ts';
import type { NotificationResetRecord } from '../notification-reset-state.ts';
import type { DirectEntry, DirectEntrySelection } from './local-operation-rows.ts';
import type { PickupEnrollment } from '../issue-pickup-enrollment.ts';
import type { GitHubIdentity } from '../../channels/github/provider/work-item.ts';
import type { AgentLockFamily } from './workflow-lock.ts';
import type { RegistrationLedger } from './automation-backend.ts';
import type { DiscoveryCheckpoint, DispatchEnvelope } from './dispatch-backend.ts';
import type { SidebarChange, SidebarState } from '../codex-sidebar-journal.ts';
import type { AgentRows, InstallationRows, WorkflowRecords } from './workflow-records.ts';
import {
  AgentSystemLifecycleError,
  type AgentSystemLifecycleContext,
  type AgentSystemLifecycleFinding,
  type AgentSystemLifecycleOutcome,
} from '../../core/lifecycle-registry.ts';
import type { IntakeState } from '../../channels/github/intake/record-store.ts';
import type { RepositoryRecord } from '../../tools/git/repository-service.ts';
import type { StorageBackend } from '../../manifest/storage-schema.ts';
import type { AssignmentClaimState } from '../tasks/dispatch/assignment-claim-store.ts';
import {
  bindAgentStore,
  bindInstallationStore,
  defaultStorageBackend,
  listAgentStores,
} from './backend.ts';

export interface SqliteInstallation {
  agentRoot: string;
  installationRoot: string;
  schemaRoot: string;
  verifyCodexScheduleSource?: boolean;
  readInstallationBackend?(): Promise<StorageBackend | undefined>;
  readAgentBackend?(agentId: string): Promise<StorageBackend | undefined>;
}

export function pendingStorageMigration(finding: AgentSystemLifecycleFinding): boolean {
  return finding.storageMigration !== undefined;
}

export function storageMigrationNotice(code?: string) {
  return /^(agent-storage|agent-system-storage)-migrations-pending$/u.test(code ?? '');
}

export function storageMigrationFailureCode(error: unknown) {
  return error instanceof AgentSystemLifecycleError && storageMigrationNotice(error.code)
    ? error.code
    : undefined;
}

export interface StorageSchema {
  inspect(migrationOnly?: boolean): Promise<AgentSystemLifecycleFinding>;
  install(): Promise<AgentSystemLifecycleOutcome>;
}

export async function requireCurrentStorage(store: StorageSchema) {
  const finding = await store.inspect(true);
  if (pendingStorageMigration(finding) || finding.status === 'blocked')
    throw new AgentSystemLifecycleError(finding.component, finding.code, finding.message);
  return finding;
}

export interface StorageDatabase extends StorageSchema {
  exportSnapshot(destination: string): Promise<void>;
}

type DirectRow = AgentRows['directEntries'];

export interface SessionStorage {
  workflowLockPath(family: AgentLockFamily, scope: string): string;
  hasReplyPublication(draft: Pick<Draft, 'authorNodeId' | 'publication'>): Promise<boolean>;
  readReplies(scope: string, input?: ReplyInput): Promise<Draft[]>;
  saveReplies(
    scope: string,
    expected: ReadonlyMap<string, string>,
    changed: Draft[],
    removed: string[],
    checkSelection: boolean,
    input?: ReplyInput,
  ): Promise<void>;
  readDirectEntries(
    scope: string,
    kind: DirectRow['kind'],
    selection?: { id: string } | { target: string },
  ): Promise<DirectEntry[]>;
  removeImplementationEntries(
    scope: string,
    repositoryId: string,
    subjectId: string,
    expected: DirectEntry[],
    receipts: ReadonlyMap<string | undefined, string>,
  ): Promise<void>;
  saveDirectEntries(
    scope: string,
    kind: DirectRow['kind'],
    entries: DirectEntry[],
    expected: DirectEntry[],
    selection?: DirectEntrySelection,
  ): Promise<void>;
}

export type SidebarPlacementChange = (current?: SidebarState) => SidebarChange;

interface ScheduleLedgerStorage {
  listScheduleOwners(): Promise<
    {
      scope: string;
      codexHome: string | null;
      workspace: string | null;
      agentId: string | null;
      version: number;
      savedScope: string;
    }[]
  >;

  readAutomationLedger(scope: string, selector?: string | { id: string }): Promise<unknown>;
  saveAutomationLedger(
    runtime: 'codex' | 'openclaw',
    ledger: RegistrationLedger,
    expected: RegistrationLedger,
    owner?: InstallationRows['codexScheduleOwners'],
    checkpoint?: 'review-baseline',
  ): Promise<void>;
}

/** The runtime binds both handles before a workflow can read or change any records. */
export interface BoundStorage {
  agent: StorageDatabase &
    ScheduleLedgerStorage &
    WorkflowRecords<AgentRows> &
    SessionStorage & {
      changePickupEnrollment(
        key: Pick<AgentRows['pickupEnrollments'], 'runtime' | 'scope'>,
        change: (current?: PickupEnrollment) => PickupEnrollment,
        validateCapacity?: (records: PickupEnrollment[]) => void,
        preparation?: { storageScope: string; resetGeneration?: string },
      ): Promise<PickupEnrollment>;
      changeReport(
        id: string,
        change: (
          row?: AgentRows['automationReports'],
        ) => AgentRows['automationReports'] | undefined,
      ): Promise<void>;
      readIdentityPins(scope: string): Promise<Record<string, GitHubIdentity>>;
      retainIdentityPin(
        row: { scope: string; id: string; value: GitHubIdentity },
        validate: (entries: Record<string, GitHubIdentity>) => void,
      ): Promise<void>;
      saveAutomationThread(
        row: AgentRows['automationThreads'],
        maximumBytes: number,
      ): Promise<void>;
      replacePathProjection(value: AgentRows['pathProjections']['data']): Promise<void>;
      listReportIds(
        selection: 'all' | 'recoverable' | { completedBefore: string },
      ): Promise<string[]>;
      readIssueOwners(scope: string, id: string): Promise<DispatchEnvelope | undefined>;
      readDispatchHeader(scope: string): Promise<Omit<DispatchEnvelope, 'records'> | undefined>;
      changeObservation(
        scope: string,
        journalScope: string,
        change: (state: DispatchEnvelope) => DispatchEnvelope | undefined,
      ): Promise<void>;
      saveDiscovery(
        scope: string,
        checkpoint: DiscoveryCheckpoint,
      ): Promise<DispatchEnvelope['discoveryProgress']>;
      listIntakeScopes(): Promise<string[]>;
      readIntake(scope: string, ids?: string[]): Promise<IntakeState | undefined>;
      readOwnerSnapshot(
        scope: string,
        selector:
          | { threadId: string; pending?: boolean; alternate?: 'requestKey' | 'receiptThreadId' }
          | { id: string }
          | { reviews: true },
      ): Promise<DispatchEnvelope | undefined>;
      readDispatchThread(scope: string, threadId: string): Promise<DispatchEnvelope['records']>;
      settleCheckoutRemoval(
        scope: string,
        generation: string | undefined,
        id: string,
        path: string,
        attemptedAt: number,
        failure?: string,
      ): Promise<'reset' | 'settled' | 'changed'>;
      claimCheckoutPreparation(path: string, owner: string): Promise<void>;
      releaseCheckout(path: string, owner: string, kind: 'prepare' | 'remove'): Promise<void>;
      readDispatch(scope: string, lifecycleId?: string): Promise<DispatchEnvelope | undefined>;
      updateTasks(
        scope: string,
        journalScope: string,
        ids: string[],
        change: (id: string, record: DispatchEnvelope['records'][number] | undefined) => void,
        expected?: { generation?: string; threadId?: string },
      ): Promise<void>;
      changeDispatchRecord(
        scope: string,
        journalScope: string,
        id: string,
        caller: string | undefined,
        change: (current: DispatchEnvelope) => DispatchEnvelope['records'][number],
      ): Promise<void>;
      registerDispatchOccurrence(
        scope: string,
        expected: Pick<DispatchEnvelope, 'scope' | 'resetGeneration' | 'openclawOccurrence'>,
        occurrence: NonNullable<DispatchEnvelope['openclawOccurrence']>,
      ): Promise<void>;
      changeDispatch<T>(
        scope: string,
        journalScope: string,
        resetOwner: boolean,
        change: (current: DispatchEnvelope) => { state?: DispatchEnvelope; result: T },
        lifecycleId?: string,
      ): Promise<T>;
      saveDispatch(
        scope: string,
        state: DispatchEnvelope,
        expected: DispatchEnvelope,
        resetOwner?: boolean,
      ): Promise<void>;
      changeIntake<T>(
        scope: string,
        resetOwner: boolean,
        change: (current?: IntakeState) => { state?: IntakeState; result: T },
      ): Promise<T>;
      saveNotificationReset(record: NotificationResetRecord): Promise<void>;
      beginNotificationReset(
        record: NotificationResetRecord,
        expected: { intake: IntakeState | undefined; records: DispatchEnvelope['records'] },
      ): Promise<void>;
      clearIntake(scope: string): Promise<void>;
    };
  installation: StorageDatabase &
    WorkflowRecords<InstallationRows> & {
      activateGoogle(
        row: InstallationRows['googleActivations'],
        previousGeneration?: string,
      ): Promise<boolean>;
      readScheduleOwner(
        scope: string,
      ): Promise<InstallationRows['codexScheduleOwners'] | undefined>;
      saveScheduleOwner(owner: InstallationRows['codexScheduleOwners']): Promise<void>;
      readCodexLauncher(): Promise<Omit<InstallationRows['codexLaunchers'], 'id'> | undefined>;
      saveCodexLauncher(record: Omit<InstallationRows['codexLaunchers'], 'id'>): Promise<void>;
      saveAssignmentClaims(
        state: AssignmentClaimState,
        previous?: AssignmentClaimState,
      ): Promise<void>;
      changeSidebarPlacement(
        scope: string,
        change: SidebarPlacementChange,
      ): Promise<SidebarChange['result']>;
      readRepository(root: string, id: string): Promise<RepositoryRecord | undefined>;
      saveRepository(root: string, record: RepositoryRecord): Promise<void>;
    };
}

// NULL (or no row) requires discovery. An empty string cannot name an agent database.
export const verifiedEmptyScheduleOwner = '';

/** An installation without a verified owner can still have preexisting registrations. */
export async function* codexScheduleStores(
  location: SqliteInstallation,
  saved: string | null | undefined,
  current: string,
) {
  if (saved == null) {
    yield* listAgentStores(location);
    return;
  }
  if (saved !== verifiedEmptyScheduleOwner && saved !== current)
    yield { agentId: saved, agent: await bindAgentStore(saved, location) };
  yield { agentId: current, agent: await bindAgentStore(current, location) };
}

/** Register one migration target per physical database or shared schema. */
export function storageSchemaLifecycle(
  id: string,
  resolve: (context: AgentSystemLifecycleContext) => Promise<StorageSchema>,
) {
  return {
    id,
    isConfigured: () => true,
    async inspect(context: AgentSystemLifecycleContext) {
      const schema = await resolve(context);
      return [await schema.inspect()];
    },
    async reconcile(context: AgentSystemLifecycleContext) {
      const schema = await resolve(context);
      return { outcomes: [await schema.install()] };
    },
  };
}

export function storageLifecycles(
  location: SqliteInstallation,
  initialize?: (backend: StorageBackend) => Promise<StorageBackend>,
  codexHome?: string,
) {
  const installation = storageSchemaLifecycle('agent-system-storage', () =>
    bindInstallationStore({ sqliteInstallation: location }),
  );
  const agent = storageSchemaLifecycle('agent-storage', ({ manifest }) =>
    bindAgentStore(manifest.agent.id, location, manifest.storage?.backend),
  );
  return [
    {
      ...agent,
      async reconcile(context: AgentSystemLifecycleContext) {
        // Check the shared database before applying any agent migrations.
        const shared = await bindInstallationStore({ sqliteInstallation: location });
        const finding = await shared.inspect(true);
        if (finding.status === 'blocked')
          throw new AgentSystemLifecycleError(finding.component, finding.code, finding.message);
        const pending: StorageSchema[] = [];
        if (codexHome) {
          const saved = await shared.readScheduleOwner(codexHome);
          for await (const owner of codexScheduleStores(
            location,
            saved?.agentId,
            context.manifest.agent.id,
          )) {
            if (owner.agentId === context.manifest.agent.id) continue;
            const inspection = await owner.agent.inspect(true);
            if (inspection.status === 'blocked')
              throw new AgentSystemLifecycleError(
                inspection.component,
                inspection.code,
                inspection.message,
              );
            if (pendingStorageMigration(inspection)) pending.push(owner.agent);
          }
        }
        const result = await agent.reconcile(context);
        for (const owner of pending) result.outcomes.push(await owner.install());
        return result;
      },
    },
    {
      ...installation,
      async reconcile(context: AgentSystemLifecycleContext) {
        if (!initialize) return installation.reconcile(context);
        const backend = await initialize(
          context.manifest.storage?.backend ?? defaultStorageBackend,
        );
        const store = await bindInstallationStore({ sqliteInstallation: location }, backend);
        return { outcomes: [await store.install()] };
      },
    },
  ];
}
