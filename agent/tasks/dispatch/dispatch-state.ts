import { assertWorkflowIdle } from '../../storage/workflow-lock.ts';
import type { BoundStorage } from '../../storage/storage-lifecycle.ts';
import { DispatchSnapshotConflict } from './dispatch-snapshot-conflict.ts';
import dispatchOwnershipSchema from './dispatch-ownership-schema.ts';
import { reviewAdmissionSchema, reviewKey } from '../review/review-admission.ts';
import { reviewDraftSchema } from '../../../channels/github/provider/review-draft.ts';
import { dispatchTaskSession } from './dispatch-task-scope.ts';
import { issueDeliveryStateSchema } from '../delivery/issue-delivery-state.ts';
import { deliveryAnnouncementStateSchema } from '../delivery/delivery-announcement-state.ts';
import { announcementRecoverySchema } from '../delivery/delivery-announcement-recovery.ts';
import { isAbsolute, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Type, type Static, type TObject, type TSchema } from 'typebox';
import { Value } from 'typebox/value';
import type { PrivateStateLockOperation } from '../../../core/private-state-lock-operations.ts';
import { withDispatchLock, type DiscoveryCheckpoint } from '../../storage/dispatch-backend.ts';
import mergeStateSnapshot, {
  refreshStateSnapshot,
  snapshotGuard,
  stateSnapshotConflictCode,
} from '../../../core/merge-state-snapshot.ts';
import storedDataSchema from '../../../core/stored-data-schema.ts';
import { providerDiagnosticSchema } from '../../../utils/provider-diagnostic.ts';
import { assessmentSelectionSchema } from '../assessment/assessment-selection.ts';
import {
  assignmentObservationSchema,
  retirementSchema,
} from '../retirement/assignment-retirement.ts';
import { adoptedPullRequestSchema, deliveryPullRequestSchema } from '../delivery/delivery-state.ts';
import { issueKey } from './dispatch-pending.ts';
import {
  assertDispatchStorage,
  dispatchSoftBytes,
  dispatchStorageBytes,
  dispatchStorageNotice,
} from './dispatch-storage.ts';
import intakePassStarted from '../../intake-pass-started.ts';
import { projectWorkSchema } from '../../issue-pickup-authority.ts';
import resetIssuePickup from '../../issue-pickup-reset.ts';
import { issuePickupStateSchema } from '../../issue-pickup-state.ts';
import { implementationDecisionSchema, issueProgressionSchema } from '../issue-progression.ts';
import { operatorIssueSchema } from '../managed-issue.ts';
import { assertNotificationManagement } from '../../notification-reset-state.ts';
import type { OpenClawDispatchRecord } from './openclaw-dispatch-state.ts';
import { openclawIntakePassSchema, sameIntakeRun } from '../../openclaw-intake-pass.ts';
import { validPendingRetirement } from '../retirement/pending-retirement.ts';
import { retirementEffectSchema, type RetirementEffect } from '../retirement/retirement-effects.ts';
import { routingInstructionsSchema } from '../../models/routing-instructions.ts';
const text = Type.String({ minLength: 1, maxLength: 4096 });
const hash = Type.String({ pattern: '^[a-f0-9]{64}$' });
export const dispatchRecordProperties = {
  delivery: Type.Optional(issueDeliveryStateSchema),
  deliveryHistory: Type.Optional(
    Type.Array(
      Type.Object(
        {
          delivery: issueDeliveryStateSchema,
          announcement: Type.Optional(deliveryAnnouncementStateSchema),
          announcementRecovery: Type.Optional(announcementRecoverySchema),
        },
        { additionalProperties: false },
      ),
    ),
  ),
  announcement: Type.Optional(deliveryAnnouncementStateSchema),
  announcementRecovery: Type.Optional(announcementRecoverySchema),
  blocker: Type.Optional(text),
  cleanupPending: Type.Optional(Type.Literal(true)),
  projectWork: Type.Optional(projectWorkSchema),
  providerDiagnostic: Type.Optional(providerDiagnosticSchema),
  id: hash,
  intakeId: Type.Optional(hash),
  manualIssue: Type.Optional(operatorIssueSchema),
  reviewAdmission: Type.Optional(reviewAdmissionSchema),
  reviewWaitingNotice: Type.Optional(Type.Literal(true)),
  reviewObservation: Type.Optional(Type.String({ minLength: 1 })),
  reviewRecoveryObservation: Type.Optional(text),
  reviewPublication: Type.Optional(
    Type.Object(
      {
        head: Type.String({ pattern: '^[a-f0-9]{40,64}$' }),
        turnId: Type.Optional(text),
        draft: reviewDraftSchema,
        authorLogin: Type.Optional(text),
        coveredRequest: Type.Optional(hash),
        attempted: Type.Boolean(),
        rejected: Type.Optional(Type.Boolean()),
        receipt: Type.Optional(
          Type.Object(
            { databaseId: Type.Integer({ minimum: 1 }), nodeId: text },
            { additionalProperties: false },
          ),
        ),
      },
      { additionalProperties: false },
    ),
  ),
  adoptedPullRequest: Type.Optional(adoptedPullRequestSchema),
  pullRequestLink: Type.Optional(Type.Union([deliveryPullRequestSchema, Type.Null()])),
  implementationDecision: Type.Optional(implementationDecisionSchema),
  supersededBy: Type.Optional(hash),
  predecessorId: Type.Optional(hash),
  recovery: Type.Optional(
    Type.Object(
      { digest: hash, by: text, turnId: text, inputId: text, at: Type.Integer({ minimum: 0 }) },
      { additionalProperties: false },
    ),
  ),
  issueKey: hash,
  sourceThreadId: text,
  createdAt: Type.Integer({ minimum: 0 }),
  progression: Type.Optional(issueProgressionSchema),
  manifestDigest: text,
  assessment: Type.Optional(assessmentSelectionSchema),
  context: Type.Optional(Type.String({ maxLength: 96000 })),
  routing: Type.Optional(Type.String({ maxLength: 32000 })),
  routingInstructions: Type.Optional(routingInstructionsSchema),
  threadId: Type.Optional(text),
  worktree: Type.Optional(text),
  effective: Type.Optional(
    Type.Object(
      {
        status: Type.Union([Type.Literal('verified'), Type.Literal('unverified')]),
        model: Type.Optional(text),
        effort: Type.Optional(text),
      },
      { additionalProperties: false },
    ),
  ),
  reset: Type.Optional(
    Type.Object({ at: Type.Integer({ minimum: 0 }), by: text }, { additionalProperties: false }),
  ),
  lifecycleCheckedAt: Type.Optional(Type.Integer({ minimum: 0 })),
  lifecyclePending: Type.Optional(Type.Literal(true)),
  assignmentObservation: Type.Optional(assignmentObservationSchema),
  retirement: Type.Optional(retirementSchema),
  feedbackReactivation: Type.Optional(
    Type.Object(
      {
        eventId: hash,
        assignmentEventId: text,
      },
      { additionalProperties: false },
    ),
  ),
  handoff: Type.Optional(
    Type.Object(
      { at: Type.Integer({ minimum: 0 }), by: text, turnId: text, inputId: Type.Optional(text) },
      { additionalProperties: false },
    ),
  ),
  dispatchedAt: Type.Optional(Type.Integer({ minimum: 0 })),
  intakeReportedAt: Type.Optional(Type.Integer({ minimum: 0 })),
  retry: Type.Optional(
    Type.Object(
      { code: text, attempts: Type.Integer({ minimum: 1, maximum: 5 }) },
      { additionalProperties: false },
    ),
  ),
  nativeInactive: Type.Optional(Type.Boolean()),
  retryAfter: Type.Optional(Type.Integer({ minimum: 0 })),
};
export type SharedDispatchRecord = Static<TObject<typeof dispatchRecordProperties>> & {
  request?: unknown;
};
// Compare custody and pending effects, not scheduling or activity observations.
// A poll observes membership and native activity. Retry diagnostics and
// publication receipts do not change which session was inspected.
function observationInputs(record: SharedDispatchRecord) {
  return [
    'id',
    'issueKey',
    'sourceThreadId',
    'intakeId',
    'threadId',
    'request',
    'worktree',
    'reset',
    'retirement',
    'cleanupPending',
    'supersededBy',
    'predecessorId',
    'assignmentObservation',
    'feedbackReactivation',
    'manualIssue',
    'reviewAdmission',
    ...(record.reviewAdmission
      ? ['context', 'reviewInput', 'reviewObservation', 'reviewPublication']
      : []),
    'sessionCreation',
    'receiptThreadId',
    'claimAcceptancePending',
    'nativeTurns',
    'nativeInactive',
    'lifecyclePending',
    'lifecycleCheckedAt',
  ].map((key) => record[key as keyof SharedDispatchRecord]);
}

