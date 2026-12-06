import notificationResetPickup from './notification-reset-pickup.ts';
import notificationResetBaseline from './notification-reset-baseline.ts';
import { issuePickupAutomationId } from './automations/issue-pickup-jobs.ts';
import { managedPullRequest, managedIssueState, dispatchAdmission } from './tasks/managed-issue.ts';

import type { DispatchRequest } from '../credentials/session-dispatch.ts';
import { withNotificationResetDiagnostic } from './notification-reset-diagnostic.ts';
import { lstat } from 'node:fs/promises';
import type { AgentManifest } from '../manifest/types.ts';
import type OpenClawIntake from './openclaw-intake.ts';
import type AutomationService from './automations/automation-service.ts';
import type SessionDispatchCredential from '../credentials/session-dispatch.ts';
import type TrustedGitWorktreeService from '../tools/git/trusted-worktree-service.ts';
import type { ConnectedGitHubAccountClient } from '../core/github-account-client.ts';
import type { GitHubNotificationIntakeClient } from '../channels/github/provider/work-event-types.ts';
import automationThreadGateway from './automations/automation-thread-gateway.ts';
import observeResetUnresolved from './openclaw-reset-unresolved.ts';
import { nativeObject } from '../utils/native-object.ts';
import { listNativeAutomations } from './automations/automation-gateway.ts';
import { openclawIntakeAutomationId } from './automations/openclaw-intake-policy.ts';
import observeRetirementSession from './tasks/retirement/openclaw-retirement-observation.ts';
import { type OpenClawDispatchRecord } from './tasks/dispatch/openclaw-dispatch-state.ts';
import NotificationResetStore, {
  type NotificationResetRecord,
} from './notification-reset-state.ts';
import resetNotifications, {
  previewNotificationReset,
  type NotificationResetAdapter,
  type NotificationResetPreview,
} from './notification-reset.ts';
import {
  notificationResetResources,
  resetInventoryRevision,
  encodeResetInventory,
  type ResetInventory,
} from './notification-reset-inventory.ts';

interface Dependencies {
  root: string;
  intake: Pick<OpenClawIntake, 'select'>;
  automations: Pick<
    AutomationService,
    'notificationResetSnapshot' | 'notificationResetToggle' | 'notificationResetReplace'
  > &
    Partial<Pick<AutomationService, 'notificationResetPickupSnapshot'>>;
  credential: Pick<SessionDispatchCredential, 'use'>;
  worktrees: Pick<TrustedGitWorktreeService, 'inspectGitHub' | 'cleanupGitHub'>;
  connect(
    manifest: AgentManifest,
    workspace: string,
  ): Promise<{
    account: Pick<ConnectedGitHubAccountClient, 'identity' | 'execute'>;
    client: GitHubNotificationIntakeClient;
  }>;
}

/** the operator owns reset; scheduled and agent-bound dispatch never receive this adapter. */
export default class OpenClawNotificationReset {
  constructor(readonly dependencies: Dependencies) {}

