import assert from "node:assert/strict";
import test from "node:test";
import {
  FIVE_HOURS_MS,
  SEVEN_DAYS_MS,
  classifyPaceTier,
  computeWindowPace,
  formatPaceBudget,
  formatPaceHeadroom,
  formatPaceTooltip,
  weekdayDurationMs,
} from "./lib/pace.ts";

test("computes 5-hour pace headroom, safe hourly budget, and comfortable tier", () => {
  const nowMs = Date.parse("2026-12-18T03:07:20.000Z");
  const resetsAt = "2026-12-18T06:29:36.000Z"; // ~3h 22m remaining (~32.6% elapsed)

  const pace = computeWindowPace({
    window: "five-hour",
    usedPercent: 6.7,
    resetsAt,
    nowMs,
  });

  assert.ok(pace);
  assert.ok(pace.targetPercent > 32 && pace.targetPercent < 33);
  assert.ok(pace.headroomPercent > 25 && pace.headroomPercent < 26.5);
  assert.equal(pace.tier, "comfortable");
  assert.equal(pace.projectedPercent, 21);
  assert.equal(pace.safeRateUnit, "hour");
  assert.equal(pace.safeRateLabel, "28%/ч");
  assert.equal(pace.etaToFullMs, null);
  assert.deepEqual(formatPaceHeadroom(pace), { text: "запас +26%", ahead: false });
  assert.equal(formatPaceBudget(pace), "до 28%/ч");
});

test("computes 7-day pace headroom and daily safe budget", () => {
  const nowMs = Date.parse("2026-12-18T03:07:20.000Z");
  const resetsAt = "2026-12-24T12:58:51.000Z"; // ~6d 9h 51m remaining (~8.4% elapsed)

  const pace = computeWindowPace({
    window: "weekly",
    usedPercent: 2.6,
    resetsAt,
    nowMs,
  });

  assert.ok(pace);
  assert.ok(pace.targetPercent > 8 && pace.targetPercent < 9);
  assert.equal(pace.tier, "comfortable");
  assert.equal(pace.safeRateUnit, "day");
  assert.equal(pace.safeRateLabel, "15.2%/д");
  assert.deepEqual(formatPaceHeadroom(pace), { text: "запас +6%", ahead: false });
  assert.equal(formatPaceBudget(pace), "до 15.2%/д");
});

test("flags over-pace usage with negative headroom, tightened budget, and ETA to 100%", () => {
  const startMs = Date.parse("2026-12-18T00:00:00.000Z");
  const resetsAt = new Date(startMs + FIVE_HOURS_MS).toISOString();
  const nowMs = startMs + 2 * 3_600_000; // 2h elapsed (40%), 3h left

  const pace = computeWindowPace({
    window: "five-hour",
    usedPercent: 70,
    resetsAt,
    nowMs,
  });

  assert.ok(pace);
  assert.equal(pace.targetPercent, 40);
  assert.equal(pace.headroomPercent, -30);
  assert.equal(pace.projectedPercent, 175);
  assert.equal(pace.tier, "runaway");
  assert.equal(pace.safeRateUnit, "hour");
  assert.equal(pace.safeRateLabel, "10%/ч");
  assert.ok(pace.etaToFullMs !== null);
  // 2h * (30 / 70) ~= 51.4m
  assert.ok(Math.abs(pace.etaToFullMs - (2 * 3_600_000 * 30) / 70) < 1000);
  assert.deepEqual(formatPaceHeadroom(pace), { text: "выше темпа +30%", ahead: true });
  assert.match(formatPaceTooltip(pace), /опережает ровный темп на 30%/);
  assert.match(formatPaceTooltip(pace), /лимит 100% через ~/);
});

test("suppresses noisy projection below 3% elapsed while keeping target marker and safe rate", () => {
  const startMs = Date.parse("2026-12-18T00:00:00.000Z");
  const resetsAt = new Date(startMs + FIVE_HOURS_MS).toISOString();
  const nowMs = startMs + 5 * 60_000; // 5m of 5h = 1.67%

  const pace = computeWindowPace({
    window: "five-hour",
    usedPercent: 2,
    resetsAt,
    nowMs,
  });

  assert.ok(pace);
  assert.equal(pace.projectedPercent, null);
  assert.equal(pace.tier, null);
  assert.equal(pace.safeRateUnit, "hour");
  assert.equal(pace.safeRateLabel, "19.9%/ч");
  assert.deepEqual(formatPaceHeadroom(pace), { text: "в темпе", ahead: false });
});

