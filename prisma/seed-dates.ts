/**
 * prisma/seed-dates.ts
 *
 * Day arithmetic for the dev seed, on the UTC calendar only.
 *
 * Every seeded calendar date (SpaceSnapshot.date, transaction dates, …) is a
 * UTC midnight. The seed used to anchor TODAY at UTC midnight but step days
 * with the LOCAL `setDate()/getDate()`. In a DST-observing timezone that keeps
 * the local wall-clock time across the transition, so the UTC instant moves by
 * an hour and two consecutive steps land on the same UTC day (America/New_York
 * 2026-03-08, Europe/London 2026-03-29). That repeated date violated
 * SpaceSnapshot @@unique([spaceId, date]) and failed `npm run db:seed` on any
 * machine outside UTC (CI runs in UTC, so it never saw it).
 *
 * These helpers use Date.UTC arithmetic only, so the result is independent of
 * the process timezone. Pure: no Prisma, no I/O. Pinned by
 * scripts/seed-dates.test.ts (which runs them under several TZ values).
 */

export const MS_PER_DAY = 86_400_000;

/** UTC midnight of the UTC calendar day containing `now`. */
export function utcMidnight(now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/**
 * `base` shifted by `days` UTC calendar days (negative = earlier). The time of
 * day is preserved in UTC, so a UTC-midnight input stays a UTC midnight.
 */
export function addUTCDays(base: Date, days: number): Date {
  return new Date(
    Date.UTC(
      base.getUTCFullYear(),
      base.getUTCMonth(),
      base.getUTCDate() + days,
      base.getUTCHours(),
      base.getUTCMinutes(),
      base.getUTCSeconds(),
      base.getUTCMilliseconds(),
    ),
  );
}

/** UTC midnight `n` days before `today` (whose UTC day is the anchor). */
export function utcDaysAgo(today: Date, n: number): Date {
  return addUTCDays(utcMidnight(today), -n);
}

/**
 * The seed's daily history window: `length` consecutive UTC midnights, oldest
 * first, ending on `today`'s UTC day (the shape buildHistory() and friends use).
 */
export function dailyHistoryDates(today: Date, length: number): Date[] {
  return Array.from({ length }, (_, i) => utcDaysAgo(today, length - 1 - i));
}
