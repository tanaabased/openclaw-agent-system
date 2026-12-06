import { codexPickupStore } from './storage/codex-storage.ts';
import { withDispatchTask } from './tasks/dispatch/dispatch-task-scope.ts';
import IssuePickupFailure from './issue-pickup-failure.ts';
import { omit } from 'lodash-es';
import workflowFailure from './tasks/workflow-failure.ts';
import type { GitHubNotificationPolicy } from '../channels/github/workflow-policy.ts';
import issuePickupReport from './issue-pickup-report.ts';
import { codexHeartbeatEnvelope } from './codex-heartbeat.ts';
import codexCapacity, { codexItemOccupied } from './tasks/dispatch/codex-capacity.ts';
import {
  issuePickupAutomationId,
  issuePickupConfigurationCode,
} from './automations/issue-pickup-jobs.ts';
import issuePickup, { pickupAuthority, type PickupInput } from './issue-pickup.ts';
import withPickupJournal from './issue-pickup-journal.ts';
import type { IssuePickupClient } from '../channels/github/provider/issue-pickup-client.ts';
import { assertDispatchStorage } from './tasks/dispatch/dispatch-storage.ts';
import type { IssuePickupAuthority } from './issue-pickup-authority.ts';
import { connectCodexGitHub } from './codex-github-client.ts';
import {
  selectCodexTaskContext,
  type CodexTaskContextDependencies,
} from './tasks/context/codex-task-context.ts';
import { registerVerifiedScan } from './codex-intake-occurrence.ts';
import type CodexDispatchStore from './tasks/dispatch/codex-dispatch-state.ts';
import { codexDispatchNative } from './tasks/dispatch/codex-dispatch-native.ts';
import { connectCodexThreads } from './codex-thread-client.ts';

import codexIssueNotice from './codex-issue-notice.ts';
import { CodexAutomationError } from './automations/automation-errors.ts';
import {
  inspectCodexDispatchActivation,
  inspectCodexPickupActivation,
} from './automations/codex-automation-activation.ts';
import {
  IntakeError,
  intakeRemediation,
  type IntakeState,
} from '../channels/github/intake/record-store.ts';
import scanAssignments from '../channels/github/intake/scan-assignments.ts';
import { githubIdentityMatches } from '../channels/github/provider/work-item.ts';
import type { GitHubNotificationIntakeClient } from '../channels/github/provider/work-event-types.ts';

export interface CodexIntakeDependencies extends CodexTaskContextDependencies {
  issuePickup?: IssuePickupAuthority;
  pickupActivation?: (
    acceptedOccurrence: boolean,
  ) => Promise<{ threadId: string; nativeId: string }>;
  assertActive?: () => Promise<void>;
  threadId?: string;
  intakeNative?: Pick<ReturnType<typeof codexDispatchNative>, 'occurrence'>;
  now?: () => number;
  connect?: (workspace: string, signal: AbortSignal) => Promise<GitHubNotificationIntakeClient>;
}

async function connectSelected(
  current: Awaited<ReturnType<typeof selectCodexTaskContext>>,
  deps: CodexIntakeDependencies,
  signal: AbortSignal,
) {
  if (!current.policy) throw new IntakeError('intake-policy-disabled');
  const { policy, username } = current.policy;
  const client = await (deps.connect ?? connectCodexGitHub)(current.workspace, signal);
  await current.store.identities.resolve(policy, client, 'assignment');
  const pin = policy.issueAssignment?.allowed.find(
    (actor) => actor.login.toLowerCase() === username.toLowerCase(),
  );
  if (
    client.identity.login.toLowerCase() !== username.toLowerCase() ||
    (pin && pin.nodeId !== client.identity.nodeId)
  )
    throw new IntakeError('intake-github-identity-mismatch');
  return client;
}

/** authorized install verifies native identity before it prepares an active schedule write. */
export async function preflightCodexIntake(pluginData: string, deps: CodexIntakeDependencies = {}) {
  const current = await selectCodexTaskContext(pluginData, deps);
  const client = await connectSelected(current, deps, AbortSignal.timeout(30_000));
  const state = await current.store.read();
  if (state && !githubIdentityMatches(state.account, client.identity))
    throw new IntakeError('intake-account-changed');
  return { manifestDigest: current.digest };
}