export function retirementOwner(record: SharedDispatchRecord) {
  return [
    record.id,
    record.issueKey,
    record.intakeId,
    record.manualIssue,
    record.reviewAdmission,
    record.createdAt,
    record.sourceThreadId,
    record.threadId,
    record.request,
    record.worktree,
    record.reset,
    record.cleanupPending,
    record.retirement,
    record.feedbackReactivation,
    record.supersededBy,
    record.predecessorId,
    record.recovery,
    ...[
      'sessionCreation',
      'receiptThreadId',
      'clientThreadId',
      'worktreeAttemptId',
      'separateCheckout',
      'project',
      'issueBranch',
      'claimId',
    ].map((key) => Reflect.get(record, key)),
  ];
}

export function dispatchOwner(record: SharedDispatchRecord) {
  return [
    record.id,
    record.issueKey,
    record.intakeId,
    record.sourceThreadId,
    record.threadId,
    record.reset,
    record.retirement,
    record.cleanupPending,
    record.supersededBy,
    record.predecessorId,
    record.feedbackReactivation,
    record.manualIssue,
    record.recovery,
    record.request,
    record.manifestDigest,
    record.context,
    record.routing,
    record.routingInstructions,
    record.handoff,
    record.worktree,
    record.effective,
    record.assessment,
    record.reviewAdmission,
    record.reviewObservation,
    record.reviewRecoveryObservation,
    record.reviewWaitingNotice,
    record.reviewPublication,
    ...[
      'sessionCreation',
      'claimId',
      'claimAccepted',
      'claimAcceptancePending',
      'reviewInput',
      'project',
      'receiptThreadId',
      'clientThreadId',
      'creationAfterItemId',
      'preparationTurnId',
      'denial',
      'creationFailure',
      'creationRecovery',
      'issueBranch',
      'worktreeAttemptId',
    ].map((key) => Reflect.get(record, key)),
  ];
}

const codexRun = {
  id: text,
  automationId: text,
  currentTimeIso: text,
  actions: Type.Integer({ minimum: 0, maximum: 12 }),
};

export function dispatchStateSchema<R extends SharedDispatchRecord>(recordSchema: TSchema) {
  return Type.Object(
    {
      storageReclaimedBytes: Type.Optional(Type.Integer({ minimum: 0 })),
      version: Type.Literal(4),
      scope: hash,
      resetGeneration: Type.Optional(text),
      records: Type.Array(Type.Unsafe<R>(recordSchema)),
      retirementEffects: Type.Optional(Type.Array(retirementEffectSchema)),
      issuePickup: Type.Optional(issuePickupStateSchema),
      openclawOccurrence: Type.Optional(
        Type.Object(
          { sessionKey: text, sessionId: text, runId: text },
          { additionalProperties: false },
        ),
      ),
      openclawPasses: Type.Optional(Type.Array(openclawIntakePassSchema)),
      continuationRun: Type.Optional(
        Type.Object(
          {
            id: text,
            actions: Type.Integer({ minimum: 0, maximum: 12 }),
          },
          { additionalProperties: false },
        ),
      ),
      reviewRun: Type.Optional(Type.Object(codexRun, { additionalProperties: false })),
      run: Type.Optional(
        Type.Object(
          {
            ...codexRun,
            stopped: Type.Optional(Type.Literal('blocked')),
            response: Type.Optional(Type.String({ maxLength: 128000 })),
          },
          { additionalProperties: false },
        ),
      ),
      intakeReport: Type.Optional(
        Type.Object(
          {
            fingerprint: hash,
            problems: Type.Array(Type.String({ maxLength: 256 }), { maxItems: 256 }),
            runId: text,
            response: Type.String({ maxLength: 128000 }),
          },
          { additionalProperties: false },
        ),
      ),
      discoveryRevision: Type.Optional(Type.Integer({ minimum: 1 })),
      discoveryCycleAt: Type.Optional(Type.Integer({ minimum: 0 })),
      discoveryCheckedAt: Type.Optional(Type.Integer({ minimum: 0 })),
      discoveryTimings: Type.Optional(
        Type.Object(
          {
            assignmentMs: Type.Integer({ minimum: 0 }),
            lifecycleMs: Type.Integer({ minimum: 0 }),
            feedbackMs: Type.Integer({ minimum: 0 }),
          },
          { additionalProperties: false },
        ),
      ),
      discoveryRun: Type.Optional(
        Type.Pick(openclawIntakePassSchema, ['sessionKey', 'sessionId', 'runId']),
      ),
      discoveryProgress: Type.Optional(
        Type.Object(
          {
            pending: Type.Boolean(),
            reported: Type.Optional(Type.Boolean()),
            sources: Type.Integer({ minimum: 0 }),
          },
          { additionalProperties: false },
        ),
      ),
      intakeHealth: Type.Optional(Type.String({ maxLength: 128 })),
      checked: Type.Optional(
        Type.Object(
          { at: Type.Integer({ minimum: 0 }), digest: hash },
          { additionalProperties: false },
        ),
      ),
    },
    { additionalProperties: false },
  );
}
export type DispatchState<R extends SharedDispatchRecord> = Static<
  ReturnType<typeof dispatchStateSchema<R>>
