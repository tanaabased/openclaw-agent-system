import {
  retainSessionDispatchDiagnostic,
  sessionDispatchDiagnosticMessage,
  type SessionDispatchDiagnostic,
} from '../credentials/session-dispatch-diagnostic.ts';
import { withProviderDiagnostic, type ProviderDiagnostic } from '../utils/provider-diagnostic.ts';
import type SetupLifecycleService from '../agent/lifecycle/setup-lifecycle.ts';
import type { AutomationThreadModelObservation } from '../agent/automations/automation-threads.ts';
import setupStepApplies from '../agent/lifecycle/setup-runtime.ts';
import type { AgentSetupRuntime } from '../manifest/setup-schema.ts';
import type { AgentManifest, ManifestDiagnostic } from '../manifest/types.ts';
import {
  selectedSetupPhases,
  type InstallSetupOptions,
} from '../agent/lifecycle/install-options.ts';

export interface AgentSystemLifecycleContext {
  /** shared only within one OpenClaw CLI invocation, never cached across commands. */
  gateway?: { unreachable: boolean };
  manifest: AgentManifest;
  /** Replace the accumulated Codex baseline with the invoking environment during install. */
  rebuildCodexPath?: boolean;
  manualSessionDispatch?: boolean;
  workspaceDir: string;
}

export interface AgentSystemLifecycleExecutionContext extends AgentSystemLifecycleContext {
  /** Selected by the invoking integration, never by manifest or environment values. */
  runtime: AgentSetupRuntime;
  sessionDispatchConsent?: boolean;
  assertEnrollmentCurrent?(): void;
  signal?: AbortSignal;
  /** Recheck one chat-approved plan before each lifecycle boundary. */
  assertCurrent?(): Promise<void>;
}

export type AgentSystemLifecycleOutcomeStatus =
  'created' | 'deferred' | 'removed' | 'skipped' | 'unchanged' | 'updated';

export interface AgentSystemLifecycleAutomationFacts {
  automationName?: string;
  automationRouting?:
    { mode: 'independent' } | { mode: 'persistent'; threadId: string; outcome: string };
  settings?: AutomationThreadModelObservation;
}

export interface AgentSystemLifecycleOutcome extends AgentSystemLifecycleAutomationFacts {
  code: string;
  component: string;
  stepId?: string;
  message: string;
  status: AgentSystemLifecycleOutcomeStatus;
}

export interface AgentSystemLifecycleWarning {
  code: string;
  component: string;
  stepId?: string;
  message: string;
}

export type AgentSystemLifecycleFindingStatus =
  'blocked' | 'drift' | 'healthy' | 'manual' | 'skipped' | 'unavailable' | 'warning';

export interface AgentSystemLifecycleFinding extends AgentSystemLifecycleAutomationFacts {
  providerDiagnostic?: ProviderDiagnostic;
  sessionDispatchDiagnostic?: SessionDispatchDiagnostic;
  storageMigration?: { database: string; pending: string[] };
  code: string;
  component: string;
  stepId?: string;
  message: string;
  remediation?: string;
  status: AgentSystemLifecycleFindingStatus;
}

export interface AgentSystemLifecycleValidationCheck {
  code: string;
  component: string;
  message: string;
  status: 'valid';
}

export interface AgentSystemLifecycleValidationResult {
  checks: AgentSystemLifecycleValidationCheck[];
  diagnostics: ManifestDiagnostic[];
}

export interface AgentSystemLifecycleReconcileResult {
  outcomes: AgentSystemLifecycleOutcome[];
  warnings: AgentSystemLifecycleWarning[];
}

export interface AgentSystemLifecycleWorkItem {
  component: string;
  stepId?: string;
}

export interface AgentSystemLifecycleProgress extends AgentSystemLifecycleReconcileResult {
  unattempted: AgentSystemLifecycleWorkItem[];
}

export class AgentSystemLifecycleError extends Error {
  override name = 'AgentSystemLifecycleError';
  readonly rawMessage: string;
  readonly sessionDispatchDiagnostic?: SessionDispatchDiagnostic;

