import { recurringSchedule } from './workflow-policy.ts';
import duration from '../../manifest/duration.ts';
import timeOfDay from '../../manifest/time-of-day.ts';
import normalize, { type AutomationSchedule } from '../../manifest/automation-schedule.ts';

export const maximumPickupWindowMs = 86_400_000;

export interface PickupTimingInput {
  start?: string;
  window?: string;
  duration?: string;
  end?: string;
  schedule?: unknown;
  scans?: number;
}

/** Normalize the daily pickup clock, duration and scan count. */
export default function pickupTiming(value: PickupTimingInput): {
  schedule: AutomationSchedule;
  windowMinutes: number;
  scanSchedule: AutomationSchedule;
} {
  const start = timeOfDay(value.start ?? '03:00');
  const windows = [value.window, value.duration]
    .filter((v): v is string => v !== undefined)
    .map(duration);
  if (value.end !== undefined)
    windows.push(((timeOfDay(value.end) - start + 1440) % 1440 || 1440) * 60);
  if (windows.some((v) => v !== windows[0])) throw new Error('issue-pickup-timing-conflict');
  const seconds = windows[0] ?? 7200;
  const windowMinutes = seconds / 60;
  const explicit = value.schedule === undefined ? undefined : recurringSchedule(value.schedule);
  const opening = `${start % 60} ${Math.floor(start / 60)} * * *`;
  if (seconds > maximumPickupWindowMs / 1000) throw new Error('issue-pickup-schedule-precision');
  if (explicit?.kind === 'cron') {
    const { hours, minutes } = explicit.fields;
    if (
      !hours.some((hour) =>
        minutes.some((minute) => (hour * 60 + minute - start + 1440) % 1440 < windowMinutes),
      )
    )
      throw new Error('issue-pickup-schedule-unsupported');
    return {
      schedule: normalize({ cron: opening, timezone: explicit.timezone }),
      windowMinutes,
      scanSchedule: explicit,
    };
  }
  // Restart the interval at each opening, without distributing leftover minutes.
  const step = explicit?.kind === 'every' ? explicit.seconds / 60 : undefined;
  if (step !== undefined && !Number.isInteger(step))
    throw new Error('issue-pickup-schedule-precision');
  const scans = step === undefined ? (value.scans ?? 8) : Math.ceil(windowMinutes / step);
  if (
    !Number.isInteger(scans) ||
    scans < 1 ||
    (step === undefined && scans > 1 && scans > windowMinutes)
  )
    throw new Error('issue-pickup-schedule-precision');
  const times = Array.from(
    { length: scans },
    (_, index) =>
      (start + (step === undefined ? Math.floor((index * windowMinutes) / scans) : index * step)) %
      1440,
  ).sort((a, b) => a - b);
  const minutes = [...new Set(times.map((t) => t % 60))].sort((a, b) => a - b);
  const hours = [...new Set(times.map((t) => Math.floor(t / 60)))].sort((a, b) => a - b);
  const scanSchedule = normalize(`${minutes.join(',')} ${hours.join(',')} * * *`);
  if (scanSchedule.kind !== 'cron') throw new Error('issue-pickup-schedule-unsupported');
  scanSchedule.times = times;
  return {
    schedule: normalize(opening),
    windowMinutes,
    scanSchedule,
  };
}