> & {
  // Read-time reservations only; saves retain the original records, never this projection.
  isolatedRecords?: Array<{ id: string; issueKey: string; intakeId?: string; code: string }>;
};

type IntakeObservation<R extends SharedDispatchRecord> = Pick<
  DispatchState<R>,
  'run' | 'checked' | 'reviewRun'
>;

/** Both legacy files and early SQLite rows used the original pickup field name. */
export function normalizeDispatchPickup(state: unknown): unknown {
  if (!state || typeof state !== 'object' || !('projectPickup' in state)) return state;
  const { projectPickup, ...rest } = state;
  if ('issuePickup' in rest && !isDeepStrictEqual(rest.issuePickup, projectPickup))
    throw new Error('dispatch-state-invalid');
  return { ...rest, issuePickup: projectPickup };
}

export interface DispatchPersistence<R extends SharedDispatchRecord> {
  checkpoint<T>(
    scope: string,
    change: (current: unknown) => { state?: DispatchState<R>; result: T },
    lifecycleId?: string,
  ): Promise<T>;
  saveDiscovery(checkpoint: DiscoveryCheckpoint): Promise<DispatchState<R>['discoveryProgress']>;
  storageScope: string;
  lockPath: string;
  agentStorage: BoundStorage['agent'];
  registerOccurrence(
    expected: Pick<DispatchState<R>, 'scope' | 'resetGeneration' | 'openclawOccurrence'>,
    occurrence: NonNullable<DispatchState<R>['openclawOccurrence']>,
  ): Promise<void>;
  changeRecord(
    scope: string,
    id: string,
    caller: string | undefined,
    change: (current: unknown) => R,
  ): Promise<void>;
  read(lifecycleId?: string): Promise<unknown>;
  readThread(threadId: string): Promise<unknown[]>;
  save(state: DispatchState<R>, expected: DispatchState<R>): Promise<void>;
}