async function assertCodexIntakeActive(
  pluginData: string,
  current: Awaited<ReturnType<typeof selectCodexTaskContext>>,
  deps: CodexIntakeDependencies,
) {
  try {
    if (deps.assertActive) await deps.assertActive();
    else
      return await inspectCodexDispatchActivation(
        pluginData,
        current.automationBinding,
        false,
        false,
        'intake',
      );
  } catch (error) {
    if (error instanceof CodexAutomationError) throw new IntakeError(error.code);
    throw error;
  }
}

export async function runCodexIntake(
  pluginData: string,
  activate = false,
  deps: CodexIntakeDependencies = {},
) {
  let selectedScope: string | undefined;
  try {
    const current = await selectCodexTaskContext(pluginData, deps);
    selectedScope = current.store.location.scope;
    if (!current.policy) throw new IntakeError('intake-policy-disabled');
    const { policy, digest } = current.policy;
    if (!activate) {
      if (deps.assertActive) await deps.assertActive();
      else if (!deps.threadId) await assertCodexIntakeActive(pluginData, current, deps);
      else {
        const caller = deps.threadId;
        const before = await current.journal.readEnvelope();
        const activation = await inspectCodexDispatchActivation(
          pluginData,
          current.automationBinding,
          false,
          true,
          'intake',
        );
        if (caller !== activation.sourceThreadId)
          throw new IntakeError('dispatch-intake-caller-required');
        const connection = deps.intakeNative
          ? undefined
          : await connectCodexThreads(current.workspace, current.codexHome);
        try {
          const occurrence = await (
            deps.intakeNative ?? codexDispatchNative(connection!.request)
          ).occurrence(caller, 'nativeId' in activation ? activation.nativeId : undefined);
          if ('nativeId' in activation && activation.nativeId !== occurrence.automationId)
            throw new IntakeError('dispatch-occurrence-mismatch');
          if (before.run?.id !== occurrence.id) {
            const active = await assertCodexIntakeActive(pluginData, current, deps);
            if (
              active?.sourceThreadId !== caller ||
              !('nativeId' in active) ||
              active.nativeId !== occurrence.automationId
            )
              throw new IntakeError('dispatch-occurrence-mismatch');
          }
          await registerVerifiedScan(current.journal, before, occurrence);
        } finally {
          await connection?.close();
        }
      }
    }
    const assertCurrent = async () => {
      const fresh = await selectCodexTaskContext(pluginData, deps);
      if (fresh.store.location.scope !== current.store.location.scope)
        throw new IntakeError('intake-workspace-binding-changed');
    };
    const result = await scanAssignments({
      runtime: 'codex',
      readIssuePickup: async () =>
        pickupAuthority((await current.journal.inspectIntake()).issuePickup) ?? deps.issuePickup,
      store: current.store,
      workspaceDir: current.workspace,
      agentId: current.agentId,
      policy,
      policyDigest: digest,
      now: (deps.now ?? Date.now)(),
      activate,
      async connect(signal) {
        await assertCurrent();
        return connectSelected(
          current,
          deps,
          AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
        );
      },
      assertCurrent,
      async readPolicy() {
        await assertCurrent();
        const live = await selectCodexTaskContext(pluginData, deps);
        if (!live.policy) throw new IntakeError('intake-policy-disabled');
        return live.policy;
      },
    });
    return {
      ...result,
      ...(result.status === 'blocked'
        ? {
            notice: codexIssueNotice({
              event: 'failure',
              scan: 'Issue assignments',
              changed: result.changed,
              code: 'code' in result ? result.code : undefined,
            }),
          }
        : 'recovered' in result && result.recovered
          ? { notice: codexIssueNotice({ event: 'intake-recovered', changed: true }) }
          : {}),
    };
  } catch (error) {
    if (
      !activate &&
      error &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'private-state-file-lock-busy'
    )
      return {
        status: 'busy',
        changed: false,
        ...workflowFailure(error, 'private-state-file-lock-busy'),
      };
    // a revoked policy cannot admit work, but its retained evidence can suppress repeated notices.
    if (
      activate ||
      !(error instanceof IntakeError) ||
      ![
        'intake-binding-unavailable',
        'intake-manifest-unavailable',
        'intake-policy-disabled',
        'intake-policy-reconciliation-required',
        'intake-automation-paused',
        'intake-automation-update-required',
        'automation-recovery-required',
        'intake-activation-required',
      ].includes(error.code)
    )
      throw error;
    if (!selectedScope) throw error;
    const fresh = await selectCodexTaskContext(pluginData, deps, {
      resolvePolicy: false,
      inspectionOnly: true,
    });
    if (fresh.store.location.scope !== selectedScope) throw error;
    const store = fresh.store;
    return store.exclusive(async (state, save) => {
      if (!state) throw error;
      const now = (deps.now ?? Date.now)();
      const changed = state.blocker?.code !== error.code;
      const result = { status: 'blocked', code: error.code, changed };
      const next = {
        ...state,
        lastAttemptAt: now,
        blocker: {
          code: error.code,
          since: changed ? now : state.blocker!.since,
          retryAfter: now,
        },
      };
      await save(next);
      return {
        ...result,
        notice: codexIssueNotice({
          event: 'failure',
          scan: 'Issue assignments',
          code: error.code,
          changed: result.changed,
        }),
      };
    });
  }
}

