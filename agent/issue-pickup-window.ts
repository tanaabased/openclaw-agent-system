import cronOccurrences from './automations/cron-occurrences.ts';
import { automationHash } from './automation-hash.ts';
import type { AutomationSchedule } from '../manifest/automation-schedule.ts';

const minute = 60000;

/** evaluate eligibility only; native schedulers still own invocation and activation. */
export default function issuePickupWindow(input: {
  schedule: AutomationSchedule;
  windowMinutes: number;
  anchor: number;
  timezone: string;
  now: number;
}) {
  const { schedule, anchor, now } = input;
  const duration = input.windowMinutes * minute;
  if (![anchor, now, duration].every(Number.isSafeInteger) || duration <= 0 || now < anchor) return;
  if (schedule.kind !== 'cron') return;
  const [opensAt] = cronOccurrences(schedule, now - duration + 1, now, input.timezone);
  if (opensAt === undefined) return;
  return {
    id: automationHash({ anchor, opensAt, schedule, timezone: input.timezone }),
    opensAt,
    closesAt: opensAt + duration,
  };
}
