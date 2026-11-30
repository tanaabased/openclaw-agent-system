import { getCliDiagnosticContext } from '../core/cli-diagnostic-context.ts';
import type {
  AgentSystemLifecycleWarning,
  AgentSystemLifecycleFinding,
  AgentSystemLifecycleReconcileResult,
  AgentSystemLifecycleProgress,
} from '../core/lifecycle-registry.ts';
import {
  selectedSetupPhases,
  type InstallSetupOptions,
} from '../agent/lifecycle/install-options.ts';
import { lifecycleTableLines, orderDoctorFindings } from '../core/lifecycle-presentation.ts';
import lifecycleDetails from './lifecycle-details.ts';
import {
  type CliDiagnosticOptions,
  type CliNotice,
  writeCliDiagnosticNotices,
  writeCliJson,
  writeCliLifecycleTable,
  writeCliLines,
  renderCliSummary,
} from './output.ts';

export function presentDoctor<T extends { workspaceDir: string }>(
  options: CliDiagnosticOptions,
  result: T,
  findings: AgentSystemLifecycleFinding[],
  agentId: string,
) {
  if (options.json) {
    writeCliJson(options.output, result);
    return;
  }
  const migrations = findings.flatMap(({ storageMigration }) =>
    storageMigration ? [storageMigration] : [],
  );
  if (migrations.length) {
    const lines = renderCliSummary(
      [
        { label: 'storage', style: 'field', value: 'update required', valueStyle: 'warning' },
        ...migrations.flatMap(({ database, pending, recoveryTag }) => [
          {
            label: 'database',
            style: 'field' as const,
            value: database,
            valueStyle: 'target' as const,
          },
          { label: 'pending', style: 'field' as const, value: pending.join(', ') },
          ...(recoveryTag
            ? [{ label: 'recovery build', style: 'field' as const, value: recoveryTag }]
            : []),
        ]),
        { label: 'doctor', style: 'field', value: 'remaining checks not run' },
        {
          label: 'next',
          style: 'field',
          value: migrations.some(({ recoveryTag }) => recoveryTag)
            ? 'run openclaw agent-system install from the recovery build first'
            : 'openclaw agent-system install',
          valueStyle: 'action',
        },
        { label: 'then', style: 'field', value: 'openclaw agent-system doctor' },
        { label: 'workspace', style: 'field', value: result.workspaceDir, valueStyle: 'bold' },
      ],
      options.styles,
      { terminalColumns: options.terminalColumns },
    );
    writeCliLines(options.output, ['', ...lines, '']);
  } else
    writeCliLifecycleTable(
      options.output,
      lifecycleTableLines(
        orderDoctorFindings(findings).map((item) => lifecycleDetails(item, agentId)),
      ),
      result.workspaceDir,
      options.styles,
      options.terminalColumns,
    );
}

export function presentInstall<
  T extends AgentSystemLifecycleReconcileResult & { workspaceDir: string },
>(options: CliDiagnosticOptions & InstallSetupOptions, result: T, agentId: string) {
  if (options.json) writeCliJson(options.output, result);
  else
    writeCliLifecycleTable(
      options.output,
      lifecycleTableLines(result.outcomes.map((item) => lifecycleDetails(item, agentId))),
      result.workspaceDir,
      options.styles,
      options.terminalColumns,
    );
  writeCliDiagnosticNotices(
    options,
    installNotices(
      result.warnings.filter((w) => !isSelectedSetupSkip(w, options)),
      options.json === true,
    ),
  );
}

export function lifecycleWarningNotice(warning: AgentSystemLifecycleWarning): CliNotice {
  const context = getCliDiagnosticContext(warning);
  return {
    ...context,
    code: warning.code,
    component: warning.component,
    stepId: warning.stepId,
    fieldPath: context?.condition.fieldPath,
    message: warning.message,
    severity: 'warning',
  };
}
function installNotices(
  warnings: readonly AgentSystemLifecycleWarning[],
  json: boolean,
): CliNotice[] {
  return warnings.flatMap((warning) => {
    const { code } = warning;
    const notice = lifecycleWarningNotice(warning);
    if (json) return [notice];
    if (code === 'collaboration-session-access') return [{ ...notice, severity: 'notice' }];
    if (code === 'github-operator-loaded-access-unverified') {
      return [
        {
          severity: 'notice',
          message:
            'operator recognition is channel-wide openclaw access, not repository-scoped access; independent tool policy still applies.',
        },
        notice,
      ];
    }
    return [notice];
  });
}

