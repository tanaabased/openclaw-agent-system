import {
  selectOpenClawTaskContext,
  type OpenClawTaskContextDependencies,
  type OpenClawTaskContext,
} from './tasks/context/openclaw-task-context.ts';
import { omit } from 'lodash-es';
import { realpath } from 'node:fs/promises';
import type { IssuePickupClient } from '../channels/github/provider/issue-pickup-client.ts';
import { bindPickupStore } from './storage/pickup-backend.ts';
import DiscoveryBudget from './discovery-budget.ts';
import { assertDispatchStorage } from './tasks/dispatch/dispatch-storage.ts';
import IssuePickupFailure from './issue-pickup-failure.ts';
import {
  issuePickupAutomationId,
  issuePickupConfigurationCode,
  issuePickupErrorCode,
} from './automations/issue-pickup-jobs.ts';
import { issuePickupPolicyDigest, type IssuePickupAuthority } from './issue-pickup-authority.ts';
import workflowNotice from './workflow-notice.ts';
import issuePickupReport from './issue-pickup-report.ts';
import issuePickup, { pickupAuthority, type PickupInput } from './issue-pickup.ts';
import openClawCapacity, { openClawItemOccupied } from './tasks/dispatch/openclaw-capacity.ts';

import { IntakeError } from '../channels/github/intake/record-store.ts';
import scanAssignments from '../channels/github/intake/scan-assignments.ts';
import {
  githubNotificationRuntimeBlocker,
  githubNotificationRuntimeDiagnostics,
} from '../channels/github/notification-policy.ts';
import type { GitHubNotificationIntakeClient } from '../channels/github/provider/work-event-types.ts';
import type { GitHubNotificationItemSelector } from '../channels/github/provider/work-item.ts';
import { cliDiagnosticContext } from '../core/cli-diagnostic-context.ts';
import type { AgentSystemLifecycleContribution } from '../core/lifecycle-registry.ts';
import sessionDispatchRequirements from './lifecycle/session-dispatch-requirements.ts';
import type { AgentManifest } from '../manifest/types.ts';
import assignmentIntakePolicy from './automations/assignment-intake-policy.ts';

export interface OpenClawIntakeDependencies extends OpenClawTaskContextDependencies {
  issuePickup?: IssuePickupAuthority;
  connect(
    input: { manifest: AgentManifest; workspaceDir: string },
    signal: AbortSignal,
  ): Promise<GitHubNotificationIntakeClient>;
  now?: () => number;
  readiness?(
    manifest: AgentManifest,
    workspace: string,
    automationId?: string,
    expectedNativeId?: string,
    signal?: AbortSignal,
  ): Promise<string | undefined>;
  readinessFailure?(error: unknown): void;
}

