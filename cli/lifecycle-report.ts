import { wrapAnsi } from 'fast-wrap-ansi';

import automationReportName from '../agent/automations/automation-report-name.ts';
import type { AgentSystemLifecyclePresentationStatus } from '../core/lifecycle-presentation.ts';
import type {
  AgentSystemLifecycleFinding,
  AgentSystemLifecycleOutcome,
} from '../core/lifecycle-registry.ts';
import lifecycleDetails from './lifecycle-details.ts';
import {
  type CliDiagnosticOptions,
  type CliSection,
  type CliStyles,
  createCliStyles,
  renderCliTable,
  writeCliLines,
} from './output.ts';

type Item = AgentSystemLifecycleFinding | AgentSystemLifecycleOutcome;

const sections: Record<CliSection, string[]> = {
  'system & agent': [
    'agent',
    'codex-plugin',
    'collaboration',
    'instance-identity',
    'memory',
    'models',
    'security',
  ],
  environment: [
    'codex-shell-path',
    'environment-export',
    'path',
    'setup',
    'shell-launcher',
    'shell-launcher-path',
    'terminal-launcher',
  ],
  'tools & access': [
    'credentials',
    'declared-tools',
    'git',
    'github',
    'google',
    'session-dispatch-credential',
    'tool-access',
  ],
  storage: ['agent-storage', 'agent-system-storage', 'openclaw-storage'],
  notifications: [
    'github-channel',
    'github-channel-intake',
    'github-notifications',
    'issue-intake',
    'issue-pickup',
  ],
  automations: ['automation', 'automation-sidebar'],
};
const order = Object.keys(sections) as CliSection[];

const statusStyles = {
  blocked: 'error',
  drift: 'warning',
  warning: 'warning',
  manual: 'warning',
  unavailable: 'notice',
  deferred: 'notice',
  created: 'change',
  updated: 'change',
  removed: 'change',
  healthy: 'healthy',
  valid: 'healthy',
  unchanged: 'field',
  skipped: 'field',
  neutral: 'field',
} as const satisfies Record<AgentSystemLifecyclePresentationStatus, keyof CliStyles>;

export default function writeLifecycleReport(
  options: CliDiagnosticOptions,
  items: readonly Item[],
  workspace: string,
  agentId?: string,
  runtime: 'openclaw' | 'codex' = 'openclaw',
) {
  const styles = options.styles ?? createCliStyles();
  const width = options.terminalColumns ?? 80;
  const columns = Number.isFinite(width) && width >= 1 ? Math.floor(width) : 80;
  const rows = items
    .map((item) => {
      const detail = lifecycleDetails(item, agentId, runtime);
      const section =
        item.code === 'tool-executables-unavailable'
          ? 'tools & access'
          : (order.find((name) => sections[name].includes(detail.component)) ?? 'system & agent');
      const identity =
        item.component === 'automations' && item.stepId
          ? automationReportName(item.automationName, item.stepId)
          : (item.stepId ?? '');
      return { ...detail, section, identity };
    })
    .sort(
      (a, b) =>
        order.indexOf(a.section) - order.indexOf(b.section) ||
        a.component.localeCompare(b.component, 'en') ||
        a.identity.localeCompare(b.identity, 'en'),
    );

  const counts = new Map<AgentSystemLifecyclePresentationStatus, number>();
  const table = renderCliTable(
    rows.map(({ section, component, status, message }, index) => {
      counts.set(status, (counts.get(status) ?? 0) + 1);
      const style = statusStyles[status];
      return {
        section: rows[index - 1]?.section === section ? undefined : section,
        cells: [
          {
            value: component,
            style: style === 'error' || style === 'warning' ? ('bold' as const) : undefined,
          },
          { value: status, style },
        ],
        quiet: style === 'field' || style === 'healthy',
        value: message,
      };
    }),
    styles,
    { terminalColumns: columns },
  );

  const partial = counts.has('unavailable') || counts.has('deferred');
  const summary: string[] = partial
    ? [wrapAnsi(styles.notice('partial'), columns, { hard: true })]
    : [];
  let used = partial ? 'partial'.length : 0;
  for (const status of Object.keys(statusStyles) as AgentSystemLifecyclePresentationStatus[]) {
    const count = counts.get(status);
    if (!count) continue;
    const label = `${count} ${status}`;
    const styled = styles[statusStyles[status]](label);
    const separator = '  ·  ';
    if (used && used + separator.length + label.length <= columns) {
      summary[summary.length - 1] += styles.field(separator) + styled;
      used += separator.length + label.length;
    } else {
      summary.push(wrapAnsi(styled, columns, { hard: true }));
      used = label.length;
    }
  }
  writeCliLines(options.output, [
    '',
    ...(summary.length ? [...summary, '', ...table, ''] : []),
    wrapAnsi(`workspace  ${styles.bold(workspace)}`, columns, { hard: true }),
    '',
  ]);
}