test("switches weekly safe rate from %/day to %/hour below 24h and to remaining % below 1h", () => {
  const resetsAt = "2026-12-25T12:00:00.000Z";
  const resetMs = Date.parse(resetsAt);

  const twelveHoursLeft = computeWindowPace({
    window: "weekly",
    usedPercent: 80,
    resetsAt,
    nowMs: resetMs - 12 * 3_600_000,
  });
  assert.ok(twelveHoursLeft);
  assert.equal(twelveHoursLeft.safeRateUnit, "hour");
  assert.equal(twelveHoursLeft.safeRateLabel, "1.7%/ч");

  const halfHourLeft = computeWindowPace({
    window: "five-hour",
    usedPercent: 85,
    resetsAt,
    nowMs: resetMs - 30 * 60_000,
  });
  assert.ok(halfHourLeft);
  assert.equal(halfHourLeft.safeRateUnit, "left");
  assert.equal(halfHourLeft.safeRateLabel, "ост. 15%");
  assert.equal(formatPaceBudget(halfHourLeft), "ост. 15%");
});

test("returns null for disabled, missing reset, or expired windows", () => {
  const nowMs = Date.parse("2026-12-18T10:00:00.000Z");
  assert.equal(
    computeWindowPace({ window: "five-hour", usedPercent: 10, resetsAt: null, nowMs }),
    null,
  );
  assert.equal(
    computeWindowPace({
      window: "five-hour",
      usedPercent: 10,
      resetsAt: "2026-12-18T12:00:00.000Z",
      disabled: true,
      nowMs,
    }),
    null,
  );
  assert.equal(
    computeWindowPace({
      window: "five-hour",
      usedPercent: 10,
      resetsAt: "2026-12-18T09:59:59.000Z",
      nowMs,
    }),
    null,
  );
});

test("maps all 6 PaceStatus urgency tiers accurately", () => {
  assert.equal(classifyPaceTier(0), "comfortable");
  assert.equal(classifyPaceTier(49.9), "comfortable");
  assert.equal(classifyPaceTier(50), "onTrack");
  assert.equal(classifyPaceTier(74.9), "onTrack");
  assert.equal(classifyPaceTier(75), "warming");
  assert.equal(classifyPaceTier(89.9), "warming");
  assert.equal(classifyPaceTier(90), "pressing");
  assert.equal(classifyPaceTier(99.9), "pressing");
  assert.equal(classifyPaceTier(100), "critical");
  assert.equal(classifyPaceTier(119.9), "critical");
  assert.equal(classifyPaceTier(120), "runaway");
});

test("excludeWeekends pauses weekly elapsed fraction over Saturday and Sunday", () => {
  // Local Monday 2026-12-14 00:00 -> Monday 2026-12-21 00:00 (exact 7-day cycle: 5 weekdays)
  const monStart = new Date(2026, 11, 14, 0, 0, 0, 0).getTime();
  const monEnd = monStart + SEVEN_DAYS_MS;
  const resetsAt = new Date(monEnd).toISOString();

  // Check weekdayDurationMs is 5 days
  assert.equal(weekdayDurationMs(monStart, monEnd), 5 * 86_400_000);

  // Saturday noon vs Sunday noon should have identical elapsedFraction (100% of weekdays elapsed)
  const satNoon = new Date(2026, 11, 19, 12, 0, 0, 0).getTime();
  const sunNoon = new Date(2026, 11, 20, 12, 0, 0, 0).getTime();

  const satPace = computeWindowPace({
    window: "weekly",
    usedPercent: 50,
    resetsAt,
    nowMs: satNoon,
    excludeWeekends: true,
  });
  const sunPace = computeWindowPace({
    window: "weekly",
    usedPercent: 50,
    resetsAt,
    nowMs: sunNoon,
    excludeWeekends: true,
  });
  assert.ok(satPace && sunPace);
  assert.equal(satPace.targetPercent, 100);
  assert.equal(sunPace.targetPercent, 100);

  // Midday Wednesday (2.5 of 5 weekdays = 50% elapsed, vs 2.5/7 = 35.7% calendar)
  const wedNoon = new Date(2026, 11, 16, 12, 0, 0, 0).getTime();
  const wedExcluded = computeWindowPace({
    window: "weekly",
    usedPercent: 40,
    resetsAt,
    nowMs: wedNoon,
    excludeWeekends: true,
  });
  const wedCalendar = computeWindowPace({
    window: "weekly",
    usedPercent: 40,
    resetsAt,
    nowMs: wedNoon,
    excludeWeekends: false,
  });
  assert.ok(wedExcluded && wedCalendar);
  assert.equal(wedExcluded.targetPercent, 50);
  assert.ok(wedCalendar.targetPercent > 35 && wedCalendar.targetPercent < 36.5);
  // With 2.5 weekdays left and 60% remaining -> 24%/day
  assert.equal(wedExcluded.safeRateLabel, "24%/д");
});