/** Workflow admission only. No sessions, assessment results, V1 files or publication. */
export default class OpenClawIntake {
  constructor(readonly dependencies: OpenClawIntakeDependencies) {}
  select(manifest: AgentManifest, workspaceDir: string, options: { resolvePolicy?: boolean } = {}) {
    return selectOpenClawTaskContext(this.dependencies, manifest, workspaceDir, options);
  }
  pickupStore(manifest: AgentManifest) {
    const { sqliteInstallation } = this.dependencies;
    return (
      sqliteInstallation &&
      bindPickupStore(sqliteInstallation, manifest.agent.id, manifest.storage?.backend)
    );
  }
  async readiness(
    manifest: AgentManifest,
    workspace: string,
    automationId?: string,
    expectedNativeId?: string,
    signal?: AbortSignal,
  ) {
    try {
      return await this.dependencies.readiness?.(
        manifest,
        workspace,
        automationId,
        expectedNativeId,
        signal,
      );
    } catch (error) {
      signal?.throwIfAborted();
      this.dependencies.readinessFailure?.(error);
      return 'automation-observation-unavailable';
    }
  }
  /** consumes trusted enrollment without creating a schedule or a competing execution loop. */
  async pickup(
    manifest: AgentManifest,
    workspaceDir: string,
    input: PickupInput,
    timezone: string,
    occurrence?: { nativeId: string; runId?: string; assertCurrent(): Promise<void> },
  ) {
    try {
      const { store, workspace, dispatch } = await this.select(manifest, workspaceDir);
      const pickupStore = await this.pickupStore(manifest);
      let authority = this.dependencies.issuePickup;
      if (!authority) {
        if (!pickupStore || !manifest.github?.notifications || !occurrence)
          throw new IntakeError('issue-pickup-native-caller-required');
        await occurrence.assertCurrent();
        const retained = await pickupStore.inspect(
          manifest.github.notifications,
          'openclaw',
          store.location.scope,
        );
        if (retained.nativeId !== occurrence.nativeId)
          throw new IntakeError('issue-pickup-native-caller-required');
        authority = { enrollment: retained.enrollment, receipts: [] };
      }
      const journal = dispatch(store.location.root);
      return await journal.runPickup(input, async (state, save, signal) => {
        const readPolicy = async () => {
          const loaded = await this.dependencies.manifestService.loadForAgentId(
            manifest.agent.id,
            'service',
          );
          if (
            loaded.status !== 'loaded' ||
            (await realpath(loaded.scope.workspaceDir)) !== workspace ||
            loaded.manifest.agent.id !== manifest.agent.id
          )
            throw new IntakeError('intake-workspace-binding-changed');
          const live = assignmentIntakePolicy(loaded.manifest, 'openclaw');
          if (!live) throw new IntakeError('intake-policy-disabled');
          if (!this.dependencies.issuePickup) {
            await occurrence!.assertCurrent();
            await pickupStore!.inspect(live.policy, 'openclaw', store.location.scope);
          }
          return live.policy;
        };
        await readPolicy();
        const client = (await this.dependencies.connect(
          { manifest, workspaceDir: workspace },
          signal,
        )) as IssuePickupClient;
        if (
          !client.discoverProject ||
          !client.projectCandidate ||
          !client.projectBlocked ||
          !client.assignProjectIssue
        )
          throw new IntakeError('issue-pickup-provider-unavailable');
        const result = await issuePickup({
          runtime: 'openclaw',
          scope: store.location.scope,
          workspaceDir: workspace,
          agentId: manifest.agent.id,
          enrollment: authority.enrollment,
          timezone,
          state,
          save,
          assertWriteCapacity: () => {
            assertDispatchStorage(state, true);
          },
          now: this.dependencies.now ?? Date.now,
          readPolicy,
          client,
          instance: {
            inspect: async () => pickupStore?.instance.inspect(),
          },
          runId: occurrence?.runId ?? authority.enrollment.id,
          occupied: openClawItemOccupied,
          input,
        });
        if (['material', 'selection-required', 'discovering'].includes(result.status))
          return {
            ...result,
            response: '',
            instructions:
              'instructions' in result
                ? result.instructions
                : result.status === 'discovering'
                  ? 'Call pickup again to continue discovery.'
                  : 'Follow next until the complete material is restored before selection.',
          };
        const reportPolicy = await readPolicy();
        const report = issuePickupReport({
          scan: !input.selection,
          outcome: result,
          debug: manifest.debug,
          capacity: {
            occupied: openClawCapacity(state, reportPolicy.maxConcurrentItems, state.issuePickup)
              .occupied,
            limit: reportPolicy.maxConcurrentItems,
          },
        });
        return {
          ...omit(result, ['selectionGuidance']),
          response: report.response,
          instructions:
            'instructions' in result
              ? result.instructions
              : 'Reproduce response unchanged as the whole final report. An empty response means no card. Report preparation does not prove visible delivery.',
        };
      });
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw error;
      throw new IssuePickupFailure(error, { debug: manifest.debug, scan: !input.selection });
    }
  }
  async preparePickup(manifest: AgentManifest, workspaceDir: string) {
    const { selected, store, workspace, dispatch } = await this.select(manifest, workspaceDir);
    const pickupStore = await this.pickupStore(manifest);
    if (!selected || !pickupStore) throw new IntakeError('issue-pickup-activation-required');
    const code = issuePickupConfigurationCode(selected.policy);
    if (code) throw new IntakeError(code);
    await pickupStore.owner();
    const client = (await this.dependencies.connect(
      { manifest, workspaceDir: workspace },
      AbortSignal.timeout(30_000),
    )) as IssuePickupClient;
    if (client.identity.login.toLowerCase() !== selected.username.toLowerCase())
      throw new IntakeError('intake-github-identity-mismatch');
    await store.identities.resolve(selected.policy, client, 'assignment');
    const journal = dispatch(store.location.root);
    const resetGeneration = (await journal.readHeader()).resetGeneration;
    const digest = issuePickupPolicyDigest(selected.policy);
    return pickupStore.prepare({
      policy: selected.policy,
      runtime: 'openclaw',
      scope: store.location.scope,
      workspaceDir: workspace,
      agentId: manifest.agent.id,
      client,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      now: (this.dependencies.now ?? Date.now)(),
      preparation: {
        storageScope: journal.contract.persistence.storageScope,
        resetGeneration,
        assertCurrent: async () => {
          const loaded = await this.dependencies.manifestService.loadForAgentId(
            manifest.agent.id,
            'service',
          );
          const live =
            loaded.status === 'loaded' && assignmentIntakePolicy(loaded.manifest, 'openclaw');
          if (
            loaded.status !== 'loaded' ||
            (await realpath(loaded.scope.workspaceDir)) !== workspace ||
            !live ||
            live.username !== selected.username ||
            !live.policy.issuePickup ||
            issuePickupPolicyDigest(live.policy) !== digest
          )
            throw new IntakeError('issue-pickup-enrollment-changed');
        },
      },
    });
  }
  async inspectPickup(
    manifest: AgentManifest,
    workspaceDir: string,
    gateway?: { unreachable: boolean },
  ) {
    const policy = manifest.github?.notifications;
    if (!policy?.issuePickup) return [];
    let code: string | undefined = issuePickupConfigurationCode(policy);
    try {
      if (!code) {
        const { store, workspace } = await this.select(manifest, workspaceDir);
        const pickupStore = await this.pickupStore(manifest);
        if (!pickupStore) throw new Error('issue-pickup-activation-required');
        const enrollment = await pickupStore.inspect(policy, 'openclaw', store.location.scope);
        if (!enrollment.nativeId) throw new Error('issue-pickup-activation-required');
        if (gateway?.unreachable)
          return [
            {
              component: 'github-intake',
              status: 'unavailable' as const,
              code: 'issue-pickup-gateway-unavailable',
              message: 'issue pickup schedule',
            },
          ];
        code = this.dependencies.readiness
          ? await this.readiness(manifest, workspace, issuePickupAutomationId, enrollment.nativeId)
          : 'issue-pickup-observation-unavailable';
      }
    } catch (error) {
      code = issuePickupErrorCode(error);
    }
    return [
      {
        component: 'github-intake',
        status: code ? ('drift' as const) : ('healthy' as const),
        code: code ?? 'issue-pickup-ready',
        message: code ?? 'Issue pickup enrollment and native schedule are ready.',
        ...(code
          ? {
              remediation:
                'Check the designated installation, cadence and window, then run Install to reconcile its native pickup job. Preserve pending pickup work.',
            }
          : {}),
      },
    ];
  }
  async inspect(manifest: AgentManifest, workspaceDir: string) {
    const blocker = githubNotificationRuntimeBlocker(manifest.github?.notifications, 'openclaw');
    if (blocker)
      return {
        status: 'blocked',
        code: blocker.code,
        baselineAt: null,
        checkpoint: null,
        records: [],
      };
    const { selected, store, dispatch } = await this.select(manifest, workspaceDir);
    const state = await store.read();
    const code = !selected
      ? 'intake-policy-disabled'
      : !state
        ? 'intake-activation-required'
        : state.blocker?.code;
    return {
      status: code ? 'blocked' : 'ready',
      ...(code ? { code } : {}),
      ...(this.dependencies.resetRoot
        ? {
            storage: (await dispatch(this.dependencies.resetRoot).inspectIntake()).storage,
          }
        : {}),
      baselineAt: state?.baselineAt ?? null,
      checkpoint: state?.checkpoint ?? null,
      records: state?.records ?? [],
    };
  }
  async run(
    manifest: AgentManifest,
    workspaceDir: string,
    action: 'check' | 'scan' | 'activate',
    _expectedDigest?: string,
    signal?: AbortSignal,
    selector?: GitHubNotificationItemSelector,
    budget = new DiscoveryBudget(20000, signal),
  ) {
    return this.#run(
      manifest,
      () => this.select(manifest, workspaceDir),
      action,
      signal,
      selector,
      budget,
    );
  }
  /** reuse this check's selected context; admission and commit guards still read live authority. */
  check(
    manifest: AgentManifest,
    current: OpenClawTaskContext,
    signal: AbortSignal | undefined,
    budget: DiscoveryBudget,
  ) {
    return this.#run(manifest, async () => current, 'check', signal, undefined, budget);
  }
  async #run(
    manifest: AgentManifest,
    select: () => Promise<OpenClawTaskContext>,
    action: 'check' | 'scan' | 'activate',
    signal: AbortSignal | undefined,
    selector: GitHubNotificationItemSelector | undefined,
    budget: DiscoveryBudget,
  ) {
    const started = budget.clock();
    signal?.throwIfAborted();
    const deadline = action === 'check' ? budget.signal : AbortSignal.timeout(120000);
    const { selected, store, workspace, dispatch } = await budget.read('intake-scope', select);
    if (!selected) throw new IntakeError('intake-policy-disabled');
    const assertCurrent = async () => {
      signal?.throwIfAborted();
      deadline.throwIfAborted();
      const fresh = await budget.read('intake-manifest', () =>
        this.dependencies.manifestService.loadForAgentId(manifest.agent.id, 'service'),
      );
      if (fresh.status !== 'loaded') throw new IntakeError('intake-manifest-unavailable');
      if (
        fresh.manifest.agent.id !== manifest.agent.id ||
        (await realpath(fresh.scope.workspaceDir)) !== workspace
      )
        throw new IntakeError('intake-workspace-binding-changed');
      return fresh;
    };
    await assertCurrent();
    if (action !== 'activate') {
      const code = await budget.read('automation-readiness', () =>
        this.readiness(manifest, workspace, undefined, undefined, budget.signal),
      );
      if (code)
        return {
          status: 'blocked' as const,
          code,
          notice: workflowNotice({
            event: 'failure',
            scan: 'Issue assignments',
            code,
            changed: true,
          }),
          changed: true,
          diagnostic: {
            phase: 'automation-readiness',
            elapsedMs: Math.max(0, budget.clock() - started),
            reason: code,
          },
        };
    }
    const target = store;
    const result = await scanAssignments({
      runtime: 'openclaw',
      readIssuePickup: async () =>
        pickupAuthority((await dispatch(store.location.root).inspectIntake()).issuePickup) ??
        this.dependencies.issuePickup,
      store: target,
      budget,
      workspaceDir: workspace,
      agentId: manifest.agent.id,
      policy: selected.policy,
      policyDigest: selected.digest,
      now: (this.dependencies.now ?? Date.now)(),
      activate: action === 'activate',
      selector,
      assertCurrent: async () => {
        await assertCurrent();
      },
      readPolicy: async () => {
        const live = await assertCurrent();
        const policy = assignmentIntakePolicy(live.manifest, 'openclaw');
        if (!policy) throw new IntakeError('intake-policy-disabled');
        return policy;
      },
      connect: async (lockSignal) => {
        await assertCurrent();
        const client = await budget.read('assignment-connection', () =>
          this.dependencies.connect(
            { manifest, workspaceDir: workspace },
            AbortSignal.any([lockSignal, deadline, budget.signal, ...(signal ? [signal] : [])]),
          ),
        );
        await budget.read('assignment-identities', () =>
          store.identities.resolve(selected.policy, client, 'assignment'),
        );
        const pin = selected.policy.issueAssignment?.allowed.find(
          (a) => a.login.toLowerCase() === selected.username.toLowerCase(),
        );
        if (
          client.identity.login.toLowerCase() !== selected.username.toLowerCase() ||
          (pin && pin.nodeId !== client.identity.nodeId)
        )
          throw new IntakeError('intake-github-identity-mismatch');
        return client;
      },
    });
    return action !== 'activate' && result.status === 'blocked'
      ? {
          ...result,
          notice: workflowNotice({
            event: 'failure',
            scan: 'Issue assignments',
            code: result.code,
            changed: result.changed,
            providerDiagnostic: result.providerDiagnostic,
          }),
        }
      : result;
  }
  contribution(): AgentSystemLifecycleContribution {
    return {
      id: 'github-intake',
      isConfigured: (manifest) => Boolean(manifest.github?.notifications),
      validate: ({ manifest }) => {
        const diagnostics = githubNotificationRuntimeDiagnostics(
          manifest.github?.notifications,
          'openclaw',
        );
        return {
          code: 'github-notifications-declaration-valid',
          summary: 'GitHub notification declaration',
          diagnostics: diagnostics.map(({ code, message, fieldPath, workflow, remediation }) => ({
            [cliDiagnosticContext]: {
              condition: {
                key: `notification-capability:${workflow}`,
                component: 'github-intake',
                fieldPath,
              },
              remediation: [remediation],
            },
            code,
            message,
            fieldPath,
            severity: 'warning' as const,
          })),
        };
      },
      inspect: async ({ manifest, workspaceDir, gateway }) => {
        const result = await this.inspect(manifest, workspaceDir);
        const diagnostics = githubNotificationRuntimeDiagnostics(
          manifest.github?.notifications,
          'openclaw',
        );
        if (result.code === 'github-notification-runtime-unsupported') return diagnostics;
        return [
          ...diagnostics,
          ...(await this.inspectPickup(manifest, workspaceDir, gateway)),
          ...(result.storage && result.storage.level !== 'normal'
            ? [
                {
                  component: 'github-intake',
                  status: 'warning' as const,
                  code: 'dispatch-storage-' + result.storage.level,
                  message: result.storage.message,
                  remediation:
                    'Complete pending native cleanup; keep existing work in its owning chat.',
                },
              ]
            : []),
          {
            component: 'github-intake',
            status:
              result.code === 'intake-policy-disabled'
                ? 'skipped'
                : result.code
                  ? 'drift'
                  : 'healthy',
            code: result.code ?? 'intake-ready',
            message: result.code ?? 'Intake baseline and policy are aligned.',
          },
        ];
      },
      reconcile: async ({ manifest, workspaceDir, gateway }) => {
        const diagnostics = githubNotificationRuntimeDiagnostics(
          manifest.github?.notifications,
          'openclaw',
        );
        const warnings = diagnostics.map(({ code, message, fieldPath, workflow, remediation }) => ({
          code,
          message,
          [cliDiagnosticContext]: {
            condition: {
              key: `notification-capability:${workflow}`,
              component: 'github-intake',
              fieldPath,
            },
            remediation: [remediation],
          },
        }));
        const blocker = diagnostics.find(
          ({ status, workflow }) => status === 'blocked' && workflow === 'issue-assignment',
        );
        if (blocker)
          return {
            outcomes: [{ ...blocker, status: 'skipped' as const }],
            warnings,
          };
        if (!assignmentIntakePolicy(manifest, 'openclaw')) return { outcomes: [], warnings };
        const state = await this.inspect(manifest, workspaceDir);
        if (
          state.code &&
          ['intake-activation-required', 'intake-policy-reconciliation-required'].includes(
            state.code,
          )
        ) {
          if (gateway?.unreachable && sessionDispatchRequirements(manifest).length)
            return {
              warnings,
              outcomes: [
                {
                  code: 'intake-activation-deferred',
                  status: 'deferred',
                  message: 'activation pending session dispatch enrollment',
                },
              ],
            };
          const result = await this.run(manifest, workspaceDir, 'activate');
          if (result.status !== 'ready')
            throw new IntakeError(result.code ?? 'intake-activation-required');
          return {
            warnings,
            outcomes: [
              {
                component: 'github-intake',
                status: 'updated',
                code: 'intake-activated',
                message: 'Intake baseline and policy retained; no issue sessions created.',
              },
            ],
          };
        }
        return {
          warnings,
          outcomes: [
            {
              component: 'github-intake',
              status: 'unchanged',
              code: 'intake-retained',
              message: 'Intake evidence retained.',
            },
          ],
        };
      },
    };
  }
}
