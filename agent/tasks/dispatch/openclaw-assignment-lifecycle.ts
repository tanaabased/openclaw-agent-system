import { selectOpenClawTaskContext } from '../context/openclaw-task-context.ts';
import { DispatchSnapshotConflict } from './dispatch-snapshot-conflict.ts';
import reviewPolicy from '../review/review-policy.ts';
import { lstat } from 'node:fs/promises';
import type { DispatchAuthority, DispatchRequest } from '../../../credentials/session-dispatch.ts';
import type { AgentManifest } from '../../../manifest/types.ts';
import reactivateAssignmentFeedback from '../feedback/assignment-feedback-reactivation.ts';
import { listNativeAutomations } from '../../automations/automation-gateway.ts';
import {
  cleanupConfigurationDiagnostic,
  openClawCleanupConfiguration,
} from '../../cleanup-configuration.ts';
import DiscoveryBudget from '../../discovery-budget.ts';
import { managedPullRequest } from '../managed-issue.ts';
import type OpenClawDispatchContext from './openclaw-dispatch-context.ts';
import type { OpenClawDispatchRecord, OpenClawDispatchState } from './openclaw-dispatch-state.ts';
import reconcileOpenClawRetirementEffects from '../retirement/openclaw-retirement-effects.ts';
import observeRetirementSession, {
  observeRetiringResource,
  retirementObject,
} from '../retirement/openclaw-retirement-observation.ts';
import pendingRetirement from '../retirement/pending-retirement.ts';
import { isDeepStrictEqual } from 'node:util';
import { taskAdmission } from '../task-admission.ts';
import reconcileAssignmentLifecycle, {
  lifecycleCandidates,
  observeMembership,
} from './reconcile-assignment-lifecycle.ts';
import replyOwnPublications from '../feedback/reply-own-publications.ts';
import retirementConsumption from '../retirement/retirement-consumption.ts';
import retirementEffects from '../retirement/retirement-effects.ts';
import retirementLocalData from '../retirement/retirement-local-data.ts';
import taskPullRequest from '../delivery/task-pull-request.ts';
import workflowFailure from '../workflow-failure.ts';
export default async function reconcileOpenClawLifecycle(input: {
  service: Pick<OpenClawDispatchContext, 'scope' | 'dependencies'>;
  manifest: AgentManifest;
  workspace: string;
  authority: DispatchAuthority;
  reviewOwner?: string;
  targetId?: string;
  activeSessionKey?: string;
  budget?: DiscoveryBudget;
}) {
  const { service, manifest, workspace, authority } = input;
  await reconcileOpenClawRetirementEffects({
    dependencies: service.dependencies,
    manifest,
    workspace,
    signal: authority.signal,
  });
  const readConfiguration = () => openClawCleanupConfiguration(service.dependencies.config);
  const configuration = await readConfiguration();
  const read = <T>(operation: string, run: () => Promise<T>) =>
    input.budget ? input.budget.read(operation, run) : run();
  const selectScope = async (live: AgentManifest) => {
    if (!input.reviewOwner) return service.scope(live, workspace, undefined, input.targetId);
    const current = await selectOpenClawTaskContext(
      service.dependencies.taskContext,
      live,
      workspace,
      { resolvePolicy: false },
    );
    const policy = reviewPolicy(live, 'openclaw', true);
    if (!policy) throw new Error('review-runtime-disabled');
    return {
      ...current,
      policy,
      journal: current.dispatch(service.dependencies.root),
      admitted: { records: [] },
    };
  };
  const current = await read('lifecycle-scope', () => selectScope(manifest));
  if (!input.reviewOwner)
    current.policy.policy.issueAssignment!.allowed =
      manifest.github?.notifications?.issueAssignment?.allowed ?? [];
  const feedbackBudget = input.budget ?? new DiscoveryBudget();
  const now = (service.dependencies.now ?? Date.now)();
  const snapshot = await current.journal.read(input.targetId);
  if (
    !snapshot.records.some(
      (record) =>
        !record.reset &&
        (input.targetId === record.id || (record.lifecycleCheckedAt ?? -Infinity) + 60000 <= now),
    )
  )
    return;
  const manualTarget =
    input.targetId &&
    snapshot.records.find((record) => record.id === input.targetId && record.manualIssue);
  const owner =
    input.reviewOwner ??
    (manualTarget
      ? manualTarget.sourceThreadId
      : await read('lifecycle-coordinator', () =>
          service.dependencies.coordinator(manifest, workspace),
        ));
  input.budget?.check();
  const client = await read('lifecycle-connection', () =>
    service.dependencies.connect(
      { manifest, workspaceDir: workspace },
      authority.signal ?? AbortSignal.timeout(20000),
    ),
  );
  const fresh = async () => {
    authority.signal?.throwIfAborted();
    await authority.assertCurrent?.();
    const loaded = await service.dependencies.taskContext.manifestService.loadForAgentId(
      manifest.agent.id,
      'service',
    );
    if (loaded.status !== 'loaded' || loaded.scope.workspaceDir !== workspace)
      throw new Error('retirement-workflow-changed');
    const selected = await selectScope(loaded.manifest);
    current.policy.policy = selected.policy.policy;
    if (!input.reviewOwner)
      current.policy.policy.issueAssignment!.allowed =
        loaded.manifest.github?.notifications?.issueAssignment?.allowed ?? [];
    if (
      selected.workspace !== current.workspace ||
      (!input.reviewOwner &&
        !manualTarget &&
        (await service.dependencies.coordinator(manifest, workspace)) !== owner)
    )
      throw new Error('retirement-workflow-changed');
  };
  const observe = async (
    request: DispatchRequest,
    record: OpenClawDispatchRecord,
    issueClosed = false,
  ) => {
    const operator = record.retirement?.operatorRequest?.targetId === record.id;
    const observed = await observeRetirementSession(
      request,
      record,
      manifest.agent.id,
      owner,
      issueClosed && !(operator && record.reviewAdmission) ? true : operator ? 'operator' : false,
    );
    if (observed && !observed.unavailableSession && !record.retirement)
      record.nativeInactive = observed.idle;
    return (
      observed && { ...observed, idle: observed.idle && record.threadId !== input.activeSessionKey }
    );
  };
  type Observed = NonNullable<
    Parameters<typeof reconcileAssignmentLifecycle<OpenClawDispatchRecord>>[0]['observed']
  >;
  type ArchiveTarget = { key: string; sessionId: string; revision?: string; child: boolean };
  const archiveTarget = (
    key: string,
    row: Record<string, unknown>,
    child: boolean,
  ): ArchiveTarget => ({
    key,
    sessionId: String(row.sessionId),
    child,
    ...(typeof row.lifecycleRevision === 'string' ? { revision: row.lifecycleRevision } : {}),
  });
  const patchArchive = (request: DispatchRequest, target: ArchiveTarget) =>
    request('sessions.patch', {
      key: target.key,
      expectedSessionId: target.sessionId,
      ...(target.revision !== undefined ? { expectedLifecycleRevision: target.revision } : {}),
      archived: true,
    });
  const reconcile = async (
    state: OpenClawDispatchState,
    save: () => Promise<void>,
    observed?: Observed,
    deferArchive?: (target: ArchiveTarget) => void,
    deferRemoval?: (remove: () => Promise<string | undefined>) => void,
  ) => {
    // older retirements retained patch failures before archive requests had their own receipt.
    const archiveHolds = new Map(
      state.records.flatMap((record) => {
        const retirement = record.retirement;
        const code = retirement?.code;
        return retirement &&
          !retirement.childArchiveRequests &&
          code &&
          (code.startsWith('session-dispatch-sessions-patch-') ||
            code === 'retirement-archive-unverified')
          ? [[record.id, { at: retirement.checkedAt, code }] as const]
          : [];
      }),
    );
    let workspaceRetained = false;
    const target = input.targetId && state.records.find((record) => record.id === input.targetId);
    if (input.targetId && (!target || target.retirement?.operatorRequest?.targetId !== target.id))
      throw new Error('dispatch-retire-target-mismatch');
    if (!target || !target.claimAcceptancePending)
      await reconcileAssignmentLifecycle({
        observed,
        workflow: input.reviewOwner ? 'review-request' : 'issue-assignment',
        configuration,
        configurationDiagnostic: cleanupConfigurationDiagnostic(
          'plugins.entries.agent-system.config.cleanup.graceMinutes in OpenClaw configuration',
        ),
        readConfiguration,
        records: state.records,
        admitted: current.admitted.records,
        policy: current.policy,
        client,
        targetId: input.targetId,
        budget: input.budget,
        now,
        fresh,
        save,
        prepare: async (record, intake) => {
          await retirementConsumption(
            current.store,
            intake,
            record.id,
            now,
            record.retirement?.operatorRequest?.at ?? record.retirement?.at ?? now,
          );
          current.journal.retainRetirementEffects(state, retirementEffects(record, intake));
          pendingRetirement(record);
          await save();
        },
        dispose: async (record, intake) => {
          if (record.threadId && record.sessionCreation?.sessionId)
            await retirementLocalData({
              sessionStorage: current.sessionStorage,
              binding: {
                runtime: 'openclaw',
                agentId: manifest.agent.id,
                workspace,
                namespace: service.dependencies.taskContext.namespace,
                session: record.threadId,
                incarnation: record.sessionCreation.sessionId,
              },
              intake,
              retain: async (effects) => {
                current.journal.retainRetirementEffects(state, effects);
                await save();
              },
            });
          await current.journal.dispose(state, record);
        },
        observe: (record, issueClosed) =>
          service.dependencies.credential.use(authority, (request) =>
            observe(request, record, issueClosed),
          ),
        reactivate: async (record, intake) => {
          if ('origin' in intake) return false;
          const pr = taskPullRequest(record);
          return reactivateAssignmentFeedback({
            record,
            intake,
            policy: current.policy,
            client,
            now,
            save,
            budget: feedbackBudget,
            comments: async () => {
              const provider = await service.dependencies.feedbackConnect?.(
                { manifest, workspaceDir: workspace },
                authority.signal ?? AbortSignal.timeout(20000),
                client,
              );
              if (!provider) throw new Error('feedback-provider-unavailable');
              return provider;
            },
            announcement: record.announcement,
            ownReplies: async () => {
              const provider = await service.dependencies.feedbackConnect?.(
                { manifest, workspaceDir: workspace },
                authority.signal ?? AbortSignal.timeout(20000),
                client,
              );
              if (!provider) throw new Error('feedback-provider-unavailable');
              return replyOwnPublications({
                sessionStorage: current.sessionStorage,
                binding: {
                  runtime: 'openclaw',
                  agentId: manifest.agent.id,
                  workspace,
                  namespace: service.dependencies.taskContext.namespace,
                  session: record.threadId!,
                  incarnation: record.sessionCreation!.sessionId!,
                },
                client: provider,
                replies: provider.replies,
              });
            },
            pullRequest: pr
              ? { number: pr.pullRequestNumber, nodeId: pr.pullRequestNodeId }
              : undefined,
          });
        },
        cleanup: async (record, intake, checkLifecycle, shared, _observed, issueClosed, repo) => {
          const discard = issueClosed || Boolean(record.retirement?.operatorRequest);
          if (!record.request) return { archived: true, worktreeRemoved: true };
          const cleanup = service.dependencies.worktrees.cleanupGitHub;
          if (!cleanup)
            return {
              archived: false,
              worktreeRemoved: false,
              code: 'retirement-worktree-cleanup-unavailable',
            };
          return service.dependencies.credential.use(authority, async (request) => {
            const observed = await observe(request, record, issueClosed);
            if (
              !observed ||
              (!observed.idle && observed.unavailableSession !== 'not-found') ||
              (!discard && observed.row?.pinned === true) ||
              observed.row?.key === owner
            )
              throw new Error('retirement-native-resource-protected');
            const projectless = Boolean(record.reviewAdmission && !record.worktree);
            if (projectless && observed.row && observed.workspaceRetained) {
              workspaceRetained = true;
              if (
                state.records.some(
                  (peer) =>
                    peer.id !== record.id &&
                    (peer.threadId === record.threadId || peer.request?.key === record.threadId),
                )
              )
                throw new Error('retirement-native-resource-protected');
            }
            const held = archiveHolds.get(record.id);
            if (held && !record.retirement!.archiveRequest && observed.row) {
              record.retirement!.archiveRequest = {
                ...held,
                sessionId: String(observed.row.sessionId),
              };
              await save();
            }
            const custody = async () => {
              // this enrolled operator transport has no per-session list visibility filter.
              const before = retirementObject(await request('cron.status', {}), 'cron-status');
              const jobs = await listNativeAutomations(async (method, params) =>
                retirementObject(await request(method, params), 'cron-list'),
              );
              const after = retirementObject(await request('cron.status', {}), 'cron-status');
              if (
                !Number.isSafeInteger(before.jobs) ||
                before.jobs !== jobs.length ||
                after.jobs !== before.jobs
              )
                throw new Error('retirement-automation-ownership-unavailable');
              if (projectless) {
                if (
                  jobs.some(
                    (job) =>
                      (job.enabled || job.state.runningAtMs !== undefined) &&
                      [record.threadId, 'session:' + record.threadId].some(
                        (key) => key === job.sessionTarget || key === job.sessionKey,
                      ),
                  )
                )
                  throw new Error('retirement-automation-owner');
                return new Map<string, Record<string, unknown>>();
              }
              const custodians = state.records.filter(
                (entry) => entry.id !== record.id && entry.worktree === record.worktree,
              );
              for (const other of custodians) {
                const peer = await observe(request, other);
                if (
                  !peer ||
                  (!peer.idle && peer.unavailableSession !== 'not-found') ||
                  (!discard && peer.row?.pinned === true) ||
                  peer.row?.key === owner
                )
                  throw new Error('retirement-native-resource-protected');
              }
              const owners = new Set(
                [record, ...custodians].flatMap((entry) => {
                  const key = entry.threadId ?? entry.request?.key;
                  return key ? [key, `session:${key}`] : [];
                }),
              );
              let totalCount: number | undefined;
              const nativeOwners = new Map<string, Record<string, unknown>>();
              for (let offset = 0; ; offset += 100) {
                const inventory = retirementObject(
                  await request('sessions.list', {
                    archived: 'all',
                    workspaceDir: record.worktree,
                    includeGlobal: true,
                    includeUnknown: true,
                    limit: 100,
                    offset,
                  }),
                  'sessions-list',
                );
                if (
                  !Array.isArray(inventory.sessions) ||
                  inventory.sessions.length > 100 ||
                  !Number.isSafeInteger(inventory.totalCount) ||
                  Number(inventory.totalCount) < 0 ||
                  (totalCount !== undefined && inventory.totalCount !== totalCount)
                )
                  throw new Error('retirement-native-inventory-unresolved');
                totalCount = Number(inventory.totalCount);
                for (const value of inventory.sessions) {
                  const session = retirementObject(value, 'sessions-list-session');
                  if (typeof session.key !== 'string' || nativeOwners.has(session.key))
                    throw new Error('retirement-native-inventory-unresolved');
                  nativeOwners.set(session.key, session);
                }
                if (nativeOwners.size === totalCount) {
                  if (inventory.hasMore === true)
                    throw new Error('retirement-native-inventory-unresolved');
                  break;
                }
                if (inventory.sessions.length !== 100 || nativeOwners.size > totalCount)
                  throw new Error('retirement-native-inventory-unresolved');
              }
              const children = new Map<string, Record<string, unknown>>();
              const parents = new Set([record.threadId ?? record.request!.key]);
              if (discard) {
                // list can omit an intermediate helper; describe its exact native parent before classification.
                const inspected = new Set(nativeOwners.keys());
                for (const [key, row] of nativeOwners) {
                  if (owners.has(key) || row.agentId !== manifest.agent.id) continue;
                  const parent = row.parentSessionKey;
                  if (
                    typeof parent !== 'string' ||
                    parents.has(parent) ||
                    inspected.has(parent) ||
                    (!issueClosed && !parent.startsWith(`agent:${manifest.agent.id}:subagent:`))
                  )
                    continue;
                  inspected.add(parent);
                  const ancestor = retirementObject(
                    retirementObject(
                      await request('sessions.describe', { key: parent }),
                      'sessions-describe',
                    ).session,
                    'sessions-describe-session',
                  );
                  if (
                    ancestor.key !== parent ||
                    ancestor.agentId !== manifest.agent.id ||
                    (ancestor.spawnedCwd ??
                      ancestor.spawnedWorkspaceDir ??
                      ancestor.workspaceDir) !== record.worktree
                  )
                    continue;
                  nativeOwners.set(parent, ancestor);
                }
                let added = true;
                while (added) {
                  added = false;
                  for (const [key, row] of nativeOwners) {
                    if (
                      parents.has(key) ||
                      (!issueClosed && !key.startsWith(`agent:${manifest.agent.id}:subagent:`)) ||
                      row.agentId !== manifest.agent.id ||
                      typeof row.sessionId !== 'string' ||
                      !row.sessionId ||
                      !parents.has(String(row.parentSessionKey))
                    )
                      continue;
                    children.set(key, row);
                    parents.add(key);
                    owners.add(key);
                    owners.add(`session:${key}`);
                    added = true;
                  }
                }
              }
              for (const key of nativeOwners.keys())
                if (!owners.has(key)) throw new Error('retirement-worktree-shared');
              for (const [key, child] of children) {
                const live = await observeRetiringResource(
                  request,
                  {
                    key,
                    sessionId: String(child.sessionId),
                    agentId: manifest.agent.id,
                    cwd: record.worktree!,
                  },
                  issueClosed ||
                    (record.retirement?.operatorRequest?.targetId === record.id
                      ? 'operator'
                      : false),
                );
                if (!live.idle || live.row.parentSessionKey !== child.parentSessionKey)
                  throw new Error('retirement-native-resource-protected');
                children.set(key, live.row);
              }
              if (
                jobs.some(
                  (job) =>
                    (job.enabled || job.state.runningAtMs !== undefined) &&
                    (owners.has(String(job.sessionTarget)) ||
                      owners.has(String(job.sessionKey)) ||
                      (job.payload.kind === 'command' && job.payload.cwd === record.worktree)),
                )
              )
                throw new Error('retirement-automation-owner');
              return children;
            };
            const recheck = async () => {
              await checkLifecycle();
              return custody();
            };
            await custody();
            // Use the repository verified by the immediately preceding membership check.
            const worktreeInput = {
              agentId: manifest.agent.id,
              attemptId: record.worktreeAttemptId,
              separateCheckout: Boolean(
                record.separateCheckout || record.manualIssue?.fresh || record.predecessorId,
              ),
              cloneUrl: repo.cloneUrl,
              defaultBranch: repo.defaultBranch,
              repositoryDatabaseId: repo.databaseId,
              itemDatabaseId: intake.issue.databaseId,
              itemNumber: intake.issue.number,
              itemType:
                'origin' in intake || managedPullRequest(intake)
                  ? ('pull-request' as const)
                  : ('issue' as const),
              ...(discard ? { closedIssueWorktree: record.worktree } : {}),
            };
            const worktree = projectless
              ? undefined
              : await service.dependencies.worktrees.inspectGitHub(worktreeInput);
            if (worktree && worktree.path !== record.worktree)
              throw new Error('retirement-worktree-identity-changed');
            if (worktree) {
              const proof = await cleanup.call(service.dependencies.worktrees, {
                ...worktreeInput,
                worktree,
                verifyOnly: true,
                purge: discard,
              });
              if (proof.status !== 'preserved')
                throw new Error('retirement-worktree-' + proof.status);
            } else if (!projectless && !record.retirement?.worktreeRemovedAt) {
              // native custody and managed inventory are checked before observing external removal.
              const absent =
                record.worktree &&
                (await lstat(record.worktree).then(
                  () => false,
                  (error: NodeJS.ErrnoException) => {
                    if (error.code === 'ENOENT') return true;
                    throw error;
                  },
                ));
              if (!absent || record.retirement?.worktreeRemovalAttemptedAt !== undefined)
                throw new Error('retirement-worktree-observation-required');
              await recheck();
              record.retirement!.worktreeRemovalObserved = {
                at: now,
                source: record.retirement!.worktreeRemovalAttemptedAt
                  ? 'retirement-attempt'
                  : 'external-cleanup',
              };
              record.retirement!.worktreeRemovedAt = now;
              await save();
            }
            const children = await recheck();
            let childArchiveCode: string | undefined;
            for (const [key, child] of children) {
              const retirement = record.retirement!;
              const requests = (retirement.childArchiveRequests ??= {});
              const attempted = requests[key];
              if (attempted && attempted.sessionId !== child.sessionId)
                throw new Error('retirement-session-identity-changed');
              if (child.archived !== true && !child.archivedAt && !attempted) {
                const target = archiveTarget(key, child, true);
                if (deferArchive) {
                  deferArchive(target);
                  return { archived: false, worktreeRemoved: false };
                }
                requests[key] = { at: now, sessionId: String(child.sessionId) };
                await save();
                try {
                  await patchArchive(request, target);
                } catch (error) {
                  requests[key]!.code = workflowFailure(
                    error,
                    'retirement-archive-unverified',
                  ).code;
                  await save();
                }
              }
              const row = retirementObject(
                retirementObject(await request('sessions.describe', { key }), 'sessions-describe')
                  .session,
                'sessions-describe-session',
              );
              if (
                row.key !== key ||
                row.sessionId !== child.sessionId ||
                row.agentId !== manifest.agent.id ||
                row.parentSessionKey !== child.parentSessionKey ||
                (row.spawnedCwd ?? row.spawnedWorkspaceDir ?? row.workspaceDir) !== record.worktree
              )
                throw new Error('retirement-session-identity-changed');
              if (row.archived !== true && !row.archivedAt)
                childArchiveCode ??= requests[key]?.code ?? 'retirement-archive-unverified';
            }
            let archiveObserved = false;
            if (observed.unavailableSession) {
              record.retirement!.sessionUnavailableObserved = {
                at: now,
                session: observed.unavailableSession,
              };
            } else {
              const retirement = record.retirement!;
              if (
                retirement.archiveRequest &&
                retirement.archiveRequest.sessionId !== observed.row.sessionId
              )
                throw new Error('retirement-session-identity-changed');
              if (!observed.archived && !retirement.archiveRequest) {
                const target = archiveTarget(String(observed.row.key), observed.row, false);
                if (deferArchive) {
                  deferArchive(target);
                  return { archived: false, worktreeRemoved: false };
                }
                retirement.archiveRequest = { at: now, sessionId: String(observed.row.sessionId) };
                await save();
                try {
                  await patchArchive(request, target);
                } catch (error) {
                  retirement.archiveRequest.code = workflowFailure(
                    error,
                    'retirement-archive-unverified',
                  ).code;
                  await save();
                }
              }
              const archived = await observe(request, record, issueClosed);
              if (!archived?.idle) throw new Error('retirement-native-resource-protected');
              archiveObserved = archived.archived;
              if (archived.archived) retirement.archivedAt ??= now;
            }
            await save();
            const settled = {
              archived: archiveObserved && !childArchiveCode,
              ...(!observed.unavailableSession && !archiveObserved
                ? {
                    code:
                      record.retirement!.archiveRequest?.code ?? 'retirement-archive-unverified',
                  }
                : {}),
              ...(observed.unavailableSession
                ? { unavailableSession: observed.unavailableSession }
                : {}),
            };
            if (childArchiveCode)
              return { ...settled, code: childArchiveCode, worktreeRemoved: false };
            if (!archiveObserved && !observed.unavailableSession)
              return { ...settled, worktreeRemoved: false };
            for (const other of shared) {
              const peer = await observe(request, other);
              if (
                !peer ||
                (peer.unavailableSession !== 'not-found' && (!peer.archived || !peer.idle))
              )
                return {
                  ...settled,
                  worktreeRemoved: false,
                  code: 'retirement-shared-archive-pending',
                };
            }
            if (worktree && !record.retirement!.worktreeRemovedAt) {
              await recheck();
              if (record.retirement!.worktreeRemovalAttemptedAt)
                return {
                  ...settled,
                  worktreeRemoved: false,
                  code:
                    record.retirement!.worktreeRemovalCode ??
                    'retirement-worktree-removal-unverified',
                };
              record.retirement!.worktreeRemovalAttemptedAt ??= now;
              await save();
              const remove = async () => {
                try {
                  const result = await cleanup.call(service.dependencies.worktrees, {
                    ...worktreeInput,
                    ...(deferRemoval
                      ? {
                          confirmRemoved: async () => {
                            await current.journal.contract.persistence.agentStorage.settleCheckoutRemoval(
                              current.journal.scope,
                              snapshot.resetGeneration,
                              record.id,
                              worktree.path,
                              now,
                            );
                          },
                        }
                      : {}),
                    worktree,
                    purge: discard,
                  });
                  if (result.status !== 'removed')
                    throw new Error('retirement-worktree-' + result.status);
                } catch (error) {
                  return workflowFailure(error, 'retirement-worktree-removal-unverified').code;
                }
                return undefined;
              };
              if (deferRemoval) {
                deferRemoval(remove);
                return { ...settled, worktreeRemoved: false };
              }
              const failure = await remove();
              if (failure) {
                record.retirement!.worktreeRemovalCode = failure;
                await save();
                throw new Error(failure);
              }
              record.retirement!.worktreeRemovedAt = now;
              await save();
            }
            return { ...settled, worktreeRemoved: true };
          });
        },
      });
    if (target)
      return {
        ...(target.retirement?.retiredAt !== undefined && state.records.includes(target)
          ? {
              cleanupPending: true,
              ...(target.worktree && !target.retirement.worktreeRemovedAt
                ? { message: 'Task retired; checkout retained' }
                : {}),
            }
          : {}),
        status:
          target.retirement?.retiredAt !== undefined ||
          !state.records.some((record) => record.id === target.id)
            ? 'retired'
            : target.retirement
              ? 'retirement-pending'
              : 'active',
        id: target.id,
        ...(workspaceRetained ? { workspaceRetained: true } : {}),
        retirement: workspaceRetained
          ? { ...target.retirement, worktreeRemovedAt: undefined }
          : target.retirement,
      };
  };
  // Scheduled observations do not authorize cleanup. Apply one only to the same
  // live record; cleanup's final provider and native checks still run under the lock.
  if (!input.targetId) {
    const workflow = input.reviewOwner ? 'review-request' : 'issue-assignment';
    for (const candidate of lifecycleCandidates({ records: snapshot.records, now, workflow })) {
      if (input.budget?.exhausted) break;
      if (candidate.claimAcceptancePending) continue;
      let expected = candidate;
      // Each iteration can submit only one previously unattempted archive. Re-enter
      // locked cleanup with fresh membership/custody before touching another resource.
      while (!input.budget?.exhausted) {
        const admission = taskAdmission(expected, current.admitted.records);
        const copy = structuredClone(expected);
        let apply: Observed['apply'];
        try {
          const reason =
            admission &&
            (await observeMembership(
              { client, policy: current.policy, budget: input.budget, now },
              admission,
              copy,
            ));
          apply = (live) => {
            if (copy.assignmentObservation) live.assignmentObservation = copy.assignmentObservation;
            else delete live.assignmentObservation;
            return reason;
          };
        } catch (error) {
          apply = () => {
            throw error;
          };
        }
        if (
          admission &&
          !expected.retirement &&
          !expected.cleanupPending &&
          !expected.feedbackReactivation &&
          !expected.assignmentObservation &&
          !copy.assignmentObservation
        ) {
          // Routine polls only record when we checked and the session's activity.
          // Closure or archive still needs the locked retirement path and its custody checks.
          let routine = false;
          try {
            if (!apply(copy) && !copy.assignmentObservation) {
              const native = await service.dependencies.credential.use(authority, (request) =>
                observe(request, copy, false),
              );
              if (native?.unavailableSession) delete copy.nativeInactive;
              routine = !native?.archived;
            }
          } catch {
            // Let the lifecycle owner classify an unavailable observation.
          }
          if (routine) {
            await current.journal.checkpointObservedRecords(
              snapshot,
              async () => [{ record: expected, value: copy.nativeInactive }],
              (record, unchanged, inactive) => {
                if (!unchanged && !input.reviewOwner) return;
                // Discard stale polling data without touching concurrent activity or publication.
                if (
                  !unchanged &&
                  record &&
                  (record.lifecycleCheckedAt === expected.lifecycleCheckedAt ||
                    (record.lifecycleCheckedAt !== undefined &&
                      record.lifecycleCheckedAt > (expected.lifecycleCheckedAt ?? -Infinity))) &&
                  isDeepStrictEqual(
                    {
                      ...record,
                      nativeInactive: undefined,
                      lifecycleCheckedAt: undefined,
                      reviewPublication: undefined,
                    },
                    {
                      ...expected,
                      nativeInactive: undefined,
                      lifecycleCheckedAt: undefined,
                      reviewPublication: undefined,
                    },
                  )
                )
                  return;
                if (!record || !unchanged)
                  throw new DispatchSnapshotConflict(
                    { records: [expected] },
                    { records: record ? [record] : [] },
                    expected.id,
                  );
                record.lifecycleCheckedAt = now;
                delete record.lifecyclePending;
                if (inactive === undefined) delete record.nativeInactive;
                else record.nativeInactive = inactive;
              },
              authority.signal,
            );
            break;
          }
        }
        const intent = await current.journal.exclusive(
          async (state, save) => {
            if (state.resetGeneration !== snapshot.resetGeneration)
              throw new Error('notification-reset-stale-operation');
            const record = state.records.find((entry) => entry.id === expected.id);
            if (!record || !isDeepStrictEqual(record, expected)) return;
            if (input.reviewOwner) {
              await reconcile(state, save, { record, apply });
              return;
            }
            let target: ArchiveTarget | undefined;
            let remove: (() => Promise<string | undefined>) | undefined;
            await reconcile(
              state,
              save,
              { record, apply },
              (value) => {
                target = value;
              },
              (effect) => {
                remove = effect;
              },
            );
            if (remove) return { remove };
            // Compare the persisted JSON form (optional undefined fields are not stored).
            return (
              target && {
                target,
                record: JSON.parse(JSON.stringify(record)) as OpenClawDispatchRecord,
              }
            );
          },
          true,
          'assignment-lifecycle',
          authority.signal,
          expected.id,
        );
        if (!intent) break;
        if (intent.remove) {
          const failure = await intent.remove();
          const outcome =
            await current.journal.contract.persistence.agentStorage.settleCheckoutRemoval(
              current.journal.scope,
              snapshot.resetGeneration,
              expected.id,
              expected.worktree!,
              now,
              failure,
            );
          if (outcome === 'reset') throw new Error('notification-reset-stale-operation');
          if (outcome !== 'settled' || failure) break;
          const after = await current.journal.read(expected.id);
          if (after.resetGeneration !== snapshot.resetGeneration)
            throw new Error('notification-reset-stale-operation');
          const live = after.records.find(
            (record) =>
              record.id === expected.id &&
              !record.reset &&
              !record.supersededBy &&
              record.worktree === expected.worktree &&
              record.retirement?.worktreeRemovedAt === now,
          );
          if (!live) break;
          expected = live;
          continue;
        }
        const { target } = intent;
        const generation = snapshot.resetGeneration;
        const receipt: { at: number; sessionId: string; code?: string } = {
          at: now,
          sessionId: target.sessionId,
        };
        const claimed = await service.dependencies.credential.use(authority, async (request) => {
          await fresh();
          input.budget?.check();
          const won = await current.journal.checkpoint(
            generation,
            (state) => {
              const live = state.records.find((entry) => entry.id === expected.id);
              if (
                !live?.retirement ||
                !isDeepStrictEqual(live, intent.record) ||
                state.records.some(
                  (peer) =>
                    peer.id !== live.id &&
                    (peer.threadId === target.key ||
                      peer.request?.key === target.key ||
                      (live.worktree && peer.worktree === live.worktree)),
                )
              )
                return false;
              if (target.child) (live.retirement.childArchiveRequests ??= {})[target.key] = receipt;
              else live.retirement.archiveRequest = receipt;
              return true;
            },
            authority.signal,
          );
          if (!won) return;
          try {
            await patchArchive(request, target);
          } catch (error) {
            receipt.code = workflowFailure(error, 'retirement-archive-unverified').code;
          }
          return current.journal.checkpoint(
            generation,
            (state) => {
              const live = state.records.find((entry) => entry.id === expected.id);
              const saved = target.child
                ? live?.retirement?.childArchiveRequests?.[target.key]
                : live?.retirement?.archiveRequest;
              if (
                !live ||
                !saved ||
                saved.sessionId !== receipt.sessionId ||
                saved.at !== receipt.at
              )
                return;
              if (receipt.code) saved.code ??= receipt.code;
              if (
                live.reset ||
                live.supersededBy ||
                live.threadId !== intent.record.threadId ||
                live.sessionCreation?.sessionId !== intent.record.sessionCreation?.sessionId
              )
                return;
              return structuredClone(live);
            },
            authority.signal,
          );
        });
        if (!claimed) break;
        expected = claimed;
      }
    }
    return;
  }
  return current.journal.exclusive(
    (state, save) => reconcile(state, save),
    true,
    'assignment-lifecycle',
    input.budget?.signal ?? authority.signal,
    input.targetId,
  );
}