/** one journal bridges native actions; a persisted creation intent is never issued twice. */
export default class DispatchStore<R extends SharedDispatchRecord> {
  readonly schema: ReturnType<typeof dispatchStateSchema<R>>;
  readonly envelopeSchema: ReturnType<typeof dispatchStateSchema<R>>;
  readonly ownershipSchema: TObject;
  private readonly recordSchema: TObject;
  constructor(
    readonly scope: string,
    readonly contract: {
      runtime: 'codex' | 'openclaw';
      recordSchema: TObject;
      persistence: DispatchPersistence<R>;
      validRecord(record: R): boolean;
    },
  ) {
    this.recordSchema = storedDataSchema(contract.recordSchema, ['request']);
    this.schema = storedDataSchema(dispatchStateSchema<R>(this.recordSchema), ['request']);
    this.envelopeSchema = storedDataSchema(dispatchStateSchema<R>(Type.Unknown()));
    this.ownershipSchema = dispatchOwnershipSchema(contract.recordSchema);
  }
  private assertManagement() {
    const persistence = this.contract.persistence;
    return assertNotificationManagement(this.scope, persistence.agentStorage);
  }
  async saveDiscovery(checkpoint: Parameters<DispatchPersistence<R>['saveDiscovery']>[0]) {
    if (this.contract.runtime !== 'openclaw' || checkpoint.scope !== this.scope)
      throw new Error('dispatch-state-invalid');
    await this.assertManagement();
    return this.contract.persistence.saveDiscovery(checkpoint);
  }
  private validateEnvelope(state: unknown): asserts state is DispatchState<R> {
    if (!Value.Check(this.envelopeSchema, state) || state.scope !== this.scope)
      throw new Error('dispatch-state-invalid');
  }
  private validateShared(state: unknown): asserts state is DispatchState<R> {
    if (
      !Value.Check(this.envelopeSchema, state) ||
      state.scope !== this.scope ||
      (state.openclawPasses !== undefined &&
        (this.contract.runtime !== 'openclaw' ||
          new Set(
            state.openclawPasses.map((pass) =>
              JSON.stringify([pass.sessionKey, pass.sessionId, pass.runId]),
            ),
          ).size !== state.openclawPasses.length ||
          state.openclawPasses.some(
            (pass) =>
              pass.allowance > pass.limit ||
              pass.recovery.length > pass.limit ||
              pass.candidates.length > 12 ||
              pass.started?.some(
                (id) => !pass.selected.includes(id) || pass.recovery.includes(id),
              ) ||
              (pass.completed &&
                (pass.candidates.length > 0 ||
                  pass.recovery.length > 0 ||
                  pass.selected.length > 0 ||
                  (pass.started?.length ?? 0) > 0)) ||
              (pass.allowance === 0 && pass.selected.some((id) => !pass.recovery.includes(id))) ||
              pass.selected.filter((id) => !pass.recovery.includes(id)).length >
                pass.candidates.length ||
              pass.recovery.some((id) => !state.records.some((record) => record.id === id)) ||
              pass.selected.some((id) => !state.records.some((record) => record.id === id)),
          ))) ||
      new Set(state.records.map((r) => r.id)).size !== state.records.length ||
      new Set(
        state.records
          .filter((r) => !r.reset && !r.retirement && !r.supersededBy && !r.manualIssue?.fresh)
          .map((r) => r.issueKey),
      ).size !==
        state.records.filter(
          (r) => !r.reset && !r.retirement && !r.supersededBy && !r.manualIssue?.fresh,
        ).length ||
      state.records.some(
        (r) =>
          (r.supersededBy &&
            state.records.some(
              (successor) =>
                successor.id === r.supersededBy &&
                (successor.predecessorId !== r.id || successor.issueKey !== r.issueKey),
            )) ||
          (r.predecessorId &&
            state.records.some(
              (predecessor) =>
                predecessor.id === r.predecessorId &&
                (predecessor.supersededBy !== r.id || predecessor.issueKey !== r.issueKey),
            )),
      )
    )
      throw new Error('dispatch-state-invalid');
  }
  private validRecord(r: R): boolean {
    return (
      Value.Check(this.recordSchema, r) &&
      !(
        [r.intakeId, r.manualIssue, r.reviewAdmission].filter(Boolean).length !== 1 ||
        (r.reviewAdmission &&
          (r.reviewAdmission.id !== r.id ||
            r.reviewAdmission.scope !== this.scope ||
            reviewKey(r.reviewAdmission) !== r.issueKey)) ||
        (r.manualIssue &&
          (r.manualIssue.id !== r.id ||
            r.manualIssue.scope !== this.scope ||
            r.manualIssue.initiation.session !== r.sourceThreadId ||
            issueKey(r.manualIssue) !== r.issueKey)) ||
        (!r.cleanupPending &&
          ((r.request && (!r.context || !r.routing)) ||
            (r.handoff && (!r.request || !r.threadId || !r.worktree)))) ||
        (r.reset && !r.threadId) ||
        (r.cleanupPending ? !validPendingRetirement(r) : !this.contract.validRecord(r))
      )
    );
  }
  private validate(state: unknown): asserts state is DispatchState<R> {
    if (!Value.Check(this.schema, state)) throw new Error('dispatch-state-invalid');
    this.validateShared(state);
    if (state.records.some((r) => !this.validRecord(r))) throw new Error('dispatch-state-invalid');
  }
  private project(raw: unknown): DispatchState<R> {
    try {
      this.validate(raw);
      return raw;
    } catch (error) {
      const session = dispatchTaskSession(this.contract.runtime);
      if (!Value.Check(this.envelopeSchema, raw) || raw.scope !== this.scope)
        throw new Error('dispatch-state-invalid', { cause: error });
      const records = raw.records;
      if (
        records.some(
          (record) =>
            !record || typeof record !== 'object' || !Value.Check(this.ownershipSchema, record),
        )
      )
        throw new Error('dispatch-task-ownership-unresolved', { cause: error });
      const owners = session ? records.filter((record) => record.threadId === session) : [];
      if (!owners.length && (!session || records.some((r) => r.sourceThreadId === session))) {
        this.validateShared(raw);
        const isolatedRecords: NonNullable<DispatchState<R>['isolatedRecords']> = [];
        const damaged = records.filter((record) => !this.validRecord(record));
        const usable = records.filter((record) => {
          let code = 'dispatch-task-record-invalid';
          try {
            if (this.validRecord(record)) {
              this.assertIndependent(record, damaged);
              return true;
            }
          } catch {
            code = 'dispatch-task-ownership-unresolved';
          }
          isolatedRecords.push({
            id: record.id,
            issueKey: record.issueKey,
            intakeId: record.intakeId,
            code,
          });
          return false;
        });
        return { ...raw, records: usable, isolatedRecords };
      }
      if (owners.length !== 1)
        throw new Error('dispatch-task-ownership-unresolved', { cause: error });
      const owner = owners[0]!;
      if (!this.validRecord(owner))
        throw new Error('dispatch-task-record-invalid', { cause: error });
      this.assertIndependent(owner, records);
      return { ...raw, records: [owner] };
    }
  }
  private assertIndependent(owner: R, records: R[]) {
    const native = (r: R) => {
      const value = r as R & {
        clientThreadId?: string;
        receiptThreadId?: string;
        request?: { key?: string };
        sessionCreation?: { sessionId?: string };
      };
      return [
        r.threadId,
        value.clientThreadId,
        value.receiptThreadId,
        value.request?.key,
        r.delivery?.binding.threadId,
        value.sessionCreation?.sessionId,
      ].filter(Boolean);
    };
    const paths = (r: R) => {
      const value = r as R & {
        project?: { path: string };
        request?: { cwd?: string };
        repositoryPreparation?: { checkout?: string };
      };
      const paths = [
        r.worktree,
        value.request?.cwd,
        value.repositoryPreparation?.checkout,
        r.delivery?.binding.worktree,
      ].filter((value): value is string => Boolean(value));
      if (paths.some((path) => !isAbsolute(path)))
        throw new Error('dispatch-task-ownership-unresolved');
      return paths.map((path) => resolve(path));
    };
    const branch = (r: R) => {
      const value = r as R & {
        project?: { commonDir: string };
        issueBranch?: { name: string };
        adoptedLocalBranch?: string;
      };
      return {
        common: value.project?.commonDir,
        names: [
          value.issueBranch?.name,
          value.adoptedLocalBranch,
          r.delivery?.localBranch,
          r.delivery?.binding?.branch,
          r.adoptedPullRequest?.branch,
          r.manualIssue?.pullRequest?.headRef,
        ].filter(Boolean),
      };
    };
    const identities = (r: R) => {
      const value = r as R & { worktreeAttemptId?: string; issueBranch?: { attemptId: string } };
      return [r.id, value.worktreeAttemptId, value.issueBranch?.attemptId].filter(Boolean);
    };
    const issues = (r: R) => [r.issueKey, r.manualIssue && issueKey(r.manualIssue)].filter(Boolean);
    const pullRequests = (r: R) =>
      [
        r.pullRequestLink?.pullRequestNodeId,
        r.adoptedPullRequest?.pullRequestNodeId,
        r.delivery?.pullRequest?.pullRequestNodeId,
        r.delivery?.adopted?.pullRequestNodeId,
        r.manualIssue?.pullRequest && r.manualIssue.issue.nodeId,
      ].filter(Boolean);
    for (const other of records) {
      if (other === owner) continue;
      const left = branch(owner),
        right = branch(other);
      if (
        ((other.request || 'sessionCreation' in other) && !other.threadId) ||
        identities(owner).some((value) => identities(other).includes(value)) ||
        issues(owner).some((value) => issues(other).includes(value)) ||
        (other.intakeId && other.intakeId === owner.intakeId) ||
        [other.predecessorId, other.supersededBy].includes(owner.id) ||
        [owner.predecessorId, owner.supersededBy].includes(other.id) ||
        pullRequests(owner).some((value) => pullRequests(other).includes(value)) ||
        native(owner).some((value) => native(other).includes(value)) ||
        paths(owner).some((left) =>
          paths(other).some(
            (right) =>
              left === right || left.startsWith(right + sep) || right.startsWith(left + sep),
          ),
        ) ||
        (left.names.some((value) => right.names.includes(value)) &&
          (!left.common || !right.common || left.common === right.common))
      )
        throw new Error('dispatch-task-ownership-unresolved');
    }
  }
  private restore(
    proposed: DispatchState<R>,
    snapshot: { raw: DispatchState<R>; state: DispatchState<R> },
  ) {
    if (snapshot.raw === snapshot.state) {
      this.validate(proposed);
      return proposed;
    }
    if (snapshot.state.isolatedRecords) {
      if (!isDeepStrictEqual(proposed.isolatedRecords, snapshot.state.isolatedRecords))
        throw new Error('dispatch-task-isolation-required');
      const held = snapshot.raw.records.filter((r) =>
        snapshot.state.isolatedRecords!.some((entry) => entry.id === r.id),
      );
      for (const record of proposed.records) {
        if (!this.validRecord(record)) throw new Error('dispatch-task-record-invalid');
        this.assertIndependent(record, held);
      }
      const restored = {
        ...proposed,
        records: [
          ...snapshot.raw.records.flatMap((r) =>
            held.includes(r) ? [r] : proposed.records.filter((entry) => entry.id === r.id),
          ),
          ...proposed.records.filter(
            (r) => !snapshot.raw.records.some((entry) => entry.id === r.id),
          ),
        ],
      };
      delete restored.isolatedRecords;
      this.validateShared(restored);
      return restored;
    }
    const owner = snapshot.state.records[0]!;
    if (
      proposed.records.length !== 1 ||
      proposed.records[0]?.id !== owner.id ||
      !isDeepStrictEqual({ ...proposed, records: [] }, { ...snapshot.state, records: [] })
    )
      throw new Error('dispatch-task-isolation-required');
    const record = proposed.records[0]!;
    if (!this.validRecord(record)) throw new Error('dispatch-task-record-invalid');
    if (
      [
        'threadId',
        'issueKey',
        'intakeId',
        'manualIssue',
        'reviewAdmission',
        'reviewInput',
        'reviewObservation',
        'reviewWaitingNotice',
        'sourceThreadId',
        'reset',
        'retirement',
        'cleanupPending',
        'supersededBy',
        'predecessorId',
      ].some((key) => !isDeepStrictEqual(record[key as keyof R], owner[key as keyof R]))
    )
      throw new Error('dispatch-task-isolation-required');
    if (!owner.request && record.request) throw new Error('dispatch-task-isolation-required');
    const restored = {
      ...proposed,
      records: snapshot.raw.records.map((r) => (r.id === owner.id ? record : r)),
    };
    this.validateEnvelope(restored);
    this.assertIndependent(record, restored.records);
    return restored;
  }
  async readEnvelope(lifecycleId?: string) {
    const saved = await this.contract.persistence.read(lifecycleId);
    const state =
      saved === undefined
        ? { version: 4, scope: this.scope, resetGeneration: 'initial', records: [] }
        : normalizeDispatchPickup(saved);
    if (state && typeof state === 'object' && 'version' in state && state.version !== 4)
      throw new Error(
        'dispatch-clean-start-required: stop writers and perform the reviewed clean start before using this runtime',
      );
    this.validateEnvelope(state);
    return state;
  }
  async recordRetirement(before: DispatchState<R>, selected: R, caller: string) {
    return this.changeCheckpoint(
      before,
      selected.id,
      (target) => {
        const next = { ...target, retirement: selected.retirement };
        delete next.feedbackReactivation;
        return next;
      },
      caller,
    );
  }
  async checkpointFailure(id: string, change: (record: R) => void) {
    await this.assertManagement();
    const { agentStorage, storageScope } = this.contract.persistence;
    await agentStorage.updateTasks(storageScope, this.scope, [id], (_id, value) => {
      if (!value) return;
      const target = value as R;
      if (!this.validRecord(target)) throw new Error('dispatch-task-record-invalid');
      if (target.retirement || target.reset) throw snapshotGuard('record-retiring-or-reset');
      change(target);
      if (!this.validRecord(target)) throw new Error('dispatch-task-record-invalid');
    });
  }
  private async changeCheckpoint(
    before: DispatchState<R>,
    id: string,
    change: (record: R) => R,
    caller?: string,
  ) {
    await this.assertManagement();
    const findCaller = (state: DispatchState<R>) =>
      state.records.filter((r) => r.threadId === caller).map(retirementOwner);
    await this.contract.persistence.changeRecord(this.scope, id, caller, (stored) => {
      const raw = normalizeDispatchPickup(stored);
      this.validateEnvelope(raw);
      if (raw.resetGeneration !== before.resetGeneration)
        throw new Error('notification-reset-stale-operation');
      const state = this.project(raw);
      const target = state.records.find((r) => r.id === id);
      const expected = before.records.find((r) => r.id === id);
      if (
        !target ||
        !expected ||
        !isDeepStrictEqual(retirementOwner(target), retirementOwner(expected)) ||
        (caller !== undefined && !isDeepStrictEqual(findCaller(state), findCaller(before)))
      )
        throw snapshotGuard('record-or-caller-changed');
      const next = change(target);
      const proposed = {
        ...state,
        records: state.records.map((r) => (r.id === next.id ? next : r)),
      };
      const restored = this.restore(proposed, { raw, state });
      assertDispatchStorage(restored, false);
      return next;
    });
  }

