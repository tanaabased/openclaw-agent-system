import { isDeepStrictEqual } from 'node:util';
import { stateSnapshotConflictCode } from '../../../core/merge-state-snapshot.ts';

// Report only committed differences in known fields, never field values or chat paths.
const fields = [
  'retirement',
  'reset',
  'supersededBy',
  'reviewObservation',
  'reviewInput',
  'reviewAdmission',
  'reviewPublication',
  'reviewWaitingNotice',
  'nativeInactive',
  'request',
  'assessment',
  'work',
  'feedback',
  'delivery',
  'handoff',
  'threadId',
  'worktree',
  'manifestDigest',
  'effective',
  'intakeId',
  'manualIssue',
  'feedbackReactivation',
  'lifecycleCheckedAt',
  'sessionCreation',
] as const;
const passFields = [
  'openclawOccurrence',
  'openclawPasses',
  'discoveryRun',
  'discoveryRevision',
  'discoveryProgress',
  'intakeReport',
  'run',
  'continuationRun',
  'issuePickup',
] as const;
type Snapshot = { records: { id: string }[] };
export class DispatchSnapshotConflict extends Error {
  readonly code = stateSnapshotConflictCode;
  readonly committedChanges: string[];
  constructor(before: Snapshot, current: Snapshot, recordId?: string) {
    super(stateSnapshotConflictCode);
    const changes: string[] = [];
    const value = (obj: object, key: string): unknown =>
      Object.getOwnPropertyDescriptor(obj, key)?.value;
    const changed = (a: object, b: object, key: string) =>
      !isDeepStrictEqual(value(a, key), value(b, key));
    if (!recordId)
      for (const key of passFields) if (changed(before, current, key)) changes.push(key);
    const previous = new Map(before.records.map((r) => [r.id, r]));
    for (const row of current.records) {
      if (recordId && row.id !== recordId) continue;
      const prior = previous.get(row.id);
      previous.delete(row.id);
      const owner = value(row, 'reviewAdmission') ? 'review' : 'task';
      const id = /^[0-9a-f]{64}$/u.test(row.id) ? row.id.slice(0, 12) : 'unknown';
      if (!prior) changes.push(owner + ':' + id + ':inserted');
      else
        for (const key of fields)
          if (changed(prior, row, key)) {
            changes.push(owner + ':' + id + ':' + key);
            if (changes.length >= 4) break;
          }
      if (changes.length >= 4) break;
    }
    if (recordId && previous.has(recordId)) changes.push('record-removed');
    this.committedChanges = changes.slice(0, 4);
  }
}
