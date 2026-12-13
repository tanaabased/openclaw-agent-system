import { dispatchAdmission, managedTargetUrl, type ManagedIssue } from './managed-issue.ts';
import type { SharedDispatchRecord } from './dispatch/dispatch-state.ts';
import type { ReviewAdmission } from './review/review-admission.ts';

export type TaskAdmission = ManagedIssue | ReviewAdmission;

export function isIssueTask(record: Pick<SharedDispatchRecord, 'reviewAdmission'>) {
  return !record.reviewAdmission;
}

/** Select only tasks with their original issue admission, including operator-started PR work. */
export function hasIssueTarget(issues: readonly ManagedIssue[]) {
  const admitted = new Set(issues.map((issue) => issue.id));
  return (record: SharedDispatchRecord) =>
    isIssueTask(record) &&
    Boolean(record.manualIssue || (record.intakeId && admitted.has(record.intakeId)));
}

export function missingIssueRecoveryTargets(
  records: SharedDispatchRecord[],
  issues: readonly ManagedIssue[],
) {
  const resolved = hasIssueTarget(issues);
  return records
    .filter(
      (record) =>
        record.request &&
        record.intakeId &&
        !record.retirement &&
        !record.reset &&
        !record.supersededBy &&
        !record.handoff &&
        !resolved(record),
    )
    .map((record) => ({ id: record.id, code: 'dispatch-recovery-target-missing' }));
}

/** shared conversation/resource consumers preserve the actual origin; never invent an assignment. */
export function taskAdmission(record: SharedDispatchRecord, issues: readonly ManagedIssue[]) {
  return record.reviewAdmission ?? dispatchAdmission(record, issues);
}

export function taskTarget(admission: TaskAdmission) {
  return 'origin' in admission
    ? `https://github.com/${admission.repository.owner.login}/${admission.repository.name}/pull/${admission.issue.number}`
    : managedTargetUrl(admission);
}