  constructor(
    readonly component: string,
    readonly code: string,
    message: string,
    options?: ErrorOptions,
    readonly providerDiagnostic?: ProviderDiagnostic,
    readonly stepId?: string,
    readonly progress?: AgentSystemLifecycleProgress,
    sessionDispatchDiagnostic?: SessionDispatchDiagnostic,
  ) {
    const safe =
      sessionDispatchDiagnostic === undefined
        ? undefined
        : retainSessionDispatchDiagnostic(sessionDispatchDiagnostic);
    super(
      withProviderDiagnostic(
        safe ? `${message} ${sessionDispatchDiagnosticMessage(safe)}` : message,
        providerDiagnostic,
      ),
      options,
    );
    this.sessionDispatchDiagnostic = safe;
    this.rawMessage = message;
  }

  withInstallProgress(
    completed: AgentSystemLifecycleReconcileResult,
    remaining: AgentSystemLifecycleWorkItem[],
  ) {
    return new AgentSystemLifecycleError(
      this.component,
      this.code,
      this.rawMessage,
      this.cause === undefined ? undefined : { cause: this.cause },
      this.providerDiagnostic,
      this.stepId,
      {
        outcomes: [...completed.outcomes, ...(this.progress?.outcomes ?? [])],
        warnings: [...completed.warnings, ...(this.progress?.warnings ?? [])],
        unattempted: [...(this.progress?.unattempted ?? []), ...remaining],
      },
      this.sessionDispatchDiagnostic,
    );
  }
}

type ContributionDiagnostic = Omit<ManifestDiagnostic, 'component'>;
type ContributionFinding = Omit<AgentSystemLifecycleFinding, 'component'>;
type ContributionOutcome = Omit<AgentSystemLifecycleOutcome, 'component'>;
type ContributionWarning = Omit<AgentSystemLifecycleWarning, 'component'>;

export interface AgentSystemLifecycleContribution {
  id: string;
  isConfigured(manifest: AgentManifest): boolean;
  /** Perform deterministic declaration checks without resolving credentials or inspecting state. */
  validate?(context: AgentSystemLifecycleContext):
    | {
        code: string;
        diagnostics?: readonly ContributionDiagnostic[];
        summary: string;
      }
    | undefined;
  /** Inspect owned state without repairing it. */
  inspect?(
    context: AgentSystemLifecycleContext & { runtime?: AgentSetupRuntime },
  ): Promise<readonly ContributionFinding[]>;
  /** Reconcile owned state only during an explicit install. */
  reconcile?(context: AgentSystemLifecycleContext & { runtime?: AgentSetupRuntime }): Promise<{
    outcomes: readonly ContributionOutcome[];
    warnings?: readonly ContributionWarning[];
  }>;
}

type OrderedContribution = AgentSystemLifecycleContribution & { stepIds?: readonly string[] };

function pendingWork(
  contributions: readonly OrderedContribution[],
): AgentSystemLifecycleWorkItem[] {
  return contributions.flatMap(({ id, stepIds }) =>
    stepIds ? stepIds.map((stepId) => ({ component: id, stepId })) : [{ component: id }],
  );
}

/** Preserve registration order around the pre-agent and agent-bound setup boundaries. */
export default class AgentSystemLifecycleRegistry {
  readonly #contributions: readonly AgentSystemLifecycleContribution[];

  constructor(
    contributions: readonly AgentSystemLifecycleContribution[],
    private readonly setupLifecycle?: Pick<SetupLifecycleService, 'inspect' | 'reconcile'>,
    private readonly mode: 'default' | 'openclaw-cli' = 'default',
  ) {
    const ids = new Set<string>();
    for (const contribution of contributions) {
      if (contribution.id === 'setup') throw new Error('The setup lifecycle id is reserved.');
      if (ids.has(contribution.id)) {
        throw new Error(`Duplicate Agent System lifecycle contribution id: ${contribution.id}.`);
      }
      ids.add(contribution.id);
    }
    this.#contributions = [...contributions];
  }

