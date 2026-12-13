interface IntakeStatus {
  active: number;
  pending?: number;
  ownedElsewhere?: number;
  retirementPending: number;
  awaitingReassignment?: number;
  queuedFeedback?: { items: number; owners: number };
  slots: number;
  capacity: { occupied: number; available: number };
}

export function counted(count: number, noun: string) {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/** Keep capacity visible even when idle; omit empty and unknown counters. */
export default function intakeFooter(status: IntakeStatus, unit: 'issue' | 'review chat') {
  const {
    active,
    pending,
    ownedElsewhere,
    retirementPending,
    awaitingReassignment,
    queuedFeedback,
    capacity,
    slots,
  } = status;
  const facts = (...values: (string | undefined | 0)[]) => values.filter(Boolean).join(' · ');
  return [
    facts(active && '**Active:** ' + counted(active, unit), pending && '**Pending:** ' + pending),
    facts(
      ownedElsewhere && '**Owned elsewhere:** ' + ownedElsewhere,
      retirementPending && '**Retirement pending:** ' + retirementPending,
      awaitingReassignment && '**Awaiting reassignment:** ' + awaitingReassignment,
    ),
    queuedFeedback?.items &&
      `**Queued feedback:** ${counted(queuedFeedback.items, 'item')} across ${counted(queuedFeedback.owners, 'issue')}`,
    facts(
      `**Slots:** ${capacity.occupied}/${slots} occupied`,
      capacity.available && `${capacity.available} available`,
    ),
  ]
    .filter(Boolean)
    .join('  \n');
}
