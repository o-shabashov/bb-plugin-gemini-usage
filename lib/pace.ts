export const FIVE_HOURS_MS = 5 * 3_600_000;
export const SEVEN_DAYS_MS = 7 * 86_400_000;
const ONE_HOUR_MS = 3_600_000;
const ONE_DAY_MS = 86_400_000;
const MIN_PROJECTION_ELAPSED = 0.03;

export type PaceWindowKind = "five-hour" | "weekly";

/**
 * 6-tier pace urgency spectrum matching Claude-Usage-Tracker (PaceStatus):
 * projects end-of-window usage from current consumption rate.
 */
export type PaceTier =
  | "comfortable" // projected < 50%
  | "onTrack"     // projected 50..75%
  | "warming"     // projected 75..90%
  | "pressing"    // projected 90..100%
  | "critical"    // projected 100..120%
  | "runaway";    // projected >= 120%

export interface WindowPaceInput {
  window: PaceWindowKind;
  usedPercent: number;
  resetsAt: string | null;
  exhausted?: boolean;
  disabled?: boolean;
  nowMs?: number;
  excludeWeekends?: boolean;
}

export interface WindowPace {
  /** Fraction of window elapsed (0..1). */
  elapsedFraction: number;
  /** Target uniform usage at the current moment (0..100%). Also the time marker position. */
  targetPercent: number;
  /** Calendar milliseconds remaining until window reset. */
  remainingMs: number;
  /** Effective remaining milliseconds used for safe-rate calculation (weekday-only when excludeWeekends). */
  effectiveRemainingMs: number;
  /** Remaining quota percent until 100% (0..100). */
  remainingPercent: number;
  /**
   * Headroom vs. uniform pace right now: targetPercent - usedPercent.
   * Positive: can still spend +X% right now without exceeding uniform pace.
   * Negative: ahead of uniform pace by |X|%.
   */
  headroomPercent: number;
  /** Projected end-of-window usage (%) at current rate, or null when < 3% elapsed. */
  projectedPercent: number | null;
  /** 6-tier urgency level, or null when < 3% elapsed (unless already exhausted). */
  tier: PaceTier | null;
  /** Safe burn rate value to land at exactly 100% at reset. */
  safeRateValue: number;
  /** Unit of safeRateValue: %/day, %/hour, or remaining % when < 1 hour left. */
  safeRateUnit: "day" | "hour" | "left";
  /** Compact human-readable safe rate label (e.g. "28%/ч", "15.2%/д", "ост. 18%"). */
  safeRateLabel: string;
  /** Estimated ms until hitting 100% at current burn rate (only when projected > 100% and not yet exhausted). */
  etaToFullMs: number | null;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function windowDurationMs(window: PaceWindowKind): number {
  return window === "five-hour" ? FIVE_HOURS_MS : SEVEN_DAYS_MS;
}

/**
 * Sum milliseconds between startMs and endMs falling on weekdays (Mon-Fri)
 * in the local calendar, walking day-by-day to stay DST-safe.
 */
export function weekdayDurationMs(startMs: number, endMs: number): number {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    return 0;
  }
  let total = 0;
  let cursor = startMs;
  while (cursor < endMs) {
    const d = new Date(cursor);
    const nextMidnight = new Date(
      d.getFullYear(),
      d.getMonth(),
      d.getDate() + 1,
      0,
      0,
      0,
      0,
    ).getTime();
    const segmentEnd = Math.min(nextMidnight > cursor ? nextMidnight : cursor + ONE_DAY_MS, endMs);
    const dow = d.getDay();
    if (dow !== 0 && dow !== 6) {
      total += segmentEnd - cursor;
    }
    cursor = segmentEnd;
  }
  return total;
}

export function classifyPaceTier(projectedPercent: number): PaceTier {
  if (projectedPercent < 50) return "comfortable";
  if (projectedPercent < 75) return "onTrack";
  if (projectedPercent < 90) return "warming";
  if (projectedPercent < 100) return "pressing";
  if (projectedPercent < 120) return "critical";
  return "runaway";
}

function formatRateNumber(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0";
  if (value >= 20) return String(Math.round(value));
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

export function formatShortDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "сейчас";
  const totalMin = Math.ceil(ms / 60_000);
  if (totalMin < 60) return `${totalMin}м`;
  const hrs = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (hrs < 24) return mins === 0 ? `${hrs}ч` : `${hrs}ч ${mins}м`;
  const days = Math.floor(hrs / 24);
  const remHrs = hrs % 24;
  return remHrs === 0 ? `${days}д` : `${days}д ${remHrs}ч`;
}