  validate(context: AgentSystemLifecycleContext): AgentSystemLifecycleValidationResult {
    const checks: AgentSystemLifecycleValidationCheck[] = [];
    const diagnostics: ManifestDiagnostic[] = [];
    for (const contribution of this.#configured(context.manifest)) {
      let result;
      try {
        result = contribution.validate?.(context);
      } catch {
        diagnostics.push({
          code: `${contribution.id}-validation-failed`,
          component: contribution.id,
          message: `The ${contribution.id} lifecycle declaration could not be validated.`,
          severity: 'error',
        });
        continue;
      }
      if (!result) continue;
      const contributedDiagnostics = (result.diagnostics ?? []).map((diagnostic) => ({
        ...diagnostic,
        component: contribution.id,
      }));
      diagnostics.push(...contributedDiagnostics);
      if (!contributedDiagnostics.some(({ severity }) => severity === 'error')) {
        checks.push({
          code: result.code,
          component: contribution.id,
          message: result.summary,
          status: 'valid',
        });
      }
    }
    if (context.manifest.setup || context.manifest.setupHost)
      checks.push({
        code: 'setup-declaration-valid',
        component: 'setup',
        status: 'valid',
        message: `Setup declaration with ${(context.manifest.setupHost?.steps.length ?? 0) + (context.manifest.setup?.steps.length ?? 0)} ordered steps`,
      });
    return { checks, diagnostics };
  }

  async inspect(
    context: AgentSystemLifecycleExecutionContext,
    stopOnStorageMigration = false,
    options: InstallSetupOptions = {},
  ): Promise<AgentSystemLifecycleFinding[]> {
    if (this.mode === 'openclaw-cli') context = { ...context, gateway: { unreachable: false } };
    const findings: AgentSystemLifecycleFinding[] = [];
    const ordered = this.#ordered(context, options);
    const isStorage = ({ id }: OrderedContribution) =>
      id === 'agent-storage' || id === 'agent-system-storage';
    const inspectionOrder = stopOnStorageMigration
      ? [...ordered.filter(isStorage), ...ordered.filter((entry) => !isStorage(entry))]
      : ordered;
    for (const contribution of inspectionOrder) {
      if (
        stopOnStorageMigration &&
        !isStorage(contribution) &&
        findings.some(({ storageMigration }) => storageMigration !== undefined)
      )
        return findings.filter(({ status }) => status !== 'healthy');
      context.signal?.throwIfAborted();
      await context.assertCurrent?.();
      let result;
      try {
        result = await contribution.inspect?.(context);
      } catch {
        context.signal?.throwIfAborted();
        await context.assertCurrent?.();
        findings.push({
          code: `${contribution.id}-inspection-failed`,
          component: contribution.id,
          message: `The ${contribution.id} lifecycle state could not be inspected.`,
          status: 'blocked',
        });
        continue;
      }
      if (!result) continue;
      findings.push(...result.map((finding) => ({ ...finding, component: contribution.id })));
    }
    return findings;
  }

  async reconcile(
    context: AgentSystemLifecycleExecutionContext,
    options: InstallSetupOptions = {},
  ): Promise<AgentSystemLifecycleReconcileResult> {
    if (this.mode === 'openclaw-cli') context = { ...context, gateway: { unreachable: false } };
    const outcomes: AgentSystemLifecycleOutcome[] = [];
    const warnings: AgentSystemLifecycleWarning[] = [];
    const ordered = this.#ordered(context, options);
    for (const [index, contribution] of ordered.entries()) {
      context.signal?.throwIfAborted();
      await context.assertCurrent?.();
      let result;
      try {
        result = await contribution.reconcile?.(context);
      } catch (error) {
        const failure =
          error instanceof AgentSystemLifecycleError
            ? error
            : new AgentSystemLifecycleError(
                contribution.id,
                `${contribution.id}-reconcile-failed`,
                `The ${contribution.id} lifecycle state could not be reconciled.`,
                { cause: error },
              );
        const remaining = ordered.slice(index + 1);
        if (contribution.id === 'setup' && !failure.progress) remaining.unshift(contribution);
        throw failure.withInstallProgress({ outcomes, warnings }, pendingWork(remaining));
      }
      if (!result) continue;
      outcomes.push(
        ...result.outcomes.map((outcome) => ({ ...outcome, component: contribution.id })),
      );
      warnings.push(
        ...(result.warnings ?? []).map((warning) => ({
          ...warning,
          component: contribution.id,
        })),
      );
    }
    return { outcomes, warnings };
  }

