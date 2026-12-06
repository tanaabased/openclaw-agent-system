import type { SharedDispatchRecord } from './dispatch-state.ts';
import type { DispatchRecord } from './codex-dispatch-state.ts';

/** Report and polling timestamps can advance without a change of custody. */
export default function withoutDispatchObservationTimes<
  R extends Partial<SharedDispatchRecord> & {
    capacityObservation?: DispatchRecord['capacityObservation'];
  },
>(record: R) {
  const { capacityObservation, retirement } = record;
  return {
    ...record,
    intakeReportedAt: undefined,
    lifecycleCheckedAt: undefined,
    capacityObservation: capacityObservation && { ...capacityObservation, at: undefined },
    retirement: retirement && { ...retirement, cleanupReportedAt: undefined },
  };
}
