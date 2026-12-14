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
import writeLifecycleReport from './lifecycle-report.ts';
import {
  type CliDiagnosticOptions,
  type CliNotice,
  writeCliDiagnosticNotices,
  writeCliJson,
  writeCliLines,
  renderCliSummary,
} from './output.ts';

function gatewayNotice(command: 'install' | 'doctor'): CliNotice {
  return {
    severity: 'notice',
    message: `gateway unreachable; rerun openclaw agent-system ${command} with the same options when the gateway is available.`,
  };
}

export function presentDoctor<T extends { workspaceDir: string }>(
  options: CliDiagnosticOptions,
  result: T,
  findings: AgentSystemLifecycleFinding[],
  agentId: string,
  runtime: 'openclaw' | 'codex' = 'openclaw',
) {
  if (options.json) {
    writeCliJson(options.output, result);
    return;
  }
  if (findings.some(({ status }) => status === 'unavailable'))
    writeCliDiagnosticNotices(options, [gatewayNotice('doctor')]);
  const migrations = findings.flatMap(({ storageMigration }) =>
    storageMigration ? [storageMigration] : [],
  );
  if (
    runtime === 'openclaw' &&
    migrations.length &&
    !findings.some(({ status }) => status === 'blocked')
  ) {
    const lines = renderCliSummary(
      [
        { label: 'storage', style: 'field', value: 'update required', valueStyle: 'warning' },
        ...migrations.flatMap(({ database, pending }) => [
          {
            label: 'database',
            style: 'field' as const,
            value: database,
            valueStyle: 'target' as const,
          },
          { label: 'pending', style: 'field' as const, value: pending.join(', ') },
        ]),
        { label: 'doctor', style: 'field', value: 'remaining checks not run' },
        {
          label: 'next',
          style: 'field',
          value: 'openclaw agent-system install',
          valueStyle: 'action',
        },
        { label: 'then', style: 'field', value: 'openclaw agent-system doctor' },
        { label: 'workspace', style: 'field', value: result.workspaceDir, valueStyle: 'bold' },
      ],
      options.styles,
      { terminalColumns: options.terminalColumns },
    );
    writeCliLines(options.output, ['', ...lines, '']);
  } else writeLifecycleReport(options, findings, result.workspaceDir, agentId, runtime);
}

export function presentInstall<
  T extends AgentSystemLifecycleReconcileResult & { workspaceDir: string },
>(options: CliDiagnosticOptions & InstallSetupOptions, result: T, agentId: string) {
  if (options.json) writeCliJson(options.output, result);
  else {
    writeLifecycleReport(options, result.outcomes, result.workspaceDir, agentId);
    if (result.outcomes.some(({ status }) => status === 'deferred'))
      writeCliDiagnosticNotices(options, [gatewayNotice('install')]);
  }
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
  const earlierChangesRemainApplied = outcomes.some(
    ({ status }) => status === 'created' || status === 'updated' || status === 'removed',
  );
  const recovery = earlierChangesRemainApplied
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
      earlierChangesRemainApplied,
      recovery,
      ...(hint ? { hint } : {}),
    });
  } else if (outcomes.length > 0) {
    writeLifecycleReport(options, outcomes, workspaceDir ?? '', agentId);
  }
  const humanRecovery = earlierChangesRemainApplied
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
    ...(!options.json && outcomes.some(({ status }) => status === 'deferred')
      ? [gatewayNotice('install')]
      : []),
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