/** inspection neither authenticates nor changes state, and never starts a scan. */
export async function inspectCodexIntake(pluginData: string, deps: CodexIntakeDependencies = {}) {
  let state: IntakeState | undefined;
  let code: string | undefined;
  let journal: CodexDispatchStore | undefined;
  let context: { workspaceDir: string; scope: string } | undefined;
  try {
    const current = await selectCodexTaskContext(pluginData, deps);
    context = { workspaceDir: current.workspace, scope: current.store.location.scope };
    state = await current.store.read();
    journal = current.journal;
    code = !current.policy
      ? 'intake-policy-disabled'
      : !state
        ? 'intake-activation-required'
        : state.blocker?.code;
    if (current.policy && state) await assertCodexIntakeActive(pluginData, current, deps);
  } catch (error) {
    code = error instanceof IntakeError ? error.code : 'intake-inspection-failed';
  }
  let dispatch;
  if (journal) {
    try {
      dispatch = await journal.inspectIntake();
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'dispatch-state-invalid') throw error;
      code = 'dispatch-state-invalid';
    }
  }
  return {
    version: 1,
    status: code ? 'blocked' : 'ready',
    ...(code ? { code, remediation: intakeRemediation(code) } : {}),
    ...context,
    ...(dispatch ? { storage: dispatch.storage } : {}),
    baselineAt: state?.baselineAt ?? null,
    checkpoint: state?.checkpoint ?? null,
    blocker: state?.blocker ?? null,
    records: state?.records ?? [],
  };
}

