import type { GitHubNotificationIntakeClient } from '../../../channels/github/provider/work-event-types.ts';
import { githubIdentityMatches } from '../../../channels/github/provider/work-item.ts';
import type assignmentIntakePolicy from '../../automations/assignment-intake-policy.ts';
import assignmentRetirement, {
  awaitingReassignment,
  type Retirement,
} from '../retirement/assignment-retirement.ts';
import {
  cleanupConfigurationDiagnostic,
  type CleanupConfiguration,
} from '../../cleanup-configuration.ts';
import type DiscoveryBudget from '../../discovery-budget.ts';
import { inspectAdmittedIssue, inspectAssignmentRemoval } from './dispatch-assignment.ts';
import { issueKey } from './dispatch-pending.ts';
import type { SharedDispatchRecord } from './dispatch-state.ts';
import { managedPullRequest, type ManagedIssue as IntakeRecord } from '../managed-issue.ts';
import { taskAdmission, type TaskAdmission } from '../task-admission.ts';
import workflowFailure from '../workflow-failure.ts';
export interface RetirementNativeObservation {
  archived: boolean;
  idle: boolean;
  activityId?: string;
  unavailableSession?: NonNullable<Retirement['sessionUnavailableObserved']>['session'];
}
export interface RetirementCleanupResult {
  archived: boolean;
  worktreeRemoved: boolean;
  unavailableSession?: NonNullable<Retirement['sessionUnavailableObserved']>['session'];
  code?: string;
}
type MembershipReason = 'issue-closed' | 'assignment-removed' | undefined;

export function lifecycleCandidates<R extends SharedDispatchRecord>(input: {
  records: R[];
  workflow?: 'issue-assignment' | 'review-request';
  targetId?: string;
  now: number;
}) {
  return input.records
    .filter((record) => Boolean(record.reviewAdmission) === (input.workflow === 'review-request'))
    .filter((record) => !record.supersededBy && !record.reset)
    .filter((record) => !input.targetId || record.id === input.targetId)
    .filter(
      (record) =>
        input.targetId === record.id ||
        (record.lifecycleCheckedAt ?? -Infinity) + 60000 <= input.now ||
        record.retirement?.code === 'retirement-native-inventory-required' ||
        record.retirement?.archiveAttempt,
    )
    .sort(
      (a, b) =>
        (a.lifecycleCheckedAt ?? 0) - (b.lifecycleCheckedAt ?? 0) ||
        Number(Boolean(b.lifecyclePending)) - Number(Boolean(a.lifecyclePending)),
    )
    .slice(0, 12);
}

export async function observeMembership(
  input: {
    client: GitHubNotificationIntakeClient;
    policy: NonNullable<ReturnType<typeof assignmentIntakePolicy>>;
    budget?: DiscoveryBudget;
    now: number;
  },
  admission: TaskAdmission,
  target: SharedDispatchRecord,
): Promise<MembershipReason> {
  return (await readMembership(input, admission, target)).reason;
}

