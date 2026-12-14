import automationReportName from '../agent/automations/automation-report-name.ts';
import { automationSettingsMessage } from '../agent/automations/automation-threads.ts';
import type { AgentSystemLifecyclePresentationItem } from '../core/lifecycle-presentation.ts';
import type { AgentSystemLifecycleAutomationFacts } from '../core/lifecycle-registry.ts';

type LifecycleItem = AgentSystemLifecyclePresentationItem &
  AgentSystemLifecycleAutomationFacts & {
    stepId?: string;
    remediation?: string;
    storageMigration?: { database: string; pending: string[] };
    code?: string;
  };

const labels = new Map([
  ['add-agent', 'registration'],
  ['set-identity', 'identity'],
  ['agent-memory-index-ready', 'memory index'],
  ['agent-memory-keyword-ready', 'keyword search'],
  ['set-agent-memory', 'memory search'],
  ['set-agent-models', 'model defaults'],
  ['agent-ready', 'registration and identity'],
  ['agent-unchanged', 'registration and identity'],
  ['agent-models-ready', 'model defaults'],
  ['agent-models-unchanged', 'model defaults'],
  ['agent-memory-unchanged', 'memory search'],
  ['agent-tool-access-ready', 'tool grants'],
  ['agent-tool-access-unchanged', 'tool grants'],
  ['set-agent-tool-access', 'tool grants'],
  ['github-config-ready', 'private CLI configuration'],
  ['create-github-config', 'private CLI configuration'],
  ['update-github-config', 'private CLI configuration'],
  ['github-config-unchanged', 'private CLI configuration'],
  ['git-signing-allowed-signers-ready', 'SSH allowed signers'],
  ['git-worktrees-unchanged', 'managed worktree roots'],
  ['openclaw-exec-path-ready', 'OpenClaw exec path'],
  ['issue-pickup-ready', 'enrollment and schedule'],
]);

const pathCodes = new Set([
  'launcher-ready',
  'terminal-launcher-ready',
  'declared-shims-ready',
  'declared-shims-drift',
  'environment-export-ready',
  'environment-export-unchanged',
  'environment-export-created',
  'environment-export-updated',
  'environment-export-drift',
  'environment-export-missing',
]);

function displayMessage(item: LifecycleItem) {
  const { component, message, code, stepId, storageMigration } = item;
  if (component === 'agent-storage' || component === 'agent-system-storage') {
    if (storageMigration)
      return `database: ${storageMigration.database}; pending: ${storageMigration.pending.join(', ')}`;
    const database = /^\x60(.+)\x60 (is ready|updated|is missing)$/u.exec(message);
    if (database)
      return `database: ${database[1]}${database[2] === 'is missing' ? '; missing' : ''}`;
    return message.replace(
      /^cannot inspect \x60([^\x60]+)\x60: /u,
      'database: $1; cannot inspect: ',
    );
  }
  if (component === 'setup' && stepId) {
    const prefix = `Setup step ${stepId}`;
    if (message === prefix || message === `${prefix} is ${item.status}.`) return '';
    if (message.startsWith(prefix + ' does not apply')) return message.slice(prefix.length + 1);
  }
  if (code && pathCodes.has(code)) return `path: ${message}`;
  return labels.get(code ?? '') ?? message;
}

function maskedId(value: string): string {
  return `***${value.slice(-4)}`;
}