  async registerOccurrence(
    before: DispatchState<R>,
    occurrence: NonNullable<DispatchState<R>['openclawOccurrence']>,
    assertCurrent?: () => Promise<void>,
  ) {
    if (
      this.contract.runtime !== 'openclaw' ||
      !Value.Check(this.envelopeSchema.properties.openclawOccurrence, occurrence)
    )
      throw new Error('dispatch-state-invalid');
    await this.assertManagement();
    await assertCurrent?.();
    await this.contract.persistence.registerOccurrence(before, occurrence);
  }
  async hasNativeOwner(threadId: string) {
    const { agentStorage, storageScope } = this.contract.persistence;
    const alternate = this.contract.runtime === 'openclaw' ? 'requestKey' : 'receiptThreadId';
    const state = await agentStorage.readOwnerSnapshot(storageScope, { threadId, alternate });
    if (!state) return false;
    this.validateEnvelope(state);
    return state.records.length > 0;
  }

  async readOwnerSnapshot(
    selector:
      | { threadId: string; pending?: boolean; alternate?: 'requestKey' | 'receiptThreadId' }
      | { id: string }
      | { reviews: true },
  ) {
    await this.assertManagement();
    const { agentStorage, storageScope } = this.contract.persistence;
    const state: unknown = (await agentStorage.readOwnerSnapshot(storageScope, selector)) ?? {
      version: 4,
      scope: this.scope,
      resetGeneration: 'initial',
      records: [],
    };
    this.validateEnvelope(state);
    for (const record of state.records)
      if (!this.validRecord(record)) throw new Error('dispatch-task-record-invalid');
    return state;
  }
  async ownedReview<T>(
    threadId: string,
    run: (state: DispatchState<R>, save: () => Promise<void>, signal: AbortSignal) => Promise<T>,
    signal = new AbortController().signal,
    unbound?: () => Promise<T>,
  ) {
    signal.throwIfAborted();
    const state = await this.readOwnerSnapshot({ threadId });
    const [record] = state.records;
    if (!record && unbound) return unbound();
    if (
      !record?.reviewAdmission ||
      state.records.length !== 1 ||
      record.reset ||
      record.retirement ||
      record.supersededBy
    )
      throw new Error('review-native-owner-required');
    let expected = structuredClone(record);
    const { agentStorage, storageScope } = this.contract.persistence;
    return run(
      state,
      async () => {
        signal.throwIfAborted();
        await this.assertManagement();
        await agentStorage.updateTasks(
          storageScope,
          this.scope,
          [expected.id],
          (_id, row) => {
            signal.throwIfAborted();
            const live = row as R | undefined;
            if (
              !live ||
              !this.validRecord(live) ||
              !isDeepStrictEqual(dispatchOwner(live), dispatchOwner(expected))
            )
              throw new DispatchSnapshotConflict(
                { records: [expected] },
                { records: live ? [live] : [] },
                expected.id,
              );
            for (const field of [
              'reviewPublication',
              'reviewObservation',
              'reviewRecoveryObservation',
            ] as const) {
              if (record[field] === undefined) delete live[field];
              else Object.assign(live, { [field]: structuredClone(record[field]) });
            }
            if (!this.validRecord(live)) throw new Error('dispatch-task-record-invalid');
          },
          { generation: state.resetGeneration, threadId },
        );
        expected = structuredClone(record);
      },
      signal,
    );
  }