async function readMembership(
  input: Parameters<typeof observeMembership>[0],
  admission: TaskAdmission,
  target: SharedDispatchRecord,
) {
  const { client, policy, now } = input;
  const read = <T>(operation: string, run: () => Promise<T>) =>
    input.budget ? input.budget.read(operation, run) : run();
  input.budget?.check();
  if (
    !githubIdentityMatches(client.identity, admission.receiving) ||
    client.identity.login.toLowerCase() !== policy.username.toLowerCase()
  )
    throw new Error('dispatch-receiver-account-changed');
  const repo = await read('lifecycle-repository', () =>
    client.getRepository(admission.repository.owner.login, admission.repository.name),
  );
  input.budget?.check();
  if (
    repo.nodeId !== admission.repository.nodeId ||
    repo.databaseId !== admission.repository.databaseId
  )
    throw new Error('dispatch-repository-identity-changed');
  const item = await read('lifecycle-issue', () =>
    client.getItem(
      admission.repository.owner.login,
      admission.repository.name,
      admission.issue.number,
    ),
  );
  input.budget?.check();
  if (
    item.nodeId !== admission.issue.nodeId ||
    item.databaseId !== admission.issue.databaseId ||
    item.number !== admission.issue.number ||
    item.itemType !==
      ('origin' in admission || managedPullRequest(admission) ? 'pull-request' : 'issue')
  )
    throw new Error('dispatch-issue-identity-changed');
  if (item.state !== 'open') {
    delete target.assignmentObservation;
    return { repo, reason: 'issue-closed' as const };
  }
  // Review submission removes GitHub membership normally; only closure/archive retires it.
  if ('origin' in admission) return { repo, reason: undefined };
  const observation = await read('lifecycle-assignment', () =>
    inspectAssignmentRemoval(
      admission,
      client,
      item,
      policy.policy.issueAssignment?.allowed ?? [],
      now,
    ),
  );
  input.budget?.check();
  if (observation) target.assignmentObservation = observation;
  else delete target.assignmentObservation;
  return {
    repo,
    reason:
      observation?.code === 'assignment-removal-approved'
        ? ('assignment-removed' as const)
        : undefined,
  };
}
/** one bounded pass owns membership; native adapters own preservation and resource effects. */
export default async function reconcileAssignmentLifecycle<R extends SharedDispatchRecord>(input: {
  observed?: { record: R; apply(record: R): MembershipReason };
  records: R[];
  admitted: IntakeRecord[];
  workflow?: 'issue-assignment' | 'review-request';
  policy: NonNullable<ReturnType<typeof assignmentIntakePolicy>>;
  client: GitHubNotificationIntakeClient;
  targetId?: string;
  budget?: DiscoveryBudget;
  now: number;
  configuration: CleanupConfiguration;
  configurationDiagnostic?: string;
  readConfiguration(): Promise<CleanupConfiguration>;
  pendingStartup?(record: R): boolean;
  observe(record: R, issueClosed?: boolean): Promise<RetirementNativeObservation | undefined>;
  cleanup(
    record: R,
    intake: TaskAdmission,
    fresh: () => Promise<void>,
    shared: readonly R[],
    native: RetirementNativeObservation | undefined,
    issueClosed: boolean,
    repository: Awaited<ReturnType<GitHubNotificationIntakeClient['getRepository']>>,
  ): Promise<RetirementCleanupResult>;
  reactivate?(record: R, intake: TaskAdmission): Promise<boolean>;
  prepare?(record: R, intake: TaskAdmission): Promise<void>;
  dispose(record: R, intake: TaskAdmission): Promise<void>;
  fresh(): Promise<void>;
  save(): Promise<void>;
}) {
  const { now, client, configurationDiagnostic = cleanupConfigurationDiagnostic() } = input;
  const read = <T>(operation: string, run: () => Promise<T>) =>
    input.budget ? input.budget.read(operation, run) : run();
  const configuration = input.configuration;
  const graceMinutes = configuration.status === 'ready' ? configuration.graceMinutes : undefined;
  const latest = new Map(input.admitted.map((item) => [issueKey(item), item]));
  const selected = input.observed ? [input.observed.record] : lifecycleCandidates(input);
  for (const record of selected) {
    if (!input.observed && input.budget?.exhausted) break;
    record.lifecycleCheckedAt = now;
    delete record.lifecyclePending;
    const admitted = taskAdmission(record, input.admitted);
    if (!admitted) continue;
    try {
      const wasMissing = Boolean(record.assignmentObservation);
      const provider = () => observeMembership(input, admitted, record);
      const reason = input.observed ? input.observed.apply(record) : await provider();
      if (
        record.retirement?.reason === 'issue-closed' &&
        !record.cleanupPending &&
        !record.retirement.operatorRequest &&
        !record.retirement.archiveAttempt &&
        !record.retirement.archiveRequest &&
        !record.retirement.archivedAt &&
        !record.retirement.worktreeRemovalAttemptedAt &&
        !record.retirement.worktreeRemovedAt
      ) {
        // reopening cancels cleanup without inventing a new assignment.
        if (reason !== 'issue-closed') delete record.retirement;
        // older scans marked closure retired immediately, before the stored grace deadline.
        else if (
          record.retirement.retiredAt === record.retirement.at &&
          now < record.retirement.eligibleAt &&
          !record.retirement.childArchiveRequests &&
          !record.retirement.worktreeRemovalObserved
        )
          delete record.retirement.retiredAt;
      }
      const removal = record.retirement?.reason === 'assignment-removed';
      if (
        removal &&
        record.assignmentObservation &&
        reason !== 'assignment-removed' &&
        reason !== 'issue-closed'
      ) {
        // uncertain or completed native effects retain their receipts, never become a retry grant.
        if (
          record.retirement!.archiveAttempt ||
          record.retirement!.archiveRequest ||
          record.retirement!.archivedAt ||
          record.retirement!.worktreeRemovalAttemptedAt ||
          record.retirement!.worktreeRemovedAt
        ) {
          record.retirement!.code = 'retirement-removal-authority-unresolved';
          continue;
        }
        delete record.retirement;
      }
      if (
        reason === 'assignment-removed' &&
        removal &&
        record.retirement!.removalEventId !== record.assignmentObservation?.event?.nodeId
      ) {
        if (graceMinutes === undefined) record.retirement!.deadlinePending = true;
        else record.retirement!.eligibleAt = now + graceMinutes * 60000;
      }
      // provider closure or approved removal can stop scheduling without a native observation.
      if (reason)
        record.retirement = assignmentRetirement({
          previous: record.retirement,
          reason,
          intakeId: latest.get(record.issueKey)?.id ?? admitted.id,
          now,
          graceMinutes,
        });
      // Commit verified issue closure before native custody or cleanup can block.
      if (
        reason === 'issue-closed' &&
        !('origin' in admitted) &&
        !managedPullRequest(admitted) &&
        configuration.status === 'ready' &&
        now >= record.retirement!.eligibleAt &&
        record.retirement!.retiredAt === undefined
      ) {
        record.retirement!.retiredAt = now;
        await input.save();
      }
      if (reason === 'assignment-removed')
        record.retirement!.removalEventId = record.assignmentObservation!.event!.nodeId;
      const successor = latest.get(record.issueKey);
      const canResumeAssignment = () =>
        !reason &&
        !record.retirement?.operatorRequest &&
        !record.cleanupPending &&
        (record.retirement || record.feedbackReactivation || wasMissing) &&
        !record.assignmentObservation &&
        !record.retirement?.archivedAt &&
        !record.retirement?.archiveAttempt &&
        !record.retirement?.archiveRequest &&
        !record.retirement?.worktreeRemovalAttemptedAt &&
        !record.retirement?.worktreeRemovedAt &&
        record.retirement?.reason !== 'chat-archived' &&
        successor &&
        successor.id !== (record.retirement?.intakeId ?? record.intakeId);
      // a reassignment lifts the removal hold. dispatch still owns any uncertain creation.
      const resumeStartup =
        awaitingReassignment(record) && input.pendingStartup?.(record) && canResumeAssignment();
      let native: RetirementNativeObservation | undefined;
      try {
        if (!resumeStartup)
          native = await read('lifecycle-session', () =>
            input.observe(record, reason === 'issue-closed'),
          );
      } catch (error) {
        input.budget?.check();
        if (record.retirement)
          record.retirement.code = workflowFailure(
            error,
            'retirement-native-observation-unavailable',
          ).code;
        continue;
      }
      input.budget?.check();
      if (
        record.retirement &&
        reason !== 'issue-closed' &&
        !record.retirement.operatorRequest &&
        record.nativeInactive === false &&
        native?.idle
      ) {
        if (graceMinutes === undefined) record.retirement.deadlinePending = true;
        else record.retirement.eligibleAt = now + graceMinutes * 60000;
      }
      // an unavailable session supersedes an earlier activity observation, not proof of idleness.
      if (native?.unavailableSession) delete record.nativeInactive;
      else if (native && (record.retirement || native.archived))
        record.nativeInactive = native.idle;
      if (reason === 'issue-closed' || native?.archived) delete record.feedbackReactivation;
      if (
        successor &&
        (resumeStartup ||
          (native && !native.unavailableSession && !native.archived && canResumeAssignment()))
      ) {
        await inspectAdmittedIssue(successor, client);
        await input.fresh();
        // retain the old admission until dispatch reconciles the original request and its retry budget.
        if (!resumeStartup) record.intakeId = successor.id;
        delete record.retirement;
        delete record.feedbackReactivation;
        await input.save();
        continue;
      }
      const reactivate = async () => {
        if (
          !record.retirement?.operatorRequest &&
          !record.cleanupPending &&
          native &&
          !native.unavailableSession &&
          !native.archived &&
          reason !== 'issue-closed' &&
          record.retirement?.reason !== 'chat-archived' &&
          !record.retirement?.archivedAt &&
          !record.retirement?.archiveAttempt &&
          !record.retirement?.archiveRequest &&
          !record.retirement?.worktreeRemovalAttemptedAt &&
          !record.retirement?.worktreeRemovedAt &&
          (record.retirement || record.feedbackReactivation) &&
          input.reactivate &&
          (await input.reactivate(record, admitted))
        ) {
          await input.fresh();
          const verifiedNative = await input.observe(record);
          if (
            !verifiedNative ||
            verifiedNative.unavailableSession ||
            verifiedNative.archived ||
            (await provider()) === 'issue-closed'
          )
            throw new Error('retirement-observation-changed');
          delete record.retirement;
          return true;
        }
        return false;
      };
      if (await reactivate()) continue;
      // open removal is dormant membership, including old pending effects; only closure resumes cleanup.
      if (awaitingReassignment(record)) continue;
      record.retirement = assignmentRetirement({
        previous: record.retirement,
        reason:
          reason !== 'issue-closed' &&
          native?.archived &&
          record.retirement?.reason !== 'assignment-removed'
            ? 'chat-archived'
            : reason,
        intakeId: successor?.id ?? admitted.id,
        now,
        graceMinutes,
        activityId: reason === 'issue-closed' ? undefined : native?.activityId,
      });
      if (!record.retirement) continue;
      if (native?.unavailableSession)
        record.retirement.sessionUnavailableObserved = {
          at: now,
          session: native.unavailableSession,
        };
      delete record.retirement.code;
      // reopening cancels closure-driven reclamation, but is not itself a fresh assignment.
      if (
        !record.retirement.operatorRequest &&
        !reason &&
        !native?.archived &&
        record.retirement.reason === 'issue-closed'
      ) {
        record.retirement.code = 'retirement-awaiting-reactivation';
        continue;
      }
      if (
        !record.retirement.operatorRequest &&
        !reason &&
        record.retirement.reason === 'assignment-removed'
      ) {
        record.retirement.code = 'retirement-awaiting-reactivation';
        continue;
      }
      if (configuration.status === 'blocked' && !record.retirement.operatorRequest) {
        record.retirement.code = configuration.code;
        record.retirement.diagnostic = configurationDiagnostic;
        continue;
      }
      delete record.retirement.diagnostic;
      if (native?.unavailableSession && native.unavailableSession !== 'not-found') {
        record.retirement.code = 'retirement-native-' + native.unavailableSession;
        continue;
      }
      if (
        record.retirement.retiredAt !== undefined &&
        record.request &&
        !native?.idle &&
        !native?.unavailableSession
      ) {
        record.retirement.code = 'retirement-native-work-unresolved';
        continue;
      }
      if (now < record.retirement.eligibleAt) continue;
      if (record.retirement.retiredAt === undefined || !record.cleanupPending)
        await input.prepare?.(record, admitted);
      if (record.request && !native?.idle && !native?.unavailableSession) {
        record.retirement.code = 'retirement-native-work-unresolved';
        continue;
      }
      const shared = input.records.filter(
        (other) => other.id !== record.id && record.worktree && other.worktree === record.worktree,
      );
      if (shared.length) throw new Error('retirement-worktree-shared');
      const fresh = async () => {
        await input.fresh();
        const current = await input.readConfiguration();
        if (current.status === 'blocked' && !record.retirement!.operatorRequest) {
          record.retirement!.diagnostic = configurationDiagnostic;
          throw new Error(current.code);
        }
        if (
          !record.retirement!.operatorRequest &&
          current.status === 'ready' &&
          configuration.status === 'ready' &&
          current.digest !== configuration.digest
        )
          throw new Error('retirement-configuration-changed');
        if (await reactivate()) throw new Error('retirement-reactivated');
        const eventId = record.retirement?.removalEventId;
        const { reason: currentReason, repo } = await readMembership(input, admitted, record);
        const currentNative = await input.observe(record, currentReason === 'issue-closed');
        if (
          (reason === 'issue-closed' && currentReason !== 'issue-closed') ||
          (record.retirement?.reason === 'assignment-removed' &&
            (currentReason !== 'assignment-removed' ||
              eventId !== record.assignmentObservation?.event?.nodeId)) ||
          (!currentReason && !currentNative?.archived && !record.retirement?.operatorRequest) ||
          (record.request && !currentNative?.idle && !currentNative?.unavailableSession) ||
          currentNative?.unavailableSession !== native?.unavailableSession ||
          (currentReason !== 'issue-closed' && currentNative?.activityId !== native?.activityId)
        )
          throw new Error('retirement-observation-changed');
        return repo;
      };
      const repository = await fresh();
      const result = await input.cleanup(
        record,
        admitted,
        async () => {
          await fresh();
        },
        shared,
        native,
        reason === 'issue-closed',
        repository,
      );
      if (result.archived) record.retirement.archivedAt ??= now;
      if (result.worktreeRemoved) record.retirement.worktreeRemovedAt ??= now;
      if (result.code) record.retirement.code = result.code;
      if (
        (result.archived || result.unavailableSession === 'not-found') &&
        result.worktreeRemoved &&
        !result.code
      ) {
        await input.dispose(record, admitted);
      }
    } catch (error) {
      if (input.budget?.exhausted) {
        record.lifecyclePending = true;
        break;
      }
      if (record.retirement)
        record.retirement.code = workflowFailure(error, 'retirement-check-unavailable').code;
    } finally {
      await input.save();
    }
  }
}
