import { previousCardPrompt } from './intake-card-copy.ts';
import scheduleCondition from './automation-schedule-condition.ts';
import { automationReportTimeoutMs } from './automation-report-timeout.ts';
import { commandTerminationGraceMs } from '../../api/cli-budget.ts';
import type { AutomationThreadModelObservation } from './automation-threads.ts';
import { type NativeAutomation } from './automation-gateway.ts';
import { AutomationError } from './automation-errors.ts';
import { automationHash, type AutomationRecord } from './automation-store.ts';
import automationContent from '../../manifest/automation-content.ts';
import { explicitModelEfforts } from '../../manifest/models-schema.ts';
import type { ResolvedAutomation } from '../../manifest/automation-schema.ts';

export interface AutomationProjectionContext {
  agentId: string;
  workspaceDir: string;
  command: string[];
  environment: Record<string, string>;
  timezone: string;
  threads?: Map<
    string,
    {
      id: string;
      outcome: string;
      name?: string;
      settings?: AutomationThreadModelObservation;
      settingsCode?: string;
      settingsChanged?: boolean;
    }
  >;
}
export type NativeAutomationSpec = Record<string, unknown> & {
  enabled: boolean;
  schedule: Record<string, unknown>;
  payload: Record<string, unknown>;
};

export function effectiveAutomation(job: ResolvedAutomation, context: AutomationProjectionContext) {
  if (job.schedule.count !== undefined || job.schedule.until !== undefined)
    throw new AutomationError('automation-schedule-bounds-unsupported');
  const override = job.overrides.openclaw;
  if (override?.effort && !(explicitModelEfforts as readonly string[]).includes(override.effort)) {
    throw new AutomationError('automation-effort-unsupported');
  }
  const normalized = automationContent(job, 'openclaw');
  const stableContext = {
    agentId: context.agentId,
    workspaceDir: context.workspaceDir,
    timezone: context.timezone,
    ...(job.payload.kind === 'command'
      ? { command: context.command, environment: context.environment }
      : {}),
  };
  return {
    ...normalized,
    hash: automationHash({
      content: normalized.content,
      context: stableContext,
      ...(job.internalOpenClaw ? { internal: job.internalOpenClaw } : {}),
    }),
  };
}

/** Rebuild the entire prior declaration rather than trusting stored prompt text. */
export function automationHashMatches(
  job: ResolvedAutomation,
  context: AutomationProjectionContext,
  hash: string,
  current = effectiveAutomation(job, context).hash,
) {
  if (hash === current) return true;
  const prompt = previousCardPrompt(job, 'openclaw');
  return (
    prompt !== undefined &&
    effectiveAutomation({ ...job, payload: { kind: 'prompt', prompt } }, context).hash === hash
  );
}

