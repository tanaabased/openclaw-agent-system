import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import { stateSnapshotConflictCode } from '../../../core/merge-state-snapshot.ts';

// Report only committed differences in known fields, never field values or chat paths.
const fields = [
  'retirement',
  'reset',
  'supersededBy',
  'context',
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
  'reviewRun',
  'continuationRun',
  'issuePickup',
] as const;
// The lazy SQLite adapter and the coordinator may load separate copies of this module.
type Writers = Record<string, string>;
const key = Symbol.for('@tanaab/agent-system/dispatch-writer-context-v1');
const shared = globalThis as typeof globalThis & {
  [key]?: {
    invocation: AsyncLocalStorage<string | undefined>;
    evidence: WeakMap<object, Writers>;
    conflicts: WeakSet<object>;
  };
};
const { invocation, evidence, conflicts } = (shared[key] ??= {
  invocation: new AsyncLocalStorage<string | undefined>(),
  evidence: new WeakMap(),
  conflicts: new WeakSet(),
});
export function isDispatchSnapshotConflict(error: unknown): error is DispatchSnapshotConflict {
  return typeof error === 'object' && error !== null && conflicts.has(error);
}
export function withDispatchInvocation<T>(
  operation: string,
  run: string,
  call: string,
  work: () => T,
): T {
  const valid = [operation, run, call].every((v) => /^[\w.|:-]{1,256}$/u.test(v));
  return invocation.run(valid ? operation + ' run=' + run + ' call=' + call : undefined, work);
}
export const priorWriters = (value: object) => evidence.get(value);
export function rememberWriters<T extends object>(value: T, writers?: Writers | null) {
  if (writers) evidence.set(value, writers);
  return value;
}
export function writersFor(value: object, before?: object, header = false) {
  const result = { ...(before && evidence.get(before)) };
  const writer = invocation.getStore();
  for (const key of header ? passFields : ['inserted', ...fields]) {
    if (
      key === 'inserted'
        ? !!before
        : isDeepStrictEqual(Reflect.get(value, key), before && Reflect.get(before, key))
    )
      continue;
    if (writer) result[key] = writer;
    else delete result[key];
  }
  return Object.keys(result).length ? result : null;
}
type Snapshot = { records: { id: string }[] };
export class DispatchSnapshotConflict extends Error {
  readonly conflictReason = 'dispatch-snapshot-changed';
  readonly code = stateSnapshotConflictCode;
  readonly committedChanges: string[];
  private readonly sources: { label: string; id?: string; key: string }[] = [];
  attribute(current: Snapshot) {
    for (const { label, id, key } of this.sources) {
      const row = id ? current.records.find((entry) => entry.id === id) : current;
      const writer = row && evidence.get(row)?.[key];
      const index = this.committedChanges.indexOf(label);
      if (
        index >= 0 &&
        writer &&
        /^[\w.:-]+ run=[\w.|:-]{1,256} call=[\w.|:-]{1,256}$/u.test(writer)
      )
        this.committedChanges[index] = label + ' ← ' + writer;
    }
    return this;
  }
  constructor(before: Snapshot, current: Snapshot, recordId?: string) {
    super(stateSnapshotConflictCode);
    conflicts.add(this);
    const changes: string[] = [];
    const value = (obj: object, key: string): unknown =>
      Object.getOwnPropertyDescriptor(obj, key)?.value;
    const changed = (a: object, b: object, key: string) =>
      !isDeepStrictEqual(value(a, key), value(b, key));
    if (!recordId)
      for (const key of passFields)
        if (changed(before, current, key)) {
          changes.push(key);
          this.sources.push({ label: key, key });
        }
    const previous = new Map(before.records.map((r) => [r.id, r]));
    for (const row of current.records) {
      if (recordId && row.id !== recordId) continue;
      const prior = previous.get(row.id);
      previous.delete(row.id);
      const owner = value(row, 'reviewAdmission') ? 'review' : 'task';
      const id = /^[0-9a-f]{64}$/u.test(row.id) ? row.id.slice(0, 12) : 'unknown';
      if (!prior) {
        const label = owner + ':' + id + ':inserted';
        changes.push(label);
        this.sources.push({ label, id: row.id, key: 'inserted' });
      } else
        for (const key of fields)
          if (changed(prior, row, key)) {
            const label = owner + ':' + id + ':' + key;
            changes.push(label);
            this.sources.push({ label, id: row.id, key });
            if (changes.length >= 4) break;
          }
      if (changes.length >= 4) break;
    }
    if (recordId && previous.has(recordId)) changes.push('record-removed');
    this.committedChanges = changes.slice(0, 4);
    this.attribute(current);
  }
}