/** human-only projection; retain raw lifecycle results and exact literal values in json. */
export default function lifecycleDetails(
  item: LifecycleItem,
  agentId?: string,
  runtime: 'openclaw' | 'codex' = 'openclaw',
): AgentSystemLifecyclePresentationItem {
  const component =
    item.component === 'automations'
      ? 'automation'
      : item.component === 'session-dispatch'
        ? 'session-dispatch-credential'
        : item.component === 'github-intake'
          ? 'github-channel-intake'
          : item.component;
  let message = displayMessage(item);
  let status = item.status;
  if (item.stepId && item.component !== 'automations')
    message = `id: ${item.stepId}${message ? '; ' + message : ''}`;
  else if (
    agentId &&
    (['agent', 'tool-access'].includes(item.component) ||
      (['models', 'memory'].includes(item.component) && labels.has(item.code ?? '')))
  )
    message = `id: ${agentId}; ${message}`;
  else if (item.code === 'tool-executables-unavailable')
    message = `tool: ${item.component}; ${message}`;
  if (item.component === 'instance-identity')
    message = message.replace(
      /\bid: ([a-f0-9-]{36})/gu,
      (_match, id: string) => `id: ${maskedId(id)}`,
    );
  if (item.component === 'automations' && item.stepId) {
    const name = automationReportName(item.automationName, item.stepId);
    if (
      item.code === 'automation-retired' &&
      ['healthy', 'updated', 'unchanged'].includes(item.status)
    ) {
      status = 'neutral';
      message = `name: ${name}; condition: retired; confirmation disappears from routine output 24 hours after retirement; ownership history is retained.`;
    }
    const routing = item.automationRouting;
    if (routing?.mode === 'persistent') {
      // remove only the known legacy fragments; routing facts come from fields, not prose.
      message = message
        .replace(` (persistent, ${routing.outcome}: ${routing.threadId})`, '')
        .replace(` (${routing.outcome}: ${routing.threadId})`, '');
    } else if (routing?.mode === 'independent') message = message.replace(' (independent)', '');
    if (item.settings) {
      const comparison = automationSettingsMessage(item.settings);
      message = message.replace(`${comparison}; `, '').replace(`; ${comparison}`, '');
    }
    message = message
      .replace('removal-pending', 'pause pending; native job retained')
      .replace(`Automation ${item.stepId}: healthy`, () => `name: ${name}`)
      .replace(`Automation ${item.stepId}:`, () => `name: ${name}; condition:`)
      .replace(`Automation ${item.stepId} is synchronized`, () => `name: ${name}; synchronized`)
      .replace(`Automation ${item.stepId} is disabled`, () => `name: ${name}; disabled`);
    if (!message.startsWith(`name: ${name}`)) message = `name: ${name}; condition: ${message}`;
    if (routing) {
      message = `${message.replace(/\.$/u, '')}; mode: ${routing.mode}`;
      if (routing.mode === 'persistent')
        message += `; thread: ${maskedId(routing.threadId)}; outcome: ${routing.outcome}`;
    }
    if (
      item.settings &&
      item.status !== 'healthy' &&
      item.code &&
      /(?:model|effort|settings)/u.test(item.code)
    ) {
      const settings = item.settings;
      const unsupported =
        item.code === 'automation-model-unsupported'
          ? 'model'
          : item.code === 'automation-effort-unsupported'
            ? 'effort'
            : undefined;
      const details = (['model', 'effort'] as const).flatMap((key) => {
        const requested = settings.requested[key];
        if (
          requested === undefined ||
          (unsupported !== undefined && key !== unsupported) ||
          (item.code === 'automation-thread-model-drift' && requested === settings.observed[key])
        )
          return [];
        return [
          `${key}: requested: ${requested}; observed: ${settings.observed[key] ?? 'native/unknown'}`,
        ];
      });
      if (details.length) message += `; ${details.join('; ')}`;
    }
  }
  if (item.component === 'session-dispatch') {
    message = message
      .replace(
        'Session dispatch credential verified using device-only authentication.',
        'name: Agent System; authentication: device-only; verified.',
      )
      .replace(/^Session dispatch/u, 'session dispatch');
    if (!message.startsWith('name: Agent System')) message = `name: Agent System; ${message}`;
  }
  if (item.component === 'github-intake') {
    message = message
      .replace(/^Intake baseline/u, 'intake baseline')
      .replace(/^V2 intake/u, 'intake')
      .replace(/^Intake /u, 'intake ');
  }
  const remediation =
    item.remediation === 'run Agent System install'
      ? runtime === 'codex'
        ? 'run agent-system install'
        : 'run openclaw agent-system install'
      : item.component === 'setup'
        ? item.remediation
            ?.replace(/^Run install/u, 'run install')
            .replace(/^Check setup/u, 'check setup')
        : item.remediation;
  const text = remediation
    ? `${message}${message.endsWith('.') ? ' ' : '; '}${remediation}`
    : message;
  const identifiers = [...text.matchAll(/\b(?:Device|request) ([A-Za-z0-9_-]{8,})/giu)].map(
    (match) => match[1]!,
  );
  if (item.automationRouting?.mode === 'persistent')
    identifiers.push(item.automationRouting.threadId);
  const masked = identifiers.reduce((value, id) => value.replaceAll(id, maskedId(id)), text);
  return {
    component,
    status,
    message: masked.replace(/\bDevice (\*{3}[A-Za-z0-9_-]{4})/gu, 'device: $1'),
  };
}
