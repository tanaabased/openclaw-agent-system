import { reviewBaselineSchema } from './review-baseline.ts';
import { realpath } from 'node:fs/promises';

import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';

import { type AutomationThreadModelObservation } from './automation-threads.ts';
import { retirementConfirmationWindowMs } from './automation-retirement-confirmation.ts';
import { automationThreadSelection } from './automation-thread-selection.ts';
import { automationHash } from '../automation-hash.ts';
import codexAutomationSchedule from './codex-automation-schedule.ts';
import {
  effortSchema,
  nativeAutomationSchema,
  type NativeAutomation,
  type SavedAutomation,
} from './codex-automation-state.ts';
import { CodexAutomationError } from './automation-errors.ts';
import automationContent from '../../manifest/automation-content.ts';
import type { ResolvedAutomation } from '../../manifest/automation-schema.ts';

import { previousCardPrompt } from './intake-card-copy.ts';

const text = Type.String({ minLength: 1 });
export const automationRecordSchema = Type.Object(
  {
    id: text,
    nativeId: text,
    removed: Type.Boolean(),
    reviewBaseline: Type.Optional(reviewBaselineSchema),
    definition: nativeAutomationSchema,
    retired: Type.Optional(
      Type.Object(
        {
          atMs: Type.Integer({ minimum: 0, maximum: 8.64e15 }),
          reason: Type.Literal('native-job-absent'),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
export type CodexAutomationRecord = Static<typeof automationRecordSchema>;
export interface CodexAutomationAction {
  manifestId: string;
  mode: 'create' | 'update' | 'delete';
  review?: boolean;
  id?: string;
  expected: NativeAutomation;
  removed: boolean;
  retire?: boolean;
}
export interface CodexAutomationInputs {
  projects?: unknown;
  threads?: unknown[];
  nativeInventory?: unknown;
  placementReceipt?: { digest: string; sectionId: string };
}
export interface CodexAutomationPlan {
  status: 'aligned' | 'requires-native-app-sync' | 'blocked';
  digest: string;
  actions: CodexAutomationAction[];
  findings: {
    id: string;
    code: string;
    nativeId?: string;
    settings?: AutomationThreadModelObservation;
  }[];
  unmanagedCount: number;
  sidebarPlacement?: { status: 'unavailable'; code: 'automation-sidebar-inventory-required' };
  conversations?: {
    id: string;
    settings?: AutomationThreadModelObservation;
    routing: 'per-automation' | 'exact-native';
    nativeId: string | null;
    name?: string;
  }[];
  telemetry: { execution: 'unavailable'; delivery: 'unavailable' };
}

export function codexAutomationMarker(scope: string, id: string): string {
  return `Managed by Agent System (codex:${scope}:${id}).`;
}

export function codexAutomationDefinition(
  job: ResolvedAutomation & { payload: { kind: 'prompt'; prompt: string } },
  scope: string,
  agentId: string,
  previousRrule?: string,
  now?: Date,
) {
  return {
    name: job.displayName ?? `${agentId}: ${job.id}`,
    prompt: `${job.payload.prompt}\n\n${codexAutomationMarker(scope, job.id)}`,
    rrule: codexAutomationSchedule(job.schedule, previousRrule, now),
    status: job.enabled ? ('ACTIVE' as const) : ('PAUSED' as const),
  };
}

export function codexPromptMatches(job: ResolvedAutomation, scope: string, prompt: string) {
  if (job.payload.kind !== 'prompt') return false;
  const suffix = '\n\n' + codexAutomationMarker(scope, job.id);
  if (prompt === job.payload.prompt + suffix) return true;
  const previous = previousCardPrompt(job, 'codex');
  return previous !== undefined && prompt === previous + suffix;
}

export function savedMatches(
  actual: SavedAutomation,
  expected: NativeAutomation,
  workspace: string,
) {
  return (
    automationHash(actual.definition) === automationHash(expected) &&
    (expected.kind !== 'cron' || automationHash(actual.cwds) === automationHash([workspace]))
  );
}

/** verify exact native ownership before planning or retiring saved records. */
export function ownedCodexAutomations(
  scope: string,
  saved: SavedAutomation[],
  records: CodexAutomationRecord[],
) {
  const ids = new Set<string>();
  const owned = new Map<string, SavedAutomation>();
  const prefix = `Managed by Agent System (codex:${scope}:`;
  for (const item of saved) {
    if (ids.has(item.id)) throw new CodexAutomationError('automation-native-id-duplicate');
    ids.add(item.id);
    if (!item.definition.prompt.includes(prefix)) continue;
    const markers = item.definition.prompt.split('\n').filter((line) => line.startsWith(prefix));
    const match =
      markers.length === 1
        ? /^Managed by Agent System \(codex:[a-f0-9]{64}:([a-z0-9]+(?:-[a-z0-9]+)*)\)\.$/u.exec(
            markers[0]!,
          )
        : null;
    if (!match || owned.has(match[1]!))
      throw new CodexAutomationError('automation-ownership-conflict');
    owned.set(match[1]!, item);
  }
  if (
    new Set(records.map((record) => record.id)).size !== records.length ||
    new Set(records.map((record) => record.nativeId)).size !== records.length ||
    records.some((record) => record.retired && (owned.has(record.id) || ids.has(record.nativeId)))
  )
    throw new CodexAutomationError('automation-ownership-conflict');
  return owned;
}

async function projectId(input: unknown, workspace: string): Promise<string> {
  const schema = Type.Object({
    schemaVersion: Type.Literal(2),
    projects: Type.Array(
      Type.Object({
        projectId: text,
        projectKind: Type.String(),
        path: Type.Optional(Type.String()),
        hostId: Type.Union([Type.String(), Type.Null()]),
      }),
    ),
  });
  if (!Value.Check(schema, input)) throw new CodexAutomationError('automation-projects-required');
  const matches = [];
  for (const project of input.projects) {
    if (project.projectKind !== 'local' || project.hostId !== 'local' || !project.path) continue;
    try {
      if ((await realpath(project.path)) === workspace) matches.push(project.projectId);
    } catch {
      /* unrelated unavailable projects do not establish a binding. */
    }
  }
  if (matches.length !== 1) throw new CodexAutomationError('automation-project-binding-ambiguous');
  return matches[0]!;
}

export async function verifyThread(inputs: unknown[], id: string, workspace: string) {
  const schema = Type.Object({
    schemaVersion: Type.Literal(1),
    thread: Type.Object({
      id: text,
      kind: Type.Literal('codex'),
      hostId: Type.Literal('local'),
      cwd: text,
      status: Type.Object({ type: Type.String() }),
    }),
  });
  const matches = inputs.filter((input) => Value.Check(schema, input) && input.thread.id === id);
  if (matches.length !== 1 || !Value.Check(schema, matches[0])) {
    throw new CodexAutomationError('automation-thread-verification-required');
  }
  const thread = matches[0].thread;
  if (
    !['idle', 'active', 'running', 'completed'].includes(thread.status.type) ||
    (await realpath(thread.cwd).catch(() => '')) !== workspace
  ) {
    throw new CodexAutomationError('automation-thread-workspace-mismatch');
  }
  return thread;
}

/** the model supplies native lookup results, never desired jobs, ownership, or the diff. */
export default async function planCodexAutomations(options: {
  scope: string;
  workspace: string;
  agentId: string;
  manifestDigest: string;
  jobs: ResolvedAutomation[];
  saved: SavedAutomation[];
  records: CodexAutomationRecord[];
  inputs: CodexAutomationInputs;
  defaults?: { model: string; effort: string };
  bindings?: Map<string, { id: string; settings?: AutomationThreadModelObservation }>;
  refreshIds?: ReadonlySet<string>;
  now?: Date;
}): Promise<CodexAutomationPlan> {
  const { scope, workspace, jobs, records, saved, inputs } = options;
  const nowMs = options.now?.getTime() ?? Date.now();
  const findings: CodexAutomationPlan['findings'] = [];
  const actions: CodexAutomationAction[] = [];
  const owned = ownedCodexAutomations(scope, saved, records);
  for (const [id] of owned)
    if (!records.some((record) => record.id === id)) {
      findings.push({ id, code: 'automation-ownership-recovery-required' });
    }
  const applicable = jobs.filter((job) => job.runtimes.includes('codex'));
  const declaredIds = new Set(applicable.map((job) => job.id));
  for (const job of applicable) {
    try {
      if (job.payload.kind !== 'prompt')
        throw new CodexAutomationError('automation-command-unsupported');
      if (job.timeoutSeconds !== undefined)
        throw new CodexAutomationError('automation-timeout-unsupported');
      if (job.payload.prompt.includes('Managed by Agent System (codex:')) {
        throw new CodexAutomationError('automation-prompt-marker-conflict');
      }
      const record = records.find((r) => r.id === job.id);
      if (record?.retired) throw new CodexAutomationError('automation-retired-id');
      if (
        job.overrides.codex?.environment !== undefined &&
        job.overrides.codex.environment.type !== 'native'
      )
        throw new CodexAutomationError('automation-environment-unsupported');
      const definition = codexAutomationDefinition(
        { ...job, payload: job.payload },
        scope,
        options.agentId,
        record?.definition.rrule,
        options.now,
      );
      const override = job.overrides.codex;
      const selection = automationThreadSelection(job, 'codex');
      const binding = options.bindings?.get(job.id);
      if (selection?.managed && !binding)
        throw new CodexAutomationError('automation-thread-sync-required');
      const target = override?.target ?? (binding ? { thread: binding.id } : 'independent');
      const actual = owned.get(job.id);
      if (
        record &&
        (actual ? actual.id !== record.nativeId : saved.some((item) => item.id === record.nativeId))
      ) {
        throw new CodexAutomationError('automation-native-recovery-required');
      }
      if (!record && actual) continue;
      const common = {
        ...definition,
        ...(record &&
          actual &&
          savedMatches(actual, record.definition, workspace) &&
          codexPromptMatches(job, scope, record.definition.prompt) && {
            prompt: record.definition.prompt,
          }),
        notificationPolicy: actual?.definition.notificationPolicy ?? null,
      };
      let expected: NativeAutomation;
      if (target !== 'independent') {
        if (
          !selection?.managed &&
          (override?.model !== undefined || override?.effort !== undefined)
        ) {
          throw new CodexAutomationError('automation-thread-overrides-unsupported');
        }
        if (!selection?.managed) await verifyThread(inputs.threads ?? [], target.thread, workspace);
        if (
          job.enabled &&
          saved.some(
            (item) =>
              item.id !== actual?.id &&
              item.definition.kind === 'heartbeat' &&
              item.definition.status === 'ACTIVE' &&
              item.definition.targetThreadId === target.thread,
          )
        )
          throw new CodexAutomationError('automation-thread-schedule-conflict');
        expected = {
          ...common,
          kind: 'heartbeat',
          destination: 'thread',
          targetThreadId: target.thread,
        };
      } else {
        const model = override?.model ?? options.defaults?.model;
        const effort = override?.effort ?? options.defaults?.effort;
        if (!model || !Value.Check(effortSchema, effort))
          throw new CodexAutomationError('automation-profile-defaults-unavailable');
        expected = {
          ...common,
          kind: 'cron',
          destination: 'local',
          executionEnvironment: 'local',
          projectId: await projectId(inputs.projects, workspace),
          model,
          reasoningEffort: effort,
        };
      }
      if (actual && actual.definition.kind !== expected.kind) {
        actions.push({
          manifestId: job.id,
          mode: 'update',
          id: actual.id,
          expected: {
            ...actual.definition,
            status: 'PAUSED',
            prompt: actual.definition.prompt.replace(
              codexAutomationMarker(scope, job.id),
              `Retired by Agent System (codex:${scope}:${job.id}).`,
            ),
          },
          removed: false,
          retire: true,
        });
        findings.push({ id: job.id, code: 'automation-target-migration-pending' });
        continue;
      }
      if (
        !actual ||
        !savedMatches(actual, expected, workspace) ||
        record?.removed ||
        options.refreshIds?.has(job.id)
      ) {
        actions.push({
          manifestId: job.id,
          mode: actual ? 'update' : 'create',
          ...(actual ? { id: actual.id } : {}),
          ...(!actual && /^DTSTART[:;]/u.test(definition.rrule) ? { review: true } : {}),
          expected,
          removed: false,
        });
        findings.push({ id: job.id, code: actual ? 'automation-drift' : 'automation-missing' });
      } else
        findings.push({
          id: job.id,
          code: job.enabled ? 'automation-healthy' : 'automation-disabled',
        });
    } catch (error) {
      findings.push({
        id: job.id,
        code: error instanceof CodexAutomationError ? error.code : 'automation-projection-failed',
      });
    }
  }
  for (const record of records) {
    if (declaredIds.has(record.id)) continue;
    const actual = owned.get(record.id);
    if (record.retired) {
      if (nowMs - record.retired.atMs < retirementConfirmationWindowMs) {
        findings.push({ id: record.id, code: 'automation-retired' });
      }
      continue;
    }
    if (!actual && !saved.some((item) => item.id === record.nativeId)) {
      findings.push({ id: record.id, code: 'automation-retirement-pending' });
      continue;
    }
    if (!actual || actual.id !== record.nativeId) {
      findings.push({ id: record.id, code: 'automation-native-recovery-required' });
      continue;
    }
    if (actual.definition.status !== 'PAUSED' || !record.removed) {
      actions.push({
        manifestId: record.id,
        mode: 'update',
        id: actual.id,
        expected: { ...actual.definition, status: 'PAUSED' },
        removed: true,
      });
      findings.push({ id: record.id, code: 'automation-removal-pending' });
    } else findings.push({ id: record.id, code: 'automation-disabled-retained' });
  }
  const activeTargets = new Set<string>();
  for (const action of actions) {
    if (action.expected.kind !== 'heartbeat' || action.expected.status !== 'ACTIVE') continue;
    if (activeTargets.has(action.expected.targetThreadId))
      findings.push({ id: action.manifestId, code: 'automation-thread-schedule-conflict' });
    activeTargets.add(action.expected.targetThreadId);
  }
  const ordinary = new Set([
    'automation-healthy',
    'automation-retired',
    'automation-disabled',
    'automation-disabled-retained',
    'automation-missing',
    'automation-drift',
    'automation-removal-pending',
    'automation-target-migration-pending',
    'automation-environment-unsupported',
  ]);
  const blocked = findings.some((finding) => !ordinary.has(finding.code));
  const digest = automationHash({
    version: 1,
    scope,
    workspace,
    manifestDigest: applicable.some((job) => job.origin === 'builtin')
      ? options.manifestDigest
      : undefined,
    desired: applicable.map((job) => automationContent(job, 'codex', options.defaults).content),
    saved: [...owned.values()],
    records,
    // first activation is chosen during preparation, not a stale-plan input.
    // desired content, saved state and records still bind every authored choice.
    actions: actions.map((action) => {
      const job = applicable.find((item) => item.id === action.manifestId);
      const previous = records.find((item) => item.id === action.manifestId)?.definition.rrule;
      const activating =
        (job?.schedule.count !== undefined || job?.schedule.until !== undefined) &&
        !/(?:^|;)(?:COUNT|UNTIL)=/u.test(previous ?? '') &&
        !action.retire;
      return activating
        ? {
            ...action,
            expected: {
              ...action.expected,
              rrule: action.expected.rrule.replace(/^DTSTART[^\r\n]+\r?\n/u, ''),
            },
          }
        : action;
    }),
    findings,
  });
  return {
    status: blocked ? 'blocked' : actions.length ? 'requires-native-app-sync' : 'aligned',
    digest,
    actions: blocked ? [] : actions,
    findings,
    unmanagedCount: saved.length - owned.size,
    ...(applicable.some((job) => automationThreadSelection(job, 'codex'))
      ? {
          conversations: applicable.flatMap((job) => {
            const selection = automationThreadSelection(job, 'codex');
            return selection
              ? [
                  {
                    id: job.id,
                    settings: options.bindings?.get(job.id)?.settings,
                    routing: selection.managed
                      ? ('per-automation' as const)
                      : ('exact-native' as const),
                    nativeId:
                      options.bindings?.get(job.id)?.id ??
                      (selection.managed ? null : selection.exact!),
                    ...(selection.name ? { name: selection.name } : {}),
                  },
                ]
              : [];
          }),
        }
      : {}),
    telemetry: { execution: 'unavailable', delivery: 'unavailable' },
  };
}