  async readIssueOwners(id: string) {
    await this.assertManagement();
    const { agentStorage, storageScope } = this.contract.persistence;
    const value: unknown = await agentStorage.readIssueOwners(storageScope, id);
    if (!value) throw new Error('dispatch-recovery-owner-missing');
    this.validateEnvelope(value);
    for (const r of value.records)
      if (!this.validRecord(r)) throw new Error('dispatch-task-record-invalid');
    return value;
  }

  async checkpointFeedback(
    id: string,
    generation: string | undefined,
    change: (record: R | undefined) => void,
    signal?: AbortSignal,
  ) {
    await this.assertManagement();
    const { agentStorage, storageScope } = this.contract.persistence;
    await agentStorage.updateTasks(
      storageScope,
      this.scope,
      [id],
      (_id, row) => {
        signal?.throwIfAborted();
        const record = row as R | undefined;
        if (record && !this.validRecord(record)) throw new Error('dispatch-task-record-invalid');
        change(record);
        if (record && !this.validRecord(record)) throw new Error('dispatch-task-record-invalid');
      },
      { generation },
    );
  }
  async checkpointHeader<T>(
    generation: string | undefined,
    change: (
      header: Pick<DispatchState<R>, 'retirementEffects' | 'discoveryRun' | 'openclawOccurrence'>,
    ) => T,
    signal?: AbortSignal,
  ) {
    await this.assertManagement();
    const { agentStorage, storageScope } = this.contract.persistence;
    let result!: T;
    await agentStorage.changeObservation(storageScope, this.scope, (stored) => {
      signal?.throwIfAborted();
      const current = normalizeDispatchPickup(stored);
      this.validateEnvelope(current);
      if (current.resetGeneration !== generation)
        throw new Error('notification-reset-stale-operation');
      const next = structuredClone(current);
      result = change(next);
      if (isDeepStrictEqual(current, next)) return undefined;
      this.validateEnvelope(next);
      return { ...next, records: [] };
    });
    return result;
  }
  async readHeader() {
    await this.assertManagement();
    const { agentStorage, storageScope } = this.contract.persistence;
    const header = await agentStorage.readDispatchHeader(storageScope);
    const value = normalizeDispatchPickup({
      ...(header ?? { version: 4, scope: this.scope, resetGeneration: 'initial' }),
      records: [],
    });
    this.validateEnvelope(value);
    return value;
  }
  async inspectIntake() {
    const state = await this.readEnvelope();
    return {
      issuePickup: state.issuePickup,
      storage: dispatchStorageNotice(state),
    };
  }
  async observeIntake<T>(
    run: (
      state: IntakeObservation<R>,
      save: () => Promise<void>,
      readOwners: () => Pick<DispatchState<R>, 'records' | 'resetGeneration'>,
    ) => Promise<T>,
    workflow: 'assignment' | 'review' = 'assignment',
  ): Promise<T> {
    await this.assertManagement();
    const snapshot = workflow === 'review' ? await this.readEnvelope() : await this.readHeader();
    const fields = (state: IntakeObservation<R>) =>
      workflow === 'review'
        ? { reviewRun: state.reviewRun }
        : { run: state.run, checked: state.checked };
    let expected = fields(snapshot);
    const observation = structuredClone(expected);
    return run(
      observation,
      async () => {
        await this.assertManagement();
        const next = structuredClone(fields(observation));
        const { agentStorage, storageScope } = this.contract.persistence;
        await agentStorage.changeObservation(storageScope, this.scope, (stored) => {
          const current = normalizeDispatchPickup(stored);
          this.validateEnvelope(current);
          if (current.resetGeneration !== snapshot.resetGeneration)
            throw new Error('notification-reset-stale-operation');
          if (!isDeepStrictEqual(fields(current), expected)) {
            if (isDeepStrictEqual(fields(current), next)) return undefined;
            throw snapshotGuard('intake-observation-changed');
          }
          const proposed = { ...current, ...next };
          this.validateEnvelope(proposed);
          return { ...proposed, records: [] };
        });
        expected = next;
      },
      () => this.project(structuredClone(snapshot)),
    );
  }
  /** A hint for native context discovery. The caller must verify the owner against the full journal. */
  async threadContextCandidates(threadId: string): Promise<R[]> {
    const candidates = await this.contract.persistence.readThread(threadId);
    if (candidates.length === 1) {
      const record = candidates[0] as R;
      if (record?.threadId === threadId && this.validRecord(record)) return [record];
    }
    return (await this.read()).records.filter((record) => record.threadId === threadId);
  }
  async read(lifecycleId?: string): Promise<DispatchState<R>> {
    return this.project(await this.readEnvelope(lifecycleId));
  }
  retainRetirementEffects(state: DispatchState<R>, effects: RetirementEffect[]) {
    if (!effects.length) return;
    const retained = (state.retirementEffects ??= []);
    for (const effect of effects)
      if (!retained.some((entry) => entry.id === effect.id)) retained.push(effect);
  }
  /** caller has verified native cleanup and independent assignment consumption. */
  async dispose(state: DispatchState<R>, record: R) {
    const index = state.records.findIndex((entry) => entry.id === record.id);
    if (index < 0) throw new Error('retirement-task-missing');
    state.records.splice(index, 1);
    // References on other attempts preserve their historical fence and checkout identity.
    // They may point to a disposed task; removing them could reactivate a predecessor.
    for (const pass of state.openclawPasses ?? []) {
      pass.selected = pass.selected.filter((id) => id !== record.id);
      pass.recovery = pass.recovery.filter((id) => id !== record.id);
      if (pass.started) pass.started = pass.started.filter((id) => id !== record.id);
    }
  }
  private prepareSave(
    state: DispatchState<R>,
    snapshot: { raw: DispatchState<R>; state: DispatchState<R> },
    committed: DispatchState<R>,
    intake: boolean,
    restore: (
      proposed: DispatchState<R>,
      snapshot: { raw: DispatchState<R>; state: DispatchState<R> },
    ) => DispatchState<R>,
  ) {
    const retained = structuredClone(state);
    const originalBytes = dispatchStorageBytes(restore(retained, snapshot)).contentBytes;
    const pressure = originalBytes > dispatchSoftBytes;
    if (!intake && this.contract.runtime === 'openclaw' && snapshot.raw === snapshot.state) {
      for (const pass of retained.openclawPasses ?? []) {
        if (pass.completed) continue;
        const started = intakePassStarted(
          pass,
          retained.records as unknown as OpenClawDispatchRecord[],
        );
        if (started.length || pass.started) pass.started = started;
        if (
          pressure &&
          retained.openclawOccurrence &&
          !sameIntakeRun(pass, retained.openclawOccurrence) &&
          started.length >= pass.allowance &&
          pass.recovery.every((id) => pass.selected.includes(id))
        ) {
          pass.completed = true;
          pass.candidates = [];
          pass.recovery = [];
          pass.selected = [];
          pass.started = [];
        }
      }
    }
    const admission =
      !intake &&
      retained.records.some((record) => {
        if (record.retirement || record.reset) return false;
        const previous = committed.records.find((entry) => entry.id === record.id);
        return !previous || (!previous.request && Boolean(record.request));
      });
    const reclaimed =
      originalBytes - dispatchStorageBytes(restore(retained, snapshot)).contentBytes;
    if (!intake && reclaimed > 0) retained.storageReclaimedBytes = reclaimed;
    const restored = restore(retained, snapshot);
    const contents = assertDispatchStorage(restored, admission);
    const raw = normalizeDispatchPickup(JSON.parse(contents)) as DispatchState<R>;
    return { raw, retained };
  }

