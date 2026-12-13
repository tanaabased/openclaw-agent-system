import type { AutomationSchedule } from '../../manifest/automation-schedule.ts';

const minute = 60_000;
const day = 86_400_000;

/** Inspect past wall-clock slots, newest first. Native schedulers own execution. */
export default function* cronOccurrences(
  schedule: Extract<AutomationSchedule, { kind: 'cron' }>,
  earliest: number,
  now: number,
  timezone?: string,
): Generator<number> {
  const format = new Intl.DateTimeFormat('en-CA', {
    timeZone: schedule.timezone ?? timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const wall = (time: number) => {
    const parts = Object.fromEntries(format.formatToParts(time).map((p) => [p.type, p.value]));
    return Date.UTC(
      +parts.year!,
      +parts.month! - 1,
      +parts.day!,
      +parts.hour!,
      +parts.minute!,
      +parts.second!,
    );
  };
  const latest = wall(now);
  const first = wall(earliest);
  const today = Math.floor(latest / day) * day;
  const f = schedule.fields;
  for (let date = today; date >= Math.floor(first / day) * day; date -= day) {
    const calendar = new Date(date);
    const monthDay = f.days.includes(calendar.getUTCDate());
    const weekDay = f.weekdays.includes(calendar.getUTCDay());
    if (
      !f.months.includes(calendar.getUTCMonth() + 1) ||
      !(f.dayWildcard || f.weekdayWildcard ? monthDay && weekDay : monthDay || weekDay)
    )
      continue;
    // sampling both sides of the date discovers offsets on either side of a clock change.
    const offsets = new Set([-2, -1, 0, 1, 2].map((n) => wall(date + n * day) - (date + n * day)));
    for (const hour of f.hours.toReversed())
      for (const mins of f.minutes.toReversed()) {
        if (schedule.times && !schedule.times.includes(hour * 60 + mins)) continue;
        const target = date + hour * 3600000 + mins * minute;
        // Across a fall-back fold the first instant of a later wall minute can already be past.
        if (offsets.size === 1 && (target > latest || target < first)) continue;
        const matches = [...offsets]
          .map((offset) => target - offset)
          .filter((time) => wall(time) === target);
        // gaps have no instant; folds always use the first instant, even after restart.
        const time = Math.min(...matches);
        if (time >= earliest && time <= now) yield time;
      }
  }
}