// selected setup skips remain in results and tables, not stderr.
function isSelectedSetupSkip(
  warning: AgentSystemLifecycleWarning,
  options: InstallSetupOptions,
): boolean {
  if (warning.component !== 'setup' || warning.stepId) return false;
  const selection = selectedSetupPhases(options);
  return (
    (warning.code === 'setup-skipped' && selection.skipSetupHost && selection.skipSetupAgent) ||
    (warning.code === 'setup-host-skipped' &&
      selection.skipSetupHost &&
      !selection.skipSetupAgent) ||
    (warning.code === 'setup-agent-skipped' && selection.skipSetupAgent && !selection.skipSetupHost)
  );
}

export function presentInstallFailure(
  options: CliDiagnosticOptions & InstallSetupOptions,
  failure: {
    agentId?: string;
    workspaceDir?: string;
    blocked: {
      code?: string;
      component: string;
      message: string;
      stepId?: string;
      automationGatewayDiagnostic?: unknown;
    };
    diagnosticMessage: string;
    progress?: AgentSystemLifecycleReconcileResult &
      Partial<Pick<AgentSystemLifecycleProgress, 'unattempted'>>;
    extra?: Record<string, unknown>;
  },
) {
  const { agentId, workspaceDir, blocked, diagnosticMessage, extra } = failure;
  const outcomes = failure.progress?.outcomes ?? [];
  const warnings = failure.progress?.warnings ?? [];
  const unattempted = failure.progress?.unattempted ?? [{ component: 'lifecycle' }];
  const hint =
    selectedSetupPhases(options).skipSetupHost && blocked.code?.endsWith('tool_unavailable')
      ? 'Host setup was skipped. If it installs the missing executable, rerun without --skip-setup-host or --skip-setup.'
      : undefined;
  const recovery =
    outcomes.length > 0
      ? 'Earlier completed changes remain applied. The blocking component may also have partial effects; rerun install after fixing it.'
      : 'The blocking component may have partial effects; rerun install after fixing it.';
  if (options.json === true) {
    writeCliJson(options.output, {
      ...extra,
      status: 'failed',
      agentId,
      workspaceDir,
      outcomes,
      warnings,
      blocked,
      unattempted,
      earlierChangesRemainApplied: outcomes.length > 0,
      recovery,
      ...(hint ? { hint } : {}),
    });
  } else if (outcomes.length > 0) {
    writeCliLifecycleTable(
      options.output,
      lifecycleTableLines(outcomes.map((outcome) => lifecycleDetails(outcome, agentId))),
      workspaceDir ?? '',
      options.styles,
      options.terminalColumns,
    );
  }
  const humanRecovery =
    outcomes.length > 0
      ? 'earlier completed changes remain applied. the blocking component may also have partial effects; rerun install after fixing it.'
      : 'the blocking component may have partial effects; rerun install after fixing it.';
  const guidance = [
    `${options.json ? 'Unattempted' : 'unattempted'} work: ${unattempted.map(({ component, stepId }) => (stepId ? `${component}/${stepId}` : component)).join(', ') || 'none'}.`,
    ...(outcomes.length > 0
      ? []
      : [
          options.json
            ? 'No completed component outcomes were reported.'
            : 'no completed component outcomes were reported.',
        ]),
    options.json ? recovery : humanRecovery,
    ...(hint
      ? [
          options.json
            ? hint
            : 'host setup was skipped. if it installs the missing executable, rerun without --skip-setup-host or --skip-setup.',
        ]
      : []),
  ];
  writeCliDiagnosticNotices(options, [
    ...installNotices(warnings, options.json === true),
    {
      severity: 'error',
      code: blocked.code,
      component: blocked.component,
      stepId: blocked.stepId,
      message: diagnosticMessage,
      details: [
        ...guidance.slice(0, outcomes.length > 0 ? 1 : 2),
        ...(blocked.automationGatewayDiagnostic
          ? [`gateway diagnostic: ${JSON.stringify(blocked.automationGatewayDiagnostic)}`]
          : []),
      ],
      remediation: guidance.slice(outcomes.length > 0 ? 1 : 2),
    },
  ]);
}