  /** Make a local decision from the same SQLite snapshot that retains its result. */
  async checkpointObservedRecords<T>(
    baseline: DispatchState<R>,
    observe: () => Promise<{ record: R; value: T }[]>,
    apply: (live: R | undefined, unchanged: boolean, value: T) => void,
    signal?: AbortSignal,
    save?: () => Promise<void>,
  ) {
    // A transaction's save commits pending work and refreshes its in-memory baseline.
    await save?.();
    const generation = baseline.resetGeneration;
    const observed = await observe();
    if (observed.length) {
      await this.assertManagement();
      const { agentStorage, storageScope } = this.contract.persistence;
      const selected = new Map(observed.map((entry) => [entry.record.id, entry]));
      await agentStorage.updateTasks(
        storageScope,
        this.scope,
        [...selected.keys()],
        (id, row) => {
          signal?.throwIfAborted();
          const live = row as R | undefined;
          const { record, value } = selected.get(id)!;
          if (live && !this.validRecord(live)) throw new Error('dispatch-task-record-invalid');
          apply(
            live,
            !!live && isDeepStrictEqual(observationInputs(live), observationInputs(record)),
            value,
          );
          if (live && !this.validRecord(live)) throw new Error('dispatch-task-record-invalid');
        },
        { generation },
      );
    }
    await save?.();
  }

  async checkpoint<T>(
    generation: DispatchState<R>['resetGeneration'],
    change: (state: DispatchState<R>) => T,
    signal?: AbortSignal,
  ): Promise<T> {
    await this.assertManagement();
    return this.contract.persistence.checkpoint(this.scope, (stored) => {
      signal?.throwIfAborted();
      const raw = normalizeDispatchPickup(stored);
      this.validateEnvelope(raw);
      const current = this.project(raw);
      if (current.resetGeneration !== generation)
        throw new Error('notification-reset-stale-operation');
      const state = structuredClone(current);
      const result = change(state);
      if (isDeepStrictEqual(current, state)) return { result };
      const saved = this.prepareSave(
        state,
        { raw, state: current },
        current,
        false,
        this.restore.bind(this),
      );
      return { state: saved.raw, result };
    });
  }