export function computeWindowPace(input: WindowPaceInput): WindowPace | null {
  if (input.disabled || !input.resetsAt) return null;
  const resetsAtMs = Date.parse(input.resetsAt);
  const nowMs = input.nowMs ?? Date.now();
  if (!Number.isFinite(resetsAtMs) || resetsAtMs <= nowMs) return null;

  const durationMs = windowDurationMs(input.window);
  const rawRemainingMs = resetsAtMs - nowMs;
  const clampedRemainingMs = Math.min(rawRemainingMs, durationMs);
  const startMs = resetsAtMs - durationMs;

  let elapsedMs = Math.max(0, durationMs - clampedRemainingMs);
  let elapsedFraction = clamp(elapsedMs / durationMs, 0, 1);
  let effectiveRemainingMs = clampedRemainingMs;

  if (input.excludeWeekends && input.window === "weekly") {
    const totalWeekdayMs = weekdayDurationMs(startMs, resetsAtMs);
    if (totalWeekdayMs > 0) {
      const elapsedWeekdayMs = weekdayDurationMs(startMs, Math.min(nowMs, resetsAtMs));
      elapsedFraction = clamp(elapsedWeekdayMs / totalWeekdayMs, 0, 1);
      elapsedMs = elapsedWeekdayMs;
      const remWeekdayMs = Math.max(0, totalWeekdayMs - elapsedWeekdayMs);
      if (remWeekdayMs > 0) {
        effectiveRemainingMs = remWeekdayMs;
      }
    }
  }

  const targetPercent = Math.round(elapsedFraction * 1000) / 10;
  const used = input.exhausted ? 100 : clamp(input.usedPercent, 0, 100);
  const remainingPercent = Math.max(0, Math.round((100 - used) * 10) / 10);
  const headroomPercent = Math.round((targetPercent - used) * 10) / 10;

  let projectedPercent: number | null = null;
  let tier: PaceTier | null = null;
  let etaToFullMs: number | null = null;

  if (elapsedFraction >= MIN_PROJECTION_ELAPSED && elapsedFraction < 1) {
    if (used <= 0) {
      projectedPercent = 0;
      tier = "comfortable";
    } else {
      const rawProjected = used / elapsedFraction;
      projectedPercent = Math.round(rawProjected);
      tier = classifyPaceTier(rawProjected);
      if (used < 100 && rawProjected > 100 && elapsedMs > 0) {
        etaToFullMs = Math.round((elapsedMs * (100 - used)) / used);
      }
    }
  } else if (input.exhausted || used >= 100) {
    tier = "runaway";
  }

  let safeRateValue = 0;
  let safeRateUnit: "day" | "hour" | "left" = "left";
  let safeRateLabel = "0%";

  if (used >= 100) {
    safeRateValue = 0;
    safeRateUnit = "left";
    safeRateLabel = "0%";
  } else if (input.window === "weekly" && effectiveRemainingMs >= ONE_DAY_MS) {
    const days = effectiveRemainingMs / ONE_DAY_MS;
    safeRateValue = Math.round((remainingPercent / days) * 10) / 10;
    safeRateUnit = "day";
    safeRateLabel = `${formatRateNumber(safeRateValue)}%/д`;
  } else if (effectiveRemainingMs >= ONE_HOUR_MS) {
    const hours = effectiveRemainingMs / ONE_HOUR_MS;
    safeRateValue = Math.round((remainingPercent / hours) * 10) / 10;
    safeRateUnit = "hour";
    safeRateLabel = `${formatRateNumber(safeRateValue)}%/ч`;
  } else {
    safeRateValue = Math.round(remainingPercent);
    safeRateUnit = "left";
    safeRateLabel = `ост. ${safeRateValue}%`;
  }

  return {
    elapsedFraction,
    targetPercent,
    remainingMs: rawRemainingMs,
    effectiveRemainingMs,
    remainingPercent,
    headroomPercent,
    projectedPercent,
    tier,
    safeRateValue,
    safeRateUnit,
    safeRateLabel,
    etaToFullMs,
  };
}

export function formatPaceHeadroom(pace: WindowPace): {
  text: string;
  ahead: boolean;
} {
  const rounded = Math.round(pace.headroomPercent);
  if (rounded >= 1) {
    return { text: `запас +${rounded}%`, ahead: false };
  }
  if (rounded <= -1) {
    return { text: `выше темпа +${Math.abs(rounded)}%`, ahead: true };
  }
  return { text: "в темпе", ahead: false };
}

export function formatPaceBudget(pace: WindowPace): string {
  if (pace.safeRateUnit === "left") {
    return pace.safeRateLabel;
  }
  return `до ${pace.safeRateLabel}`;
}

export function formatPaceTooltip(pace: WindowPace, excludeWeekends = false): string {
  const target = Math.round(pace.targetPercent);
  const headroom = Math.round(pace.headroomPercent);
  const parts: string[] = [];
  const weekendNote = excludeWeekends ? " (без вых.)" : "";

  if (headroom >= 1) {
    parts.push(
      `Прошло ${target}% окна${weekendNote}: можно дотратить ещё +${headroom}% до ровного темпа`,
    );
  } else if (headroom <= -1) {
    parts.push(
      `Прошло ${target}% окна${weekendNote}: расход опережает ровный темп на ${Math.abs(headroom)}%`,
    );
  } else {
    parts.push(`Прошло ${target}% окна${weekendNote}: расход идёт ровно по темпу`);
  }

  if (pace.remainingPercent > 0) {
    if (pace.safeRateUnit === "left") {
      parts.push(`до сброса осталось ${Math.round(pace.remainingPercent)}% квоты`);
    } else {
      parts.push(`бюджет до 100% к сбросу: ${pace.safeRateLabel}`);
    }
  }

  if (pace.projectedPercent !== null) {
    const etaNote =
      pace.etaToFullMs !== null
        ? `, лимит 100% через ~${formatShortDuration(pace.etaToFullMs)}`
        : "";
    parts.push(`прогноз к сбросу: ${pace.projectedPercent}%${etaNote}`);
  }

  return parts.join("; ");
}