/** keep the quote on its own line even after the host trims and prefixes the request. */
export function automationPromptRequest(
  job: Pick<ResolvedAutomation, 'id' | 'displayName'>,
): string {
  const name = (job.displayName ?? job.id)
    .replace(/\s+/gu, ' ')
    .trim()
    .replace(/[\\`*_{}[\]<>|]/gu, '\\$&');
  return `Scheduled request\n\n> Run scheduled automation: ${name}.`;
}

export function projectAutomation(
  job: ResolvedAutomation,
  record: AutomationRecord,
  context: AutomationProjectionContext,
  current?: Pick<NativeAutomation, 'payload'>,
): NativeAutomationSpec {
  const effective = effectiveAutomation(job, context);
  const schedule = job.schedule;
  const nativeSchedule =
    schedule.kind === 'every'
      ? { kind: 'every', everyMs: schedule.seconds * 1000, anchorMs: record.anchorMs }
      : schedule.kind === 'in' || schedule.kind === 'at'
        ? {
            kind: 'at',
            at:
              schedule.kind === 'at'
                ? schedule.at
                : new Date(record.anchorMs + schedule.seconds * 1000).toISOString(),
          }
        : schedule.kind === 'cron'
          ? {
              kind: 'cron',
              expr: [
                schedule.fields.minutes.join(','),
                schedule.fields.hours.join(','),
                schedule.fields.dayWildcardExpression ??
                  (schedule.fields.dayWildcard ? '*' : schedule.fields.days.join(',')),
                schedule.fields.months.join(','),
                schedule.fields.weekdayWildcardExpression ??
                  (schedule.fields.weekdayWildcard ? '*' : schedule.fields.weekdays.join(',')),
              ].join(' '),
              tz: schedule.timezone ?? context.timezone,
              staggerMs: 0,
            }
          : (() => {
              throw new AutomationError('automation-schedule-unsupported');
            })();
  const triggerScript = scheduleCondition(
    schedule,
    context.timezone,
    job.internalOpenClaw?.trigger.script,
  );
  const timeoutSeconds = Number(effective.content.timeoutSeconds);
  const override = job.overrides.openclaw;
  return {
    name: `${job.origin === 'builtin' ? 'AGENT SYSTEM' : context.agentId.toUpperCase()}: ${job.id}`,
    ...(job.displayName === undefined ? {} : { displayName: job.displayName }),
    declarationKey: record.marker,
    agentId: context.agentId,
    enabled: job.enabled,
    deleteAfterRun: false,
    schedule: nativeSchedule,
    sessionTarget: context.threads?.has(job.id)
      ? `session:${context.threads.get(job.id)!.id}`
      : 'isolated',
    wakeMode: 'now',
    delivery: { mode: 'none', bestEffort: false },
    failureAlert: false,
    ...(triggerScript ? { trigger: { script: triggerScript } } : {}),
    payload:
      job.payload.kind === 'command'
        ? {
            kind: 'command',
            argv: [
              ...context.command,
              'agent-system',
              'automation-execute',
              '--id',
              job.id,
              '--hash',
              effective.hash,
            ],
            cwd: context.workspaceDir,
            env: context.environment,
            input: '',
            timeoutSeconds:
              timeoutSeconds +
              (context.threads?.has(job.id)
                ? (automationReportTimeoutMs + commandTerminationGraceMs) / 1000
                : 0),
            noOutputTimeoutSeconds: 3600,
            // native updates cannot clear an existing command cap. migrate it once to
            // OpenClaw 2026.10.6's 16 MiB per-stream budget; new jobs inherit defaults.
            ...(current?.payload.kind === 'command' && current.payload.outputMaxBytes !== undefined
              ? { outputMaxBytes: 16 * 1024 * 1024 }
              : {}),
          }
        : {
            kind: 'agentTurn',
            message: automationPromptRequest(job),
            timeoutSeconds,
            lightContext: false,
            allowUnsafeExternalContent: false,
            toolsAllow: job.internalOpenClaw?.toolsAllow ?? ['*'],
            // a declared model must fail explicitly rather than executing a fallback model.
            ...(override?.model ? { model: override.model.trim(), fallbacks: [] } : {}),
            ...(override?.effort ? { thinking: override.effort.trim() } : {}),
          },
  };
}

/** compare owned executable settings, excluding native clocks, history and creator provenance. */
export function nativeAutomationHash(job: Record<string, unknown>): string {
  return automationHash(
    Object.fromEntries(
      [
        'name',
        'displayName',
        'declarationKey',
        'agentId',
        'enabled',
        'deleteAfterRun',
        'schedule',
        'sessionTarget',
        'sessionKey',
        'wakeMode',
        'payload',
        'delivery',
        'failureAlert',
        'trigger',
        'pacing',
      ]
        .filter((key) => job[key] !== undefined && job[key] !== null)
        .map((key) => [key, job[key]]),
    ),
  );
}

export function retainedOneShot(job: Pick<NativeAutomation, 'schedule' | 'state'>): boolean {
  return (
    job.schedule.kind === 'at' &&
    typeof job.state.lastRunAtMs === 'number' &&
    ['ok', 'skipped'].includes(String(job.state.lastRunStatus ?? job.state.lastStatus)) &&
    job.state.nextRunAtMs === undefined
  );
}

/** omit unchanged scheduling fields; native update treats their presence as a scheduling edit. */
export function automationPatch(
  current: NativeAutomation,
  desired: NativeAutomationSpec,
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(desired)) {
    if (automationHash(current[key] ?? null) !== automationHash(value)) patch[key] = value;
  }
  // native schedule-kind transitions reset retention unless the patch explicitly pins it.
  if (patch.schedule && current.schedule.kind !== desired.schedule.kind)
    patch.deleteAfterRun = desired.deleteAfterRun;
  if (patch.payload && desired.payload.kind === 'agentTurn') {
    patch.payload = {
      ...desired.payload,
      model: desired.payload.model ?? null,
      thinking: desired.payload.thinking ?? null,
      fallbacks: desired.payload.fallbacks ?? null,
      toolsAllow: desired.payload.toolsAllow,
    };
  } else if (patch.payload) patch.payload = { ...desired.payload, toolsAllow: null };
  if (patch.delivery) {
    patch.delivery = {
      ...(desired.delivery as object),
      channel: null,
      to: null,
      threadId: null,
      accountId: null,
      completionDestination: null,
      failureDestination: null,
    };
  }
  if (current.displayName != null && desired.displayName === undefined) patch.displayName = null;
  for (const key of ['sessionKey', 'trigger', 'pacing'])
    if (current[key] !== undefined && desired[key] === undefined) patch[key] = null;
  return patch;
}
