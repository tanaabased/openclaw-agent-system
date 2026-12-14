import type { ResolvedAutomation } from '../../manifest/automation-schema.ts';

// only substitute reviewed card copy in a freshly generated declaration. never
// strip arbitrary text from a native prompt or relax native-to-ledger equality.
export const codexReviewCard = {
  current:
    'Return one quoted intake card in the final heartbeat, not a card per operation. Combine this run’s returned bullets under one 🔎 REVIEW REQUESTS CHECKED heading with counts for started, resumed and waiting. Keep each verified Review and Review resumed link once, replace earlier waits for that PR, then list remaining Review pending rows. Preserve scan obstacles and their details under a single ⚠️ heading when present. Use only the latest compact status footer; omit an empty result after activity.',
  previous:
    'Use the returned intake cards in the final heartbeat. Keep scan obstacles and verified starts or resumes from this run; omit an empty card after other outcomes.',
};

export const openclawReviewCard = {
  current:
    'Return one consolidated intake card. Each updated presentation replaces the previous one for this run. Copy only the last presentation, including any attached debug detail. On Run Now, show the terminal result even when empty or waiting. A normal unchanged scheduled check stays quiet at the condition gate. Never replace reported activity or a partial scan with an empty card.',
  previous:
    'Show each returned intake presentation once, including scan obstacles and verified chat creation or resumption. On Run Now, show the terminal result even when empty or waiting. A normal unchanged scheduled check stays quiet at the condition gate. Preserve a partial scan, obstacle or start when next returns unchanged and omit the subsequent empty card.',
};

export const codexAssignmentCard = {
  current:
    'Return one final heartbeat, including nothing-new checks; never append separate cards or assessment commentary.',
  previous:
    'Use one final heartbeat, including nothing-new checks; never append separate cards or assessment commentary.',
};

export const openclawAssignmentCard = {
  current: 'reproduce the discovery progress card',
  previous: 'reproduce its presentation card',
};

export const pickupCard = {
  current:
    'Never recreate cards, add commentary or announce intermediate selection/discovery/material output.',
  previous:
    'Never reconstruct cards, add commentary or announce intermediate selection/discovery/material output.',
};

export function previousCardPrompt(job: ResolvedAutomation, runtime: 'codex' | 'openclaw') {
  // both declaration builders reserve these IDs before expanding manifest jobs.
  if (job.payload.kind !== 'prompt' || !job.runtimes.includes(runtime)) return;
  if (job.origin !== 'builtin' && !(runtime === 'codex' && job.id === 'github-issue-assignment'))
    return;
  const card =
    job.id === 'github-review-request'
      ? runtime === 'codex'
        ? codexReviewCard
        : openclawReviewCard
      : job.id === 'github-issue-assignment'
        ? runtime === 'codex'
          ? codexAssignmentCard
          : openclawAssignmentCard
        : job.id === 'github-issue-pickup'
          ? pickupCard
          : undefined;
  if (card && job.payload.prompt.includes(card.current))
    return job.payload.prompt.replace(card.current, card.previous);
}
