import { assignmentClaimKey } from './assignment-claim.ts';
import assignmentClaimSource from './assignment-claim-source.ts';
import type { AssignmentClaimState } from './assignment-claim-store.ts';
import type {
  IntakeObservation,
  IntakeRecord,
} from '../../../channels/github/intake/record-store.ts';
import { automationHash } from '../../automation-hash.ts';
import type { SharedDispatchRecord } from './dispatch-state.ts';
import type { ManagedIssue } from '../managed-issue.ts';
export function issueKey(
  record: Pick<IntakeRecord, 'scope' | 'receiving' | 'repository' | 'issue'>,
) {
  return automationHash([
    record.scope,
    record.receiving.nodeId,
    record.repository.nodeId,
    record.issue.nodeId,
  ]);
}
/** count and select the same pending issues, not their historical assignment events. */
export default function pendingDispatchAssignments<R extends SharedDispatchRecord>(
  state: {
    records: R[];
    isolatedRecords?: Array<{ issueKey: string }>;
  },
  intake: {
    records: ManagedIssue[];
    observedAssignments?: IntakeObservation[];
  },
  history = Map.groupBy(state.records, (record) => record.issueKey),
) {
  const latest = new Map<string, IntakeRecord>();
  for (const item of intake.records) if (item.assignment) latest.set(issueKey(item), item);
  if (!latest.size) return [];
  const owners = new Map(state.records.map((record) => [record.id, record]));
  const isolated = new Set(state.isolatedRecords?.map((record) => record.issueKey));
  const observations = new Map<string, IntakeObservation>();
  const cutoffs = new Map<string, number>();
  for (const entry of intake.observedAssignments ?? []) {
    if (!observations.has(entry.id)) observations.set(entry.id, entry);
    if (entry.consumedThrough !== undefined) {
      const key = issueKey(entry);
      cutoffs.set(key, Math.max(cutoffs.get(key) ?? -1, entry.consumedThrough));
    }
  }
  return [...latest].flatMap(([key, item]) => {
    if (isolated.has(key)) return [];
    const cutoff = cutoffs.get(key);
    if (cutoff !== undefined && Date.parse(item.assignment.createdAt) <= cutoff) return [];
    const consumed = observations.get(item.id)?.consumedBy;
    if (consumed) {
      const owner = owners.get(consumed);
      return owner?.intakeId === item.id &&
        !owner.retirement &&
        !owner.reset &&
        !owner.supersededBy &&
        !owner.handoff &&
        !owner.effective
        ? [{ intake: item, record: owner }]
        : [];
    }
    const matching = (history.get(key) ?? []).filter(
      (record) =>
        !record.manualIssue ||
        record.intakeId === item.id ||
        record.retirement ||
        record.reset ||
        (record.manualIssue && !record.manualIssue.assignmentAttempt?.event),
    );
    const previous = matching.findLast((record) => !record.manualIssue?.fresh) ?? matching.at(-1);
    if (previous?.manualIssue && !previous.retirement && !previous.reset) return [];
    if (previous?.retirement) {
      return previous.retirement.reason === 'chat-archived' &&
        previous.nativeInactive &&
        item.id !== previous.retirement.intakeId
        ? [{ intake: item, record: undefined }]
        : [];
    }
    const retiredAt =
      previous?.retirement?.operatorRequest?.at ?? previous?.retirement?.at ?? previous?.reset?.at;
    if (previous && retiredAt !== undefined) {
      return item.id !== previous.intakeId &&
        (item.assignment ? Date.parse(item.assignment.createdAt) : item.admittedAt) > retiredAt
        ? [{ intake: item, record: undefined }]
        : [];
    }
    return previous?.handoff || previous?.effective ? [] : [{ intake: item, record: previous }];
  });
}

export function countOwnedElsewhere(
  waiting: Array<{ intake: IntakeRecord; record?: SharedDispatchRecord }>,
  claims?: AssignmentClaimState,
) {
  return waiting.filter(({ intake: item, record }) => {
    if (!claims || record?.blocker) return false;
    const claim = claims.claims[assignmentClaimKey(assignmentClaimSource(item))];
    return (
      claim?.instanceId === claims.instanceId &&
      claim.winnerId &&
      (!claim.attempted || claim.cleaned || claim.cleanupPending)
    );
  }).length;
}