  /** external work runs unlocked; each save commits only checked changes to fresh state. */
  async transaction<T>(
    run: (state: DispatchState<R>, save: () => Promise<void>, signal: AbortSignal) => Promise<T>,
    options: {
      signal?: AbortSignal;
      taskId?: string;
      lifecycleId?: string;
      reconcile?: (
        before: DispatchState<R>,
        proposed: DispatchState<R>,
        current: DispatchState<R>,
      ) => void;
      validate?: (before: DispatchState<R>, after: DispatchState<R>) => void;
    } = {},
  ): Promise<T> {
    const signal = options.signal ?? new AbortController().signal;
    signal.throwIfAborted();
    await this.assertManagement();
    const state = options.taskId
      ? await this.readOwnerSnapshot({ id: options.taskId })
      : this.project(await this.readEnvelope(options.lifecycleId));
    signal.throwIfAborted();
    let before = structuredClone(state);
    return run(
      state,
      async () => {
        signal.throwIfAborted();
        await this.assertManagement();
        const checkpoint = async (
          change: (stored: unknown) => { state?: DispatchState<R>; result: DispatchState<R> },
        ) => {
          if (!options.taskId)
            return this.contract.persistence.checkpoint(this.scope, change, options.lifecycleId);
          const { agentStorage, storageScope } = this.contract.persistence;
          let result: DispatchState<R> | undefined;
          await agentStorage.updateTasks(
            storageScope,
            this.scope,
            [options.taskId],
            (id, value) => {
              const live = value as R | undefined;
              if (!live) throw new DispatchSnapshotConflict(before, { records: [] }, id);
              const current = { ...before, records: [structuredClone(live)] };
              const changed = change(current);
              result = changed.result;
              if (!changed.state) return;
              const [next] = changed.state.records;
              if (
                !next ||
                changed.state.records.length !== 1 ||
                !isDeepStrictEqual(
                  { ...changed.state, records: [] },
                  { ...current, records: [] },
                ) ||
                next.id !== id ||
                next.threadId !== live.threadId ||
                next.issueKey !== live.issueKey ||
                next.intakeId !== live.intakeId ||
                !isDeepStrictEqual(next.request, live.request)
              )
                throw new Error('dispatch-task-isolation-required');
              for (const key of Object.keys(live))
                if (!Object.hasOwn(next, key)) delete live[key as keyof R];
              Object.assign(live, next);
            },
            { generation: before.resetGeneration, threadId: before.records[0]?.threadId },
          );
          return result!;
        };
        const committed = await checkpoint((stored) => {
          const raw = normalizeDispatchPickup(stored);
          this.validateEnvelope(raw);
          const current = this.project(raw);
          signal.throwIfAborted();
          if (before.resetGeneration !== current.resetGeneration)
            throw new Error('notification-reset-stale-operation');
          for (const record of state.records) {
            const previous = before.records.find((entry) => entry.id === record.id);
            const fresh = current.records.find((entry) => entry.id === record.id);
            if (!previous || isDeepStrictEqual(previous, record)) continue;
            if (
              !fresh ||
              [
                'reset',
                'retirement',
                'supersededBy',
                'feedbackReactivation',
                'intakeId',
                'manualIssue',
                'reviewAdmission',
                'reviewInput',
                'reviewObservation',
                'reviewWaitingNotice',
                'handoff',
                'manifestDigest',
                'request',
                'assessment',
                'threadId',
                'worktree',
                'effective',
              ].some((key) => !isDeepStrictEqual(previous[key as keyof R], fresh[key as keyof R]))
            )
              throw new DispatchSnapshotConflict(before, current, record.id);
          }
          options.reconcile?.(before, state, current);
          let merged: DispatchState<R>;
          try {
            merged = mergeStateSnapshot(before, state, current) as DispatchState<R>;
          } catch (error) {
            if (error instanceof Error && error.message === stateSnapshotConflictCode)
              throw new DispatchSnapshotConflict(before, current);
            throw error;
          }
          options.validate?.(current, merged);
          if (isDeepStrictEqual(current, merged)) return { result: current };
          const saved = this.prepareSave(
            merged,
            { raw, state: current },
            current,
            false,
            this.restore.bind(this),
          );
          return { state: saved.raw, result: this.project(saved.raw) };
        });
        refreshStateSnapshot(state, committed);
        before = structuredClone(committed);
      },
      signal,
    );
  }
  // Only another caller competing for the same native operation must wait.
  async scoped<T>(
    options: NonNullable<Parameters<DispatchStore<R>['transaction']>[1]> & {
      resource: string;
      wait?: boolean;
    },
    run: (state: DispatchState<R>, save: () => Promise<void>, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const { agentStorage, storageScope } = this.contract.persistence;
    return withDispatchLock(
      agentStorage.workflowLockPath('dispatch', JSON.stringify([storageScope, options.resource])),
      this.contract.runtime,
      'dispatch-commit',
      options.wait ?? true,
      options.signal,
      (guard) =>
        this.transaction(run, {
          ...options,
          signal: guard.signal,
          reconcile: (before, proposed, current) => {
            guard.assertHeld();
            options.reconcile?.(before, proposed, current);
          },
        }),
    );
  }
  async runPickup<T>(
    input: { selection?: unknown; cancel?: string },
    run: (state: DispatchState<R>, save: () => Promise<void>, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const locked = () =>
      this.scoped(
        {
          resource: 'pickup',
          reconcile: (before, _proposed, current) => {
            if (!isDeepStrictEqual(before.issuePickup, current.issuePickup))
              throw snapshotGuard('pickup-occurrence-changed');
          },
        },
        run,
      );
    if (input.selection !== undefined || input.cancel !== undefined) return locked();
    return this.transaction(
      (state, save, signal) =>
        state.issuePickup?.operations.some((op) => op.attemptedAt !== undefined && !op.receipt)
          ? locked()
          : run(state, save, signal),
      {
        reconcile: (before, _proposed, current) => {
          // Discovery must not merge its candidates over another occurrence or assignment.
          if (!isDeepStrictEqual(before.issuePickup, current.issuePickup))
            throw snapshotGuard('pickup-occurrence-changed');
        },
      },
    );
  }
  private taskEffectLock(id: string) {
    const { agentStorage, storageScope } = this.contract.persistence;
    return agentStorage.workflowLockPath(
      'dispatch',
      JSON.stringify([storageScope, 'review-submit', id]),
    );
  }

  // Serialize the attempted marker with reset/retirement. Keep only the
  // publication lease during GitHub I/O. A fence sees either no attempt
  // (and the subsequent reservation must revalidate) or a lease to drain.
  async submitReview<T>(
    id: string,
    signal: AbortSignal,
    reserve: (signal: AbortSignal) => Promise<void>,
    submit: () => Promise<T>,
  ) {
    return withDispatchLock(
      this.taskEffectLock(id),
      this.contract.runtime,
      'review-dispatch',
      true,
      signal,
      async (publication) => {
        await withDispatchLock(
          this.contract.persistence.lockPath,
          this.contract.runtime,
          'review-dispatch',
          true,
          publication.signal,
          (guard) => reserve(guard.signal),
        );
        publication.assertHeld();
        return submit();
      },
    );
  }

  /** Check the current journal under its lock before accepting new effects. */
  async reconcile(signal?: AbortSignal) {
    await this.exclusive(async () => {}, true, 'dispatch-reconcile', signal);
  }
  async exclusive<T>(
    run: (state: DispatchState<R>, save: () => Promise<void>, signal: AbortSignal) => Promise<T>,
    waitForLock = true,
    operation: Exclude<PrivateStateLockOperation, 'intake-commit'> = 'dispatch-commit',
    signal?: AbortSignal,
    lifecycleTargetId?: string,
  ): Promise<T> {
    const targetId = operation === 'assignment-lifecycle' ? lifecycleTargetId : undefined;
    const { agentStorage, lockPath } = this.contract.persistence;
    return withDispatchLock(
      targetId ? this.taskEffectLock(targetId) : lockPath,
      this.contract.runtime,
      operation,
      waitForLock,
      signal,
      async (guard) => {
        // Reset owns the reset lease before inspecting task leases. Lifecycle
        // owns the task lease before checking reset, so neither can miss the other.
        if (targetId)
          await assertWorkflowIdle(agentStorage.workflowLockPath('notification-reset', this.scope));
        return this.transaction(
          async (state, save) => {
            for (const record of state.records) {
              if (targetId) break;
              if (operation === 'notification-reset-fence') {
                await assertWorkflowIdle(this.taskEffectLock(record.id));
                continue;
              }
              const publication = record.reviewPublication;
              if (!publication?.attempted || publication.receipt || publication.rejected) continue;
              await withDispatchLock(
                this.taskEffectLock(record.id),
                this.contract.runtime,
                operation,
                waitForLock,
                guard.signal,
                async () => {},
              );
            }
            return run(
              state,
              async () => {
                guard.assertHeld();
                await save();
              },
              guard.signal,
            );
          },
          {
            signal: guard.signal,
            lifecycleId: targetId,
            reconcile: (before, proposed, current) => {
              guard.assertHeld();
              if (
                operation === 'intake-observation' &&
                !isDeepStrictEqual(before.records, proposed.records)
              )
                throw new Error('dispatch-intake-isolation-required');
              if (
                operation === 'issue-pickup-run' &&
                !isDeepStrictEqual(before.issuePickup, current.issuePickup)
              )
                throw snapshotGuard('pickup-occurrence-changed');
              const target = before.records.find((r) => r.id === lifecycleTargetId);
              if (target) {
                const owners = (state: DispatchState<R>) =>
                  state.records
                    .filter(
                      (r) =>
                        r.id === target.id ||
                        r.issueKey === target.issueKey ||
                        (target.worktree && r.worktree === target.worktree) ||
                        (target.threadId && r.threadId === target.threadId),
                    )
                    .map(dispatchOwner);
                if (!isDeepStrictEqual(owners(before), owners(current)))
                  throw new DispatchSnapshotConflict(before, current, target.id);
              }
              for (const record of before.records) {
                const desired = proposed.records.find((r) => r.id === record.id);
                if (isDeepStrictEqual(record, desired)) continue;
                const live = current.records.find((r) => r.id === record.id);
                if (!live || !isDeepStrictEqual(dispatchOwner(record), dispatchOwner(live)))
                  throw new DispatchSnapshotConflict(before, current, record.id);
              }
            },
          },
        );
      },
    );
  }
  async reset(generation: string): Promise<void> {
    const expected = (await this.read()).resetGeneration;
    await this.checkpoint(expected, (state) => {
      if (state.resetGeneration === generation) return;
      const pickup = resetIssuePickup(state.issuePickup, state.records);
      const version = state.version;
      for (const key of Object.keys(state)) delete (state as Record<string, unknown>)[key];
      Object.assign(state, {
        version,
        scope: this.scope,
        resetGeneration: generation,
        records: [],
        ...(pickup ? { issuePickup: pickup } : {}),
      });
    });
  }
}
