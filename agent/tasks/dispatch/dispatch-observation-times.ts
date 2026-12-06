import type { SharedDispatchRecord } from './dispatch-state.ts';

/** Report and polling timestamps can advance without a change of custody. */
export default function withoutDispatchObservationTimes<R extends Partial<SharedDispatchRecord>>(
  record: R,
) {
  return { ...record, intakeReportedAt: undefined, lifecycleCheckedAt: undefined };
}