/** internal enrollment consumer; activation and native model turns are wired by their scheduler owner. */
export async function runCodexIssuePickup(
  pluginData: string,
  input: PickupInput,
  timezone: string,
  deps: CodexIntakeDependencies = {},
) {
  let debug: boolean | undefined;
  let nativeOccurrence: { id: string; automationId: string } | undefined;
  try {
    const current = await selectCodexTaskContext(pluginData, deps);
    debug = current.manifest.debug;
    const enrollmentStore = await codexPickupStore(pluginData, current.manifest);
    const journal = current.journal;
    const verifyNative = async (policy: GitHubNotificationPolicy) => {
      const retained = await enrollmentStore.inspect(policy, 'codex', current.store.location.scope);
      if (!deps.threadId) throw new IntakeError('issue-pickup-native-caller-required');
      const connection = deps.intakeNative
        ? undefined
        : await connectCodexThreads(current.workspace, current.codexHome);
      try {
        const occurrence = await (
          deps.intakeNative ?? codexDispatchNative(connection!.request)
        ).occurrence(
          deps.threadId,
          input.selection || input.cancel ? undefined : retained.nativeId,
        );
        const acceptedOccurrence = Boolean(
          (await journal.inspectIntake()).issuePickup?.operations.some(
            (entry) => entry.runId === occurrence.id,
          ),
        );
        const activation = deps.pickupActivation
          ? await deps.pickupActivation(acceptedOccurrence)
          : await inspectCodexPickupActivation(
              pluginData,
              current.automationBinding,
              acceptedOccurrence,
            );
        if (
          deps.threadId !== activation.threadId ||
          retained.nativeId !== activation.nativeId ||
          (nativeOccurrence && nativeOccurrence.id !== occurrence.id)
        )
          throw new IntakeError('issue-pickup-native-caller-required');
        if (occurrence.automationId !== activation.nativeId)
          throw new IntakeError('issue-pickup-native-caller-required');
        nativeOccurrence = occurrence;
      } finally {
        await connection?.close();
      }
      return retained;
    };
    let authority = deps.issuePickup;
    if (!authority) {
      if (!current.policy) throw new IntakeError('intake-policy-disabled');
      const retained = await verifyNative(current.policy.policy);
      authority = { enrollment: retained.enrollment, receipts: [] };
    }
    return await withDispatchTask('codex', undefined, () =>
      withPickupJournal(journal, input, codexItemOccupied, async (state, save, signal) => {
        const readPolicy = async () => {
          const live = await selectCodexTaskContext(pluginData, deps);
          if (live.store.location.scope !== current.store.location.scope || !live.policy)
            throw new IntakeError('intake-workspace-binding-changed');
          if (!deps.issuePickup) await verifyNative(live.policy.policy);
          return live.policy.policy;
        };
        await readPolicy();
        const client = (await connectSelected(current, deps, signal)) as IssuePickupClient;
        if (
          !client.discoverProject ||
          !client.projectCandidate ||
          !client.projectBlocked ||
          !client.assignProjectIssue
        )
          throw new IntakeError('issue-pickup-provider-unavailable');
        const result = await issuePickup({
          runtime: 'codex',
          scope: current.store.location.scope,
          workspaceDir: current.workspace,
          agentId: current.agentId,
          enrollment: authority.enrollment,
          timezone,
          state,
          save,
          assertWriteCapacity: () => {
            assertDispatchStorage(state, true);
          },
          now: deps.now ?? Date.now,
          readPolicy,
          client,
          instance: enrollmentStore.instance,
          runId: nativeOccurrence?.id ?? authority.enrollment.id,
          occupied: codexItemOccupied,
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
        const report =
          result.status === 'failed' && !input.selection
            ? {
                response: codexIssueNotice({
                  event: 'failure',
                  scan: 'Issue pickup',
                  changed: true,
                  code: result.code,
                  providerDiagnostic:
                    'providerDiagnostic' in result ? result.providerDiagnostic : undefined,
                }).message,
                notify: true,
              }
            : issuePickupReport({
                outcome: result,
                debug: current.manifest.debug,
                capacity: {
                  occupied: codexCapacity(state, reportPolicy.maxConcurrentItems, state.issuePickup)
                    .occupied,
                  limit: reportPolicy.maxConcurrentItems,
                },
              });
        return {
          ...omit(result, ['selectionGuidance']),
          response: codexHeartbeatEnvelope(
            nativeOccurrence?.automationId ?? issuePickupAutomationId,
            report.response,
            report.notify,
          ),
          instructions:
            'instructions' in result
              ? result.instructions
              : 'Reproduce response unchanged as the whole final report. An empty response means no card. Preserve the native notification decision. Report preparation does not prove visible delivery.',
        };
      }),
    );
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw error;
    throw new IssuePickupFailure(error, {
      scan: !input.selection,
      debug,
      automationId: nativeOccurrence?.automationId,
    });
  }
}

/** explicit native automation preparation owns provider checks and the durable reservation. */
export async function prepareCodexPickupEnrollment(
  pluginData: string,
  deps: CodexIntakeDependencies = {},
) {
  const current = await selectCodexTaskContext(pluginData, deps);
  if (!current.policy) throw new IntakeError('intake-policy-disabled');
  const policy = current.policy.policy;
  const code = issuePickupConfigurationCode(policy);
  if (code) throw new IntakeError(code);
  const store = await codexPickupStore(pluginData, current.manifest);
  return store.prepare(
    {
      policy,
      runtime: 'codex',
      scope: current.store.location.scope,
      workspaceDir: current.workspace,
      agentId: current.agentId,
      client: () =>
        connectSelected(current, deps, AbortSignal.timeout(30_000)) as Promise<IssuePickupClient>,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      now: (deps.now ?? Date.now)(),
    },
    current.journal,
  );
}