  #ordered(
    context: AgentSystemLifecycleExecutionContext,
    options: InstallSetupOptions = {},
  ): OrderedContribution[] {
    const configured = this.#configured(context.manifest);
    const sharedPrerequisites = configured.filter(({ id }) => id === 'codex-plugin');
    const agentContributions = configured.filter(({ id }) => id !== 'codex-plugin');
    const { skipSetupHost, skipSetupAgent } = selectedSetupPhases(options);
    const hostSteps = !skipSetupHost && (context.manifest.setupHost?.steps.length ?? 0) > 0;
    const agentSteps = !skipSetupAgent && (context.manifest.setup?.steps.length ?? 0) > 0;
    if (!hostSteps && !agentSteps) return [...sharedPrerequisites, ...agentContributions];
    const setupLifecycle = this.setupLifecycle;
    if (!setupLifecycle) {
      throw new AgentSystemLifecycleError(
        'setup',
        'setup-unavailable',
        'Setup execution is unavailable.',
      );
    }
    // These owners establish the identity, launchers, and credentials needed by agent-bound setup.
    const prerequisiteIds =
      agentSteps &&
      context.manifest.setup?.steps.some((step) => setupStepApplies(step, context.runtime))
        ? ['agent', 'agent-storage', 'agent-system-storage', 'path', 'git', 'github', 'google']
        : [];
    const prerequisites = prerequisiteIds.flatMap((id) =>
      agentContributions.filter((entry) => entry.id === id),
    );
    const dependent = agentContributions.filter((entry) => !prerequisiteIds.includes(entry.id));
    return [
      ...sharedPrerequisites,
      ...(hostSteps
        ? [
            {
              id: 'setup',
              stepIds: context.manifest.setupHost?.steps.map(({ id }) => id),
              isConfigured: () => true,
              inspect: () => setupLifecycle.inspect(context, 'host'),
              reconcile: () => setupLifecycle.reconcile(context, 'host'),
            },
          ]
        : []),
      ...prerequisites,
      ...(agentSteps
        ? [
            {
              id: 'setup',
              stepIds: context.manifest.setup?.steps.map(({ id }) => id),
              isConfigured: () => true,
              inspect: () => setupLifecycle.inspect(context, 'agent'),
              reconcile: async (input: AgentSystemLifecycleExecutionContext) => {
                for (const prerequisite of prerequisites) {
                  let findings;
                  try {
                    findings = await prerequisite.inspect?.(input);
                  } catch {
                    throw new AgentSystemLifecycleError(
                      prerequisite.id,
                      'setup-prerequisite-blocked',
                      `Setup prerequisite ${prerequisite.id} could not be inspected.`,
                    );
                  }
                  if (findings?.some(({ status }) => status === 'blocked')) {
                    throw new AgentSystemLifecycleError(
                      prerequisite.id,
                      'setup-prerequisite-blocked',
                      `Setup prerequisite ${prerequisite.id} is blocked.`,
                    );
                  }
                }
                return setupLifecycle.reconcile(context, 'agent');
              },
            },
          ]
        : []),
      ...dependent,
    ];
  }

  #configured(manifest: AgentManifest): AgentSystemLifecycleContribution[] {
    return this.#contributions.filter((contribution) => contribution.isConfigured(manifest));
  }
}
