import { dispatchOwner } from './tasks/dispatch/dispatch-state.ts';
import { isDeepStrictEqual } from 'node:util';

import { snapshotGuard } from '../core/merge-state-snapshot.ts';
import codexCapacity, { codexItemOccupied } from './tasks/dispatch/codex-capacity.ts';
import type { DispatchState } from './tasks/dispatch/codex-dispatch-state.ts';

/** reject competing effect/authority changes, checking capacity and branch ownership at commit. */
export default function codexCommit(
  limit?: number,
  ownerId?: string,
  operation?: 'delivery' | 'continuation' | 'dispatch' | 'review' | 'feedback',
) {
  // Task-local effects do not own intake counters or native activity observations.
  const effectState = (record: DispatchState['records'][number] | undefined) => {
    if (operation === undefined || !record) return record;
    if (operation === 'review') return dispatchOwner(record);
    if (operation === 'dispatch' || operation === 'feedback')
      return [
        dispatchOwner(record),
        record.issueMode,
        record.progression,
        record.implementationDecision,
        record.nativeWork,
        record.delivery?.binding,
        record.pullRequestLink,
      ];
    const effect = { ...record };
    delete effect.capacityObservation;
    delete effect.nativeInactive;
    delete effect.lifecycleCheckedAt;
    delete effect.intakeReportedAt;
    return effect;
  };
  return {
    reconcile(before: DispatchState, proposed: DispatchState, current: DispatchState) {
      const conflict = (snapshotConflict: 'occurrence' | 'owner') => {
        throw Object.assign(
          snapshotGuard(
            snapshotConflict === 'owner' ? 'codex-owner-changed' : 'codex-occurrence-changed',
          ),
          {
            snapshotConflict,
          },
        );
      };
      for (const key of ['run', 'reviewRun', 'continuationRun'] as const) {
        if (
          (operation === undefined || !isDeepStrictEqual(before[key], proposed[key])) &&
          !isDeepStrictEqual(before[key], current[key])
        )
          conflict('occurrence');
      }
      for (const previous of before.records) {
        const desired = proposed.records.find((r) => r.id === previous.id);
        if (
          (previous.id === ownerId || !isDeepStrictEqual(previous, desired)) &&
          !isDeepStrictEqual(
            effectState(previous),
            effectState(current.records.find((r) => r.id === previous.id)),
          )
        )
          conflict('owner');
        // Identical idle observations release one slot, not two reservations.
        // Leave attempted effects subject to the normal insertion conflict.
        if (
          (operation === 'review' || operation === 'dispatch') &&
          desired?.nativeInactive === true &&
          previous.nativeInactive !== true &&
          current.records.find((r) => r.id === previous.id)?.nativeInactive === true
        ) {
          if (previous.nativeInactive === undefined) delete desired.nativeInactive;
          else desired.nativeInactive = previous.nativeInactive;
        }
      }
    },
    validate(before: DispatchState, after: DispatchState) {
      const reserved = after.records.some(
        (record) =>
          codexItemOccupied(record) &&
          !before.records.some(
            (previous) => previous.id === record.id && codexItemOccupied(previous),
          ),
      );
      if (
        limit !== undefined &&
        reserved &&
        codexCapacity(after, limit, after.issuePickup).occupied > limit
      )
        throw new Error('dispatch-at-capacity');
      for (const record of after.records) {
        const previous = before.records.find((r) => r.id === record.id);
        if (
          isDeepStrictEqual(previous?.issueBranch, record.issueBranch) &&
          isDeepStrictEqual(previous?.delivery?.binding, record.delivery?.binding) &&
          previous?.delivery?.localBranch === record.delivery?.localBranch
        )
          continue;
        const branch =
          record.issueBranch?.name ??
          record.delivery?.localBranch ??
          record.delivery?.binding.branch;
        if (
          branch &&
          after.records.some(
            (other) =>
              other.id !== record.id &&
              other.project?.commonDir === record.project?.commonDir &&
              (other.issueBranch?.name === branch ||
                (other.delivery?.localBranch ?? other.delivery?.binding.branch) === branch),
          )
        )
          throw new Error('codex-branch-owner-mismatch');
      }
    },
  };
}