  private async target(manifest: AgentManifest, workspaceDir: string, purge: boolean) {
    const deps = this.dependencies;
    const {
      store: intake,
      workspace,
      selected,
      dispatch,
    } = await deps.intake.select(manifest, workspaceDir);
    const scope = intake.location.scope;
    const journal = dispatch(deps.root);
    const store = new NotificationResetStore(scope, intake.agentStorage);
    const inventory = (record: NotificationResetRecord) =>
      JSON.parse(record.inventory) as Omit<ResetInventory, 'records'> & {
        records: OpenClawDispatchRecord[];
      };
    const observeSession = async (
      request: DispatchRequest,
      record: NotificationResetRecord,
      entry: OpenClawDispatchRecord,
    ) => {
      const current = await observeRetirementSession(
        request,
        entry,
        manifest.agent.id,
        entry.sourceThreadId,
      );
      if (current?.unavailableSession && current.unavailableSession !== 'not-found') {
        const warning = `notification-reset-session-unavailable: chat ***${entry.threadId?.slice(-4) ?? 'none'}; ${current.unavailableSession}; native archival is not verified; checkout cleanup remains independently checked`;
        record.warnings = [...new Set([...(record.warnings ?? []), warning])];
      }
      return current;
    };
    const observe = async (record: NotificationResetRecord, protect = false) => {
      const automation = JSON.parse(record.automation);
      const sources = new Set(
        inventory(record).records.map(({ sourceThreadId }) => sourceThreadId),
      );
      if (typeof automation.sessionKey === 'string') sources.add(automation.sessionKey);
      if (
        !sources.size &&
        !inventory(record).records.some((entry) => entry.threadId || entry.request)
      )
        return true;
      return deps.credential.use({}, async (transport) => {
        const request: DispatchRequest = (method, params) => {
          const key = params.sessionKey ?? params.key;
          const cwd = params.workspaceDir;
          return withNotificationResetDiagnostic(
            {
              phase: record.phase,
              operation: method,
              ...(typeof key === 'string'
                ? { resource: { kind: 'chat' as const, description: key } }
                : typeof cwd === 'string'
                  ? { resource: { kind: 'worktree' as const, description: cwd } }
                  : {}),
            },
            () => transport(method, params),
          );
        };
        for (const key of sources) {
          const gateway = async (method: string, params: Record<string, unknown>) => {
            const result = await request(method, params);
            if (!nativeObject(result))
              throw new Error('notification-reset-native-response-invalid');
            return result;
          };
          let originSessionId: string | undefined;
          if (key === automation.sessionKey) {
            const source = await automationThreadGateway(gateway, {
              agentId: manifest.agent.id,
              workspaceDir: workspace,
              scope,
            }).lookup(key);
            if (!source) continue;
          } else {
            // ordinary origins belong to the agent, not necessarily a per-chat workspace.
            const resolved = await gateway('sessions.resolve', {
              key,
              agentId: manifest.agent.id,
              allowMissing: true,
            });
            if (
              resolved.ok === false &&
              (resolved.candidates === undefined ||
                (Array.isArray(resolved.candidates) && resolved.candidates.length === 0))
            )
              continue;
            if (
              resolved.ok !== true ||
              resolved.key !== key ||
              resolved.agentId !== manifest.agent.id
            )
              throw new Error('notification-reset-source-owner-mismatch');
            const { session } = await gateway('sessions.describe', { key });
            if (
              !nativeObject(session) ||
              session.key !== key ||
              session.agentId !== manifest.agent.id ||
              typeof session.sessionId !== 'string' ||
              !session.sessionId
            )
              throw new Error('notification-reset-source-observation-unavailable');
            originSessionId = session.sessionId;
          }
          const response = await request('chat.history', { sessionKey: key, limit: 1 });
          if (
            !nativeObject(response) ||
            !nativeObject(response.sessionInfo) ||
            !nativeObject(response.pendingInputs)
          )
            throw new Error('notification-reset-coordinator-observation-unavailable');
          if (originSessionId && response.sessionId !== originSessionId)
            throw new Error('notification-reset-source-observation-unavailable');
          if (response.sessionInfo.hasActiveRun !== false || response.pendingInputs.total !== 0)
            return false;
        }
        const records = inventory(record).records;
        const jobs = protect
          ? await listNativeAutomations(async (method, params) => {
              const response = await request(method, params);
              if (!nativeObject(response))
                throw new Error('notification-reset-automation-inventory-unavailable');
              return response;
            })
          : undefined;
        const owners = new Set(records.map(({ sourceThreadId }) => sourceThreadId));
        for (const entry of records) {
          if (entry.request && !entry.threadId) {
            if (record.fresh) {
              if (!(await observeResetUnresolved(request, record, entry, manifest.agent.id)))
                return false;
              continue;
            }
            if ('key' in entry.request && entry.request.agentId === manifest.agent.id) {
              const resolved = await request('sessions.resolve', {
                key: entry.request.key,
                agentId: manifest.agent.id,
                allowMissing: true,
              });
              if (
                nativeObject(resolved) &&
                resolved.ok === false &&
                (resolved.candidates === undefined ||
                  (Array.isArray(resolved.candidates) && resolved.candidates.length === 0))
              )
                continue;
            }
            throw new Error('notification-reset-session-creation-unresolved');
          }
          if (!entry.threadId) continue;
          const current = await observeSession(request, record, entry);
          if (!current) throw new Error('notification-reset-session-unverified');
          if (!current.idle && !current.unavailableSession) return false;
          if (protect) {
            const owned = (value: unknown): boolean =>
              value === entry.threadId ||
              value === `session:${entry.threadId}` ||
              (Array.isArray(value)
                ? value.some(owned)
                : nativeObject(value) && Object.values(value).some(owned));
            if (current.row?.pinned === true || owners.has(entry.threadId) || owned(jobs))
              throw new Error('notification-reset-resource-protected');
          }
        }
        return true;
      });
    };
    const participant = (jobId: string): NotificationResetAdapter => ({
      inventoryRevision: () => resetInventoryRevision(journal),
      fence: (run) => intake.exclusive(() => journal.exclusive(() => run(), true)),
      snapshot: async () => {
        const records = (await journal.read()).records;
        const state =
          managedIssueState(await intake.read(), records) ??
          (await notificationResetBaseline({
            scope,
            workspace,
            agentId: manifest.agent.id,
            policy: selected,
            identity: async () => (await deps.connect(manifest, workspace)).client.identity,
          }));
        if (state.agentId !== manifest.agent.id || state.workspaceDir !== workspace)
          throw new Error('notification-reset-scope-changed');
        const contents = { intake: state, records };
        const resources =
          purge && jobId === openclawIntakeAutomationId ? notificationResetResources(contents) : [];
        for (const resource of resources.filter(({ kind }) => kind === 'worktree')) {
          const entry = records.find(({ id }) => id === resource.identity)!;
          const item = dispatchAdmission(entry, state.records);
          if (!item) throw new Error('notification-reset-intake-identity-missing');
          const { client } = await deps.connect(manifest, workspace);
          const repository = await client.getRepository(
            item.repository.owner.login,
            item.repository.name,
          );
          if (
            repository.nodeId !== item.repository.nodeId ||
            repository.databaseId !== item.repository.databaseId
          )
            throw new Error('notification-reset-repository-changed');
          const observed = await deps.worktrees.inspectGitHub({
            agentId: manifest.agent.id,
            attemptId: entry.worktreeAttemptId,
            separateCheckout: Boolean(
              entry.separateCheckout || entry.manualIssue?.fresh || entry.predecessorId,
            ),
            cloneUrl: repository.cloneUrl,
            defaultBranch: repository.defaultBranch,
            repositoryDatabaseId: repository.databaseId,
            itemDatabaseId: item.issue.databaseId,
            itemNumber: item.issue.number,
            itemType: managedPullRequest(item) ? 'pull-request' : 'issue',
          });
          if (observed && observed.path !== entry.worktree)
            throw new Error('notification-reset-worktree-changed');
          resource.custody = JSON.stringify(
            observed ? { path: observed.path, branch: observed.branch } : { missing: true },
          );
        }
        const automation = await deps.automations.notificationResetSnapshot(
          manifest,
          workspace,
          jobId,
        );
        if (automation.sessionKey)
          resources.unshift({
            id: `coordinator:${automation.sessionKey}`,
            kind: 'coordinator',
            description: automation.sessionKey,
            identity: automation.nativeId,
            details: [
              'archive the notification conversation and create a fresh coordinator; reconnect the paused schedule',
            ],
            state: 'pending',
          });
        return {
          runtime: 'openclaw',
          agentId: manifest.agent.id,
          workspace,
          scope,
          automation: JSON.stringify(automation),
          inventory: encodeResetInventory(contents),
          resources,
        };
      },
      pause: async (record) => {
        const expected = JSON.parse(record.automation);
        const observed = await deps.automations.notificationResetSnapshot(
          manifest,
          workspace,
          expected.id,
        );
        if (observed.hash !== expected.hash || observed.nativeId !== expected.nativeId)
          throw new Error('notification-reset-automation-changed');
        if (!observed.enabled) return { status: 'done' };
        if (!record.pauseAttempted) {
          try {
            await deps.automations.notificationResetToggle(manifest, workspace, expected, false);
            return { status: 'done' };
          } catch {
            /* observe a manual pause on later polls; do not repeat the failed write. */
          }
        }
        return {
          status: 'waiting',
          code: 'notification-reset-pause-required',
          instruction:
            'automatic pause could not be verified; pause the selected intake in the scheduler; waiting for it to stop accepting work',
        };
      },
      idle: async (record) =>
        (await observe(record))
          ? { status: 'done' }
          : {
              status: 'waiting',
              code: 'notification-reset-turns-active',
              instruction: 'waiting for managed turns to finish; no turns will be aborted',
            },
      clear: async (record) => {
        await journal.reset(record.id);
      },
      baseline: async (record) => {
        await intake.reset(record.baselineAt!, inventory(record).intake);
      },
      coordinator: async (record, save) => {
        const expected = JSON.parse(record.automation);
        if (!expected.sessionKey) throw new Error('notification-reset-coordinator-missing');
        await deps.credential.use({}, async (transport) => {
          const request = async (method: string, params: Record<string, unknown>) => {
            const result = await transport(method, params);
            if (!nativeObject(result))
              throw new Error('notification-reset-native-response-invalid');
            return result;
          };
          const adapter = automationThreadGateway(request, {
            agentId: manifest.agent.id,
            workspaceDir: workspace,
            scope,
          });
          const existing = await adapter.lookup(expected.sessionKey);
          if (!existing || existing.archived) return;
          const paused = await deps.automations.notificationResetSnapshot(
            manifest,
            workspace,
            expected.id,
          );
          if (
            paused.enabled ||
            paused.nativeId !== expected.nativeId ||
            paused.hash !== expected.hash
          )
            throw new Error('notification-reset-automation-changed');
          const response = await request('sessions.describe', { key: expected.sessionKey });
          const row = response.session;
          if (
            !nativeObject(row) ||
            row.key !== expected.sessionKey ||
            row.agentId !== manifest.agent.id ||
            typeof row.sessionId !== 'string'
          )
            throw new Error('notification-reset-coordinator-observation-unavailable');
          const jobs = await listNativeAutomations(request);
          if (
            row.pinned === true ||
            jobs.some(
              (job) =>
                job.id !== expected.nativeId &&
                job.sessionTarget === `session:${expected.sessionKey}`,
            )
          )
            throw new Error('notification-reset-resource-protected');
          const history = await request('chat.history', {
            sessionKey: expected.sessionKey,
            limit: 1,
          });
          if (
            !nativeObject(history.sessionInfo) ||
            history.sessionInfo.hasActiveRun !== false ||
            !nativeObject(history.pendingInputs) ||
            history.pendingInputs.total !== 0
          )
            throw new Error('notification-reset-turns-active');
          if (record.coordinatorArchiveAttempted)
            throw new Error('notification-reset-native-action-unverified');
          record.coordinatorArchiveAttempted = true;
          await save(record);
          await request('sessions.patch', {
            key: expected.sessionKey,
            expectedSessionId: row.sessionId,
            ...(typeof row.lifecycleRevision === 'string'
              ? { expectedLifecycleRevision: row.lifecycleRevision }
              : {}),
            archived: true,
          });
          if (!(await adapter.lookup(expected.sessionKey))?.archived)
            throw new Error('notification-reset-archive-unverified');
        });
        const updated = await deps.automations.notificationResetReplace(
          manifest,
          workspace,
          expected,
          record.coordinatorUpdateAttempted === true,
          async () => {
            record.coordinatorUpdateAttempted = true;
            await save(record);
          },
        );
        return { status: 'done', automation: JSON.stringify(updated) };
      },
      restore: async (record) => {
        await deps.automations.notificationResetToggle(
          manifest,
          workspace,
          JSON.parse(record.automation),
          true,
        );
        return { status: 'done' };
      },
      purge: async (record, resource) => {
        if (!(await observe(record, true)))
          return { status: 'waiting', code: 'notification-reset-turns-active' };
        if (record.resources.find(({ id }) => id === resource.id)?.state === 'preserved')
          return { status: 'done' };
        const retained = inventory(record);
        const entry = retained.records.find(({ id }) => id === resource.identity);
        if (!entry) throw new Error('notification-reset-resource-identity-missing');
        if (resource.kind === 'chat') {
          await deps.credential.use({}, async (request) => {
            const current = await observeSession(request, record, entry);
            if (current?.unavailableSession) return;
            if (!current?.idle) throw new Error('notification-reset-turns-active');
            if (!current.archived)
              await request('sessions.patch', {
                key: entry.threadId,
                expectedSessionId: current.row.sessionId,
                ...(typeof current.row.lifecycleRevision === 'string'
                  ? { expectedLifecycleRevision: current.row.lifecycleRevision }
                  : {}),
                archived: true,
              });
            const after = await observeSession(request, record, entry);
            if (!after?.unavailableSession && (!after?.archived || !after.idle))
              throw new Error('notification-reset-archive-unverified');
          });
          return { status: 'done' };
        }
        const item = dispatchAdmission(entry, retained.intake.records);
        if (!item) throw new Error('notification-reset-intake-identity-missing');
        if (resource.kind === 'pull-request')
          throw new Error('notification-reset-remote-effect-forbidden');
        const connected = await deps.connect(manifest, workspace);
        const repository = await connected.client.getRepository(
          item.repository.owner.login,
          item.repository.name,
        );
        if (
          repository.nodeId !== item.repository.nodeId ||
          repository.databaseId !== item.repository.databaseId
        )
          throw new Error('notification-reset-repository-changed');
        const input = {
          agentId: manifest.agent.id,
          attemptId: entry.worktreeAttemptId,
          separateCheckout: Boolean(
            entry.separateCheckout || entry.manualIssue?.fresh || entry.predecessorId,
          ),
          cloneUrl: repository.cloneUrl,
          defaultBranch: repository.defaultBranch,
          itemDatabaseId: item.issue.databaseId,
          itemNumber: item.issue.number,
          itemType: managedPullRequest(item) ? ('pull-request' as const) : ('issue' as const),
          repositoryDatabaseId: repository.databaseId,
        };
        const observed = await deps.worktrees.inspectGitHub(input);
        const absent = async () =>
          !(await lstat(entry.worktree!).catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return undefined;
            throw error;
          }));
        if (!observed) {
          if (!(await absent()))
            throw new Error('notification-reset-worktree-ownership-unresolved');
          return { status: 'done' };
        }
        const custody = JSON.parse(resource.custody!);
        if (
          observed.path !== entry.worktree ||
          observed.path !== custody.path ||
          observed.branch !== custody.branch
        )
          throw new Error('notification-reset-worktree-changed');
        // protect any native conversation outside the retained management set.
        await deps.credential.use({}, async (request) => {
          for (let offset = 0; offset < 10000; offset += 100) {
            const result = await request('sessions.list', {
              archived: 'all',
              workspaceDir: entry.worktree,
              includeGlobal: true,
              includeUnknown: true,
              limit: 100,
              offset,
            });
            if (
              !nativeObject(result) ||
              !Array.isArray(result.sessions) ||
              result.sessions.some((row) => !nativeObject(row))
            )
              throw new Error('notification-reset-session-inventory-unavailable');
            if (
              result.sessions.some(
                (row) => !retained.records.some((other) => other.threadId === row.key),
              )
            )
              throw new Error('notification-reset-worktree-shared');
            if (result.sessions.length < 100) return;
          }
          throw new Error('notification-reset-session-inventory-incomplete');
        });
        const result = await deps.worktrees.cleanupGitHub({
          ...input,
          worktree: { path: observed.path, branch: observed.branch },
          purge: true,
        });
        if (!['removed', 'missing'].includes(result.status))
          throw new Error(`notification-reset-worktree-${result.status}`);
        if (!(await absent())) throw new Error('notification-reset-worktree-removal-unverified');
        return { status: 'done' };
      },
    });
    const adapter = notificationResetPickup(
      participant(openclawIntakeAutomationId),
      participant(issuePickupAutomationId),
      async () =>
        (await deps.automations.notificationResetPickupSnapshot?.(manifest, workspace))
          ? participant(issuePickupAutomationId).snapshot()
          : undefined,
    );
    return { store, adapter };
  }
  async preview(manifest: AgentManifest, workspace: string, purge: boolean, fresh = false) {
    const { store, adapter } = await this.target(manifest, workspace, purge);
    return previewNotificationReset(store, adapter, purge, fresh);
  }
  async run(manifest: AgentManifest, workspace: string, preview: NotificationResetPreview) {
    const { store, adapter } = await this.target(manifest, workspace, preview.purge);
    return resetNotifications({ store, adapter, preview });
  }
}
