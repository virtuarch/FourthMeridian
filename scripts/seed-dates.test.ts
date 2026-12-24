/**
 * scripts/seed-dates.test.ts
 *
 * Pins prisma/seed-dates.ts: the dev seed's day stepping is UTC calendar
 * arithmetic and does not depend on the process timezone. Lives under
 * scripts/ because scripts/run-tests.ts does not discover prisma/.
 *
 * Regression: `npm run db:seed` failed with P2002 on SpaceSnapshot
 * (spaceId, date) in any DST-observing timezone, because the old D() stepped
 * days with the local setDate() from a UTC-midnight anchor. The legacy
 * algorithm is reproduced below to prove this test detects that failure.
 *
 * Each case sets process.env.TZ in-process (Node re-reads it on assignment)
 * and first asserts the zone actually took effect, so a silently ignored TZ
 * cannot make the test pass vacuously.
 *
 * Pure — no DB. Auto-discovered by scripts/run-tests.ts.
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  MS_PER_DAY,
  addUTCDays,
  dailyHistoryDates,
  utcDaysAgo,
  utcMidnight,
} from "../prisma/seed-dates";

const ORIGINAL_TZ = process.env.TZ;

function withTZ<T>(tz: string, fn: () => T): T {
  process.env.TZ = tz;
  try {
    return fn();
  } finally {
    if (ORIGINAL_TZ === undefined) delete process.env.TZ;
    else process.env.TZ = ORIGINAL_TZ;
  }
}

/** The pre-fix D(): UTC-midnight anchor, LOCAL day stepping. */
function legacyHistory(today: Date, length: number): Date[] {
  const anchor = new Date(today);
  anchor.setUTCHours(0, 0, 0, 0);
  return Array.from({ length }, (_, i) => {
    const d = new Date(anchor);
    d.setDate(d.getDate() - (length - 1 - i));
    return d;
  });
}

const iso = (d: Date) => d.toISOString().slice(0, 10);

// 2026 DST boundaries covered by a 365-day window ending on each anchor:
//   America/New_York  2026-03-08 (spring), 2026-11-01 (fall)
//   Europe/London     2026-03-29 (spring), 2026-10-25 (fall)
const ZONES: Array<{ tz: string; winterOffset: number; summerOffset: number; boundaries: string[] }> = [
  { tz: "America/New_York", winterOffset: 300, summerOffset: 240, boundaries: ["2026-03-08", "2026-11-01"] },
  { tz: "Europe/London", winterOffset: 0, summerOffset: -60, boundaries: ["2026-03-29", "2026-10-25"] },
];

// Anchors: just after the fall boundaries (window spans both 2026 transitions),
// a mid-day instant, and an instant a few minutes before UTC midnight.
const ANCHORS = [
  new Date("2026-12-24T00:00:00.000Z"),
  new Date("2026-11-15T15:30:00.000Z"),
  new Date("2026-12-31T23:59:00.000Z"),
];

function assertCleanWindow(dates: Date[], today: Date, label: string) {
  assert.equal(dates.length, 365, `${label}: length`);
  const days = dates.map(iso);
  assert.equal(new Set(days).size, dates.length, `${label}: dates must be unique`);
  for (const d of dates) {
    assert.equal(d.getTime() % MS_PER_DAY, 0, `${label}: ${d.toISOString()} is not a UTC midnight`);
  }
  for (let i = 1; i < dates.length; i++) {
    assert.equal(dates[i].getTime() - dates[i - 1].getTime(), MS_PER_DAY, `${label}: step ${i} is not one UTC day`);
  }
  assert.equal(days[days.length - 1], iso(today), `${label}: window ends on today's UTC day`);
}

for (const zone of ZONES) {
  test(`${zone.tz}: TZ takes effect in-process (guards the cases below)`, () => {
    withTZ(zone.tz, () => {
      assert.equal(new Date(Date.UTC(2026, 0, 15, 12)).getTimezoneOffset(), zone.winterOffset);
      assert.equal(new Date(Date.UTC(2026, 6, 15, 12)).getTimezoneOffset(), zone.summerOffset);
    });
  });

  for (const today of ANCHORS) {
    test(`${zone.tz}: 365-day seed window from ${today.toISOString()} has unique UTC-midnight dates`, () => {
      withTZ(zone.tz, () => {
        const dates = dailyHistoryDates(today, 365);
        assertCleanWindow(dates, today, zone.tz);
        const days = new Set(dates.map(iso));
        for (const b of zone.boundaries) {
          if (b <= iso(today)) assert.ok(days.has(b), `${zone.tz}: DST boundary day ${b} present`);
        }
      });
    });
  }

  test(`${zone.tz}: the legacy local-setDate stepping repeats a date (the test detects the bug)`, () => {
    withTZ(zone.tz, () => {
      const legacy = legacyHistory(ANCHORS[0], 365).map(iso);
      assert.ok(new Set(legacy).size < legacy.length, `${zone.tz}: legacy algorithm expected to collide`);
    });
  });
}

test("UTC and every other zone produce the identical window (timezone independence)", () => {
  const today = ANCHORS[0];
  const ref = withTZ("UTC", () => dailyHistoryDates(today, 365).map(iso));
  for (const tz of ["Asia/Tokyo", "America/New_York", "Europe/London", "Australia/Sydney"]) {
    assert.deepEqual(withTZ(tz, () => dailyHistoryDates(today, 365).map(iso)), ref, tz);
  }
});

test("utcMidnight / utcDaysAgo / addUTCDays: month, year and leap-day edges", () => {
  withTZ("America/New_York", () => {
    assert.equal(utcMidnight(new Date("2026-03-08T23:30:00.000Z")).toISOString(), "2026-03-08T00:00:00.000Z");
    assert.equal(utcDaysAgo(new Date("2026-03-01T05:00:00.000Z"), 1).toISOString(), "2026-02-28T00:00:00.000Z");
    assert.equal(utcDaysAgo(new Date("2028-03-01T05:00:00.000Z"), 1).toISOString(), "2028-02-29T00:00:00.000Z");
    assert.equal(utcDaysAgo(new Date("2027-01-01T00:00:00.000Z"), 1).toISOString(), "2026-12-31T00:00:00.000Z");
    assert.equal(addUTCDays(new Date("2026-03-07T00:00:00.000Z"), 2).toISOString(), "2026-03-09T00:00:00.000Z");
    assert.equal(addUTCDays(new Date("2026-10-31T10:15:00.000Z"), 2).toISOString(), "2026-11-02T10:15:00.000Z");
  });
});
