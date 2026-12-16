import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgyUsageSnapshot } from "./agy-usage.ts";
import {
  DEFAULT_TIER_LIMITS,
  type DailyBucket,
  type PoolId,
  type PoolModelBreakdown,
  type PoolSnapshot,
  type TierId,
  type TierLimitsConfig,
  type TierSnapshot,
  type UsageSource,
} from "./contract.ts";

export const FIVE_HOURS_MS = 5 * 3600 * 1000;
export const SEVEN_DAYS_MS = 7 * 86_400 * 1000;
const HISTORY_SCAN_MS = 28 * 86_400 * 1000;
const UNKNOWN_QUOTA_FALLBACK_MS = 30 * 60_000;
const MAX_RESET_DURATION_MS = 365 * 86_400_000;
const ACCOUNT_SWITCH_GRACE_MS = 60_000;
const MAX_CACHE_FILES = 512;

export type ModelTierId = Exclude<TierId, "antigravity">;
export type QuotaWindowKind = "five-hour" | "weekly";

export interface QuotaExhaustionEvent {
  exhaustedAtMs: number;
  resetsAtMs: number;
  window: QuotaWindowKind;
  tiers: ModelTierId[];
}

interface PromptEvent {
  ts: number;
  tier: ModelTierId;
}

interface TokenEvent {
  ts: number;
  tier: ModelTierId;
  tokens: number;
}

interface SuccessEvent {
  ts: number;
  tier: ModelTierId;
}

interface CachedTranscript {
  mtimeMs: number;
  size: number;
  prompts: PromptEvent[];
  tokens: TokenEvent[];
  quotaEvents: QuotaExhaustionEvent[];
  successes: SuccessEvent[];
}

const fileCache = new Map<string, CachedTranscript>();

const TIER_META: Record<
  TierId,
  {
    title: string;
    subtitle: string;
    accent: TierSnapshot["accent"];
    limitKeys: [keyof TierLimitsConfig, keyof TierLimitsConfig, keyof TierLimitsConfig];
  }
> = {
  carbon: {
    title: "Gemini 4 Carbon",
    subtitle: "Google Reasoning",
    accent: "blue",
    limitKeys: ["carbon5h", "carbonDaily", "carbonWeekly"],
  },
  neon: {
    title: "Gemini 4 Neon",
    subtitle: "Google Flagship",
    accent: "cyan",
    limitKeys: ["neon5h", "neonDaily", "neonWeekly"],
  },
  hydrogen: {
    title: "Gemini Hydrogen",
    subtitle: "Google Thinking",
    accent: "teal",
    limitKeys: ["hydrogen5h", "hydrogenDaily", "hydrogenWeekly"],
  },
  argon: {
    title: "Gemini Argon",
    subtitle: "Google Pro",
    accent: "indigo",
    limitKeys: ["argon5h", "argonDaily", "argonWeekly"],
  },
  flash: {
    title: "Gemini Flash",
    subtitle: "Fast Tier",
    accent: "sky",
    limitKeys: ["flash5h", "flashDaily", "flashWeekly"],
  },
  claude: {
    title: "Claude Opus",
    subtitle: "Anthropic",
    accent: "amber",
    limitKeys: ["claude5h", "claudeDaily", "claudeWeekly"],
  },
  antigravity: {
    title: "Antigravity",
    subtitle: "Все агенты",
    accent: "violet",
    limitKeys: ["agy5h", "agyDaily", "agyWeekly"],
  },
};

const MODEL_TIER_ORDER: readonly ModelTierId[] = [
  "carbon",
  "neon",
  "hydrogen",
  "argon",
  "flash",
  "claude",
];

const RU_WEEKDAYS = ["Вс", "Пн", "Вт", "Ср", "Чт", "Пт", "Сб"] as const;

const MODEL_SELECTION_RE =
  /changed setting `Model Selection` from [^\n]+? to ([^.\n]+)\./gi;

const INLINE_MAX_LENGTH = 600;
const INLINE_LEADING_WARNING_RE = /^\u26a0\ufe0f?\s*/;
const QUOTA_SUBJECT_RE = /\b(?:usage\s+limit|quota|rate\s+limit)\b/i;
const QUOTA_STATE_RE =
  /\b(?:reached|exceeded|exhausted|depleted|out\s+of\s+quota|ran\s+out)\b/i;
const RESOURCE_EXHAUSTED_RE = /\bRESOURCE_EXHAUSTED\b|\bcode\s+429\b|\bHTTP\s+429\b/i;
const RESETS_IN_RE =
  /\bresets?\s+in\s+((?:\d+\s*(?:d|h|m|s)(?![a-z])(?:\s+(?=\d))?)+)(?!\s*\d)/i;
const DURATION_PART_RE = /(\d+)\s*(d|h|m|s)(?![a-z])/gi;
const FIVE_HOUR_HINT_RE = /\b5[-\s]?h(?:our|r)?s?\b/i;
const WEEKLY_HINT_RE =
  /\b(?:weekly|7[-\s]?day)\b|\bquota\s+reached\b[\s\S]*\bupgrade\s+your\s+subscription\b/i;
const MESSAGE_HEADER_RE =
  /\[Message\]\s+timestamp=([^\s]+)\s+sender=([^\s]+)/i;

const UNIT_MS: Record<string, number> = {
  d: 86_400_000,
  h: 3_600_000,
  m: 60_000,
  s: 1_000,
};

function extractSelectedModel(text: string): string | null {
  let last: string | null = null;
  MODEL_SELECTION_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MODEL_SELECTION_RE.exec(text)) !== null) {
    const value = match[1]?.trim();
    if (value) last = value;
  }
  return last;
}

function isSubWorkerModel(model: string | null): boolean {
  return model !== null && model.toLowerCase().includes("worker");
}

export function classifyModelTier(rawModel: string | null | undefined): ModelTierId {
  const lower = (rawModel ?? "").toLowerCase();
  if (lower.includes("carbon")) return "carbon";
  if (lower.includes("neon")) return "neon";
  if (lower.includes("hydrogen")) return "hydrogen";
  if (lower.includes("argon")) return "argon";
  if (lower.includes("claude") || lower.includes("opus") || lower.includes("sonnet")) {
    return "claude";
  }
  if (lower.includes("flash") || lower.includes("lite")) return "flash";
  if (lower.includes("orchestrator")) return "carbon";
  if (lower.includes("pro")) return "argon";
  return "flash";
}

function parseDurationMs(rawDuration: string | undefined): number | null {
  if (!rawDuration) return null;
  let total = 0;
  let matched = false;
  for (const [, amount, unit] of rawDuration.matchAll(DURATION_PART_RE)) {
    matched = true;
    total += Number(amount) * UNIT_MS[unit!.toLowerCase()]!;
    if (!Number.isFinite(total) || total > MAX_RESET_DURATION_MS) {
      return null;
    }
  }
  return matched && total > 0 ? Math.round(total) : null;
}

function inferExhaustedTiers(
  text: string,
  fallbackModel: string | null | undefined,
): ModelTierId[] {
  if (/\b(?:third[-\s]?party|claude|opus|sonnet|anthropic)\b/i.test(text)) {
    return ["claude"];
  }
  if (/\bcarbon\b/i.test(text)) return ["carbon"];
  if (/\bneon\b/i.test(text)) return ["neon"];
  if (/\bhydrogen\b/i.test(text)) return ["hydrogen"];
  if (/\bargon\b/i.test(text)) return ["argon"];
  if (/\bflash\b/i.test(text)) return ["flash"];
  if (fallbackModel && fallbackModel.trim().length > 0) {
    const fallbackTier = classifyModelTier(fallbackModel);
    if (/\bgemini\b/i.test(text) && fallbackTier === "claude") {
      return ["carbon", "neon"];
    }
    return [fallbackTier];
  }
  if (/\bgemini\b/i.test(text)) {
    return ["carbon", "neon"];
  }
  return [];
}

export function classifyQuotaWindow(
  text: string,
  durationMs: number | null,
): QuotaWindowKind {
  if (FIVE_HOUR_HINT_RE.test(text)) return "five-hour";
  if (durationMs !== null && durationMs > FIVE_HOURS_MS) return "weekly";
  if (WEEKLY_HINT_RE.test(text)) return "weekly";
  return "five-hour";
}

export function parseQuotaExhaustionNotice(
  rawText: string | null | undefined,
  observedAtMs: number | null,
  fallbackModel?: string | null,
  options?: { requireInlineWarning?: boolean; requireSystemSender?: boolean },
): QuotaExhaustionEvent | null {
  if (typeof rawText !== "string" || rawText.length === 0) return null;
  const trimmed = rawText.trim();
  if (trimmed.length === 0) return null;

  if (options?.requireInlineWarning) {
    if (
      trimmed.length > INLINE_MAX_LENGTH ||
      !INLINE_LEADING_WARNING_RE.test(trimmed)
    ) {
      return null;
    }
  }

  let effectiveObservedMs =
    typeof observedAtMs === "number" && Number.isFinite(observedAtMs) && observedAtMs > 0
      ? observedAtMs
      : null;

  const headerMatch = MESSAGE_HEADER_RE.exec(trimmed);
  if (options?.requireSystemSender && headerMatch) {
    const sender = (headerMatch[2] ?? "").toLowerCase();
    if (sender !== "system") {
      return null;
    }
    const msgTs = Date.parse(headerMatch[1] ?? "");
    if (Number.isFinite(msgTs) && msgTs > 0) {
      effectiveObservedMs = msgTs;
    }
  } else if (options?.requireSystemSender && !RESOURCE_EXHAUSTED_RE.test(trimmed)) {
    return null;
  }

  if (effectiveObservedMs === null) return null;

  const hasQuotaPhrase =
    QUOTA_SUBJECT_RE.test(trimmed) && QUOTA_STATE_RE.test(trimmed);
  const hasResourceExhausted =
    RESOURCE_EXHAUSTED_RE.test(trimmed) &&
    (hasQuotaPhrase || RESETS_IN_RE.test(trimmed));

  if (!hasQuotaPhrase && !hasResourceExhausted) {
    return null;
  }

  if (
    !options?.requireInlineWarning &&
    !RESOURCE_EXHAUSTED_RE.test(trimmed) &&
    !RESETS_IN_RE.test(trimmed)
  ) {
    return null;
  }

  const durationMs = parseDurationMs(RESETS_IN_RE.exec(trimmed)?.[1]);
  const effectiveDurationMs = durationMs ?? UNKNOWN_QUOTA_FALLBACK_MS;
  const resetsAtMs = Math.round(effectiveObservedMs + effectiveDurationMs);
  if (!Number.isSafeInteger(resetsAtMs) || resetsAtMs <= effectiveObservedMs) {
    return null;
  }

  const tiers = inferExhaustedTiers(trimmed, fallbackModel);
  if (tiers.length === 0) return null;

  return {
    exhaustedAtMs: effectiveObservedMs,
    resetsAtMs,
    window: classifyQuotaWindow(trimmed, durationMs),
    tiers,
  };
}

function localDateKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function parseTranscriptContent(content: string): {
  prompts: PromptEvent[];
  tokens: TokenEvent[];
  quotaEvents: QuotaExhaustionEvent[];
  successes: SuccessEvent[];
} {
  const lines = content.split(/\r?\n/);
  interface RawStep {
    kind: "input" | "planner" | "setting" | "agent_task" | "quota_error";
    ts: number | null;
    model: string | null;
    tokens: number;
    inlineWarning: boolean;
    quotaText?: string;
    requireSystemSender?: boolean;
  }
  const steps: RawStep[] = [];
  let fallbackModel: string | null = null;
  let hasAnyUserInput = false;

  for (const line of lines) {
    if (!line) continue;
    const hasUserInput = line.includes('"USER_INPUT"');
    const hasPlanner = line.includes('"PLANNER_RESPONSE"');
    const hasSystemMsg = line.includes('"SYSTEM_MESSAGE"');
    const hasErrorMsg = line.includes('"ERROR_MESSAGE"');
    const hasSetting =
      line.includes("USER_SETTINGS_CHANGE") || line.includes("Model Selection");
    if (!hasUserInput && !hasPlanner && !hasSystemMsg && !hasErrorMsg && !hasSetting) {
      continue;
    }

    let parsed: Record<string, unknown>;
    try {
      const val = JSON.parse(line);
      if (!val || typeof val !== "object" || Array.isArray(val)) continue;
      parsed = val as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = typeof parsed.type === "string" ? parsed.type : "";
    const createdRaw = typeof parsed.created_at === "string" ? parsed.created_at : null;
    const parsedMs = createdRaw ? Date.parse(createdRaw) : Number.NaN;
    const ts = Number.isFinite(parsedMs) && parsedMs > 0 ? parsedMs : null;

    if (type === "PLANNER_RESPONSE") {
      const model = typeof parsed.model === "string" && parsed.model ? parsed.model : null;
      if (model && !fallbackModel && !isSubWorkerModel(model)) fallbackModel = model;
      const input =
        typeof parsed.input_tokens === "number" && Number.isFinite(parsed.input_tokens)
          ? Math.max(0, parsed.input_tokens)
          : 0;
      const cache =
        typeof parsed.cache_read_tokens === "number" && Number.isFinite(parsed.cache_read_tokens)
          ? Math.max(0, parsed.cache_read_tokens)
          : 0;
      const output =
        typeof parsed.output_tokens === "number" && Number.isFinite(parsed.output_tokens)
          ? Math.max(0, parsed.output_tokens)
          : 0;
      const rawContent = typeof parsed.content === "string" ? parsed.content : "";
      const inlineCheck =
        rawContent.length > 0 && rawContent.length <= INLINE_MAX_LENGTH
          ? parseQuotaExhaustionNotice(rawContent, ts, model ?? fallbackModel, {
              requireInlineWarning: true,
            })
          : null;
      steps.push({
        kind: "planner",
        ts,
        model,
        tokens: input + cache + output,
        inlineWarning: inlineCheck !== null,
        ...(inlineCheck ? { quotaText: rawContent } : {}),
      });
    } else if (type === "USER_INPUT") {
      hasAnyUserInput = true;
      const rawContent = typeof parsed.content === "string" ? parsed.content : "";
      const selected = rawContent.includes("Model Selection")
        ? extractSelectedModel(rawContent)
        : null;
      if (selected && !fallbackModel) fallbackModel = selected;
      steps.push({
        kind: "input",
        ts,
        model: selected,
        tokens: 0,
        inlineWarning: false,
      });
    } else if (type === "SYSTEM_MESSAGE") {
      const rawContent = typeof parsed.content === "string" ? parsed.content : "";
      if (
        rawContent.includes("RESOURCE_EXHAUSTED") ||
        rawContent.includes("429") ||
        rawContent.includes("quota") ||
        rawContent.includes("usage limit")
      ) {
        steps.push({
          kind: "quota_error",
          ts,
          model: null,
          tokens: 0,
          inlineWarning: false,
          quotaText: rawContent,
          requireSystemSender: true,
        });
      }
      const headerMatch = MESSAGE_HEADER_RE.exec(rawContent);
      if (headerMatch) {
        const sender = (headerMatch[2] ?? "").toLowerCase();
        if (sender && sender !== "system") {
          steps.push({
            kind: "agent_task",
            ts,
            model: null,
            tokens: 0,
            inlineWarning: false,
          });
        }
      }
    } else if (type === "ERROR_MESSAGE") {
      const errText =
        typeof parsed.error === "string"
          ? parsed.error
          : typeof parsed.content === "string"
            ? parsed.content
            : "";
      if (errText) {
        steps.push({
          kind: "quota_error",
          ts,
          model: null,
          tokens: 0,
          inlineWarning: false,
          quotaText: errText,
          requireSystemSender: false,
        });
      }
    } else if (hasSetting) {
      const selected = extractSelectedModel(line);
      if (selected) {
        if (!fallbackModel) fallbackModel = selected;
        steps.push({
          kind: "setting",
          ts,
          model: selected,
          tokens: 0,
          inlineWarning: false,
        });
      }
    }
  }

  const prompts: PromptEvent[] = [];
  const tokens: TokenEvent[] = [];
  const quotaEvents: QuotaExhaustionEvent[] = [];
  const successes: SuccessEvent[] = [];
  let runningModel: string | null = fallbackModel;
  let firstSubagentTaskTs: number | null = null;
  let countedAnySubagentPrompt = false;

  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i]!;
    if (step.kind === "setting" && step.model) {
      runningModel = step.model;
      continue;
    }
    if (step.kind === "quota_error") {
      const ev = parseQuotaExhaustionNotice(step.quotaText, step.ts, runningModel, {
        requireSystemSender: step.requireSystemSender,
      });
      if (ev) quotaEvents.push(ev);
      continue;
    }
    if (step.kind === "agent_task") {
      if (!hasAnyUserInput && firstSubagentTaskTs === null && step.ts !== null) {
        firstSubagentTaskTs = step.ts;
      }
      continue;
    }
    if (step.kind === "planner") {
      if (step.model && !isSubWorkerModel(step.model)) runningModel = step.model;
      const tier = classifyModelTier(step.model ?? runningModel);
      if (step.inlineWarning && step.quotaText) {
        const ev = parseQuotaExhaustionNotice(
          step.quotaText,
          step.ts,
          step.model ?? runningModel,
          { requireInlineWarning: true },
        );
        if (ev) quotaEvents.push(ev);
      } else if (step.ts !== null && step.tokens > 0) {
        tokens.push({
          ts: step.ts,
          tier,
          tokens: step.tokens,
        });
        successes.push({
          ts: step.ts,
          tier,
        });
      }
      if (
        !hasAnyUserInput &&
        !countedAnySubagentPrompt &&
        !isSubWorkerModel(step.model)
      ) {
        const promptTs = firstSubagentTaskTs ?? step.ts;
        if (promptTs !== null) {
          prompts.push({ ts: promptTs, tier });
          countedAnySubagentPrompt = true;
        }
      }
      continue;
    }
    if (step.kind === "input" && step.ts !== null) {
      if (step.model) runningModel = step.model;
      let turnModel: string | null = null;
      for (let j = i + 1; j < Math.min(steps.length, i + 20); j += 1) {
        const ahead = steps[j]!;
        if (ahead.kind === "input") break;
        if (ahead.model && !isSubWorkerModel(ahead.model)) {
          turnModel = ahead.model;
          break;
        }
      }
      prompts.push({
        ts: step.ts,
        tier: classifyModelTier(turnModel ?? runningModel),
      });
    }
  }

  return { prompts, tokens, quotaEvents, successes };
}

function readCachedTranscript(
  path: string,
  mtimeMs: number,
  size: number,
): CachedTranscript | null {
  const hit = fileCache.get(path);
  if (hit && hit.mtimeMs === mtimeMs && hit.size === size) {
    return hit;
  }
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  const parsed = parseTranscriptContent(raw);
  if (fileCache.size >= MAX_CACHE_FILES) {
    const oldestKey = fileCache.keys().next().value;
    if (oldestKey !== undefined) fileCache.delete(oldestKey);
  }
  const entry: CachedTranscript = {
    mtimeMs,
    size,
    prompts: parsed.prompts,
    tokens: parsed.tokens,
    quotaEvents: parsed.quotaEvents,
    successes: parsed.successes,
  };
  fileCache.set(path, entry);
  return entry;
}

function listRecentTranscriptPaths(
  geminiRoot: string,
  cutoffMs: number,
): Array<{
  path: string;
  mtimeMs: number;
  size: number;
}> {
  if (!existsSync(geminiRoot)) return [];
  let appDirs: string[];
  try {
    appDirs = readdirSync(geminiRoot);
  } catch {
    return [];
  }
  const byConvId = new Map<string, { path: string; mtimeMs: number; size: number }>();
  for (const appName of appDirs) {
    if (appName.toLowerCase().includes("backup")) continue;
    const brainDir = join(geminiRoot, appName, "brain");
    let convDirs: string[];
    try {
      convDirs = readdirSync(brainDir);
    } catch {
      continue;
    }
    for (const convId of convDirs) {
      const transcriptPath = join(
        brainDir,
        convId,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      );
      try {
        const st = statSync(transcriptPath);
        if (!st.isFile() || st.mtimeMs < cutoffMs) continue;
        const prev = byConvId.get(convId);
        if (
          !prev ||
          st.mtimeMs > prev.mtimeMs ||
          (st.mtimeMs === prev.mtimeMs && st.size > prev.size)
        ) {
          byConvId.set(convId, { path: transcriptPath, mtimeMs: st.mtimeMs, size: st.size });
        }
      } catch {
        continue;
      }
    }
  }
  return [...byConvId.values()];
}

function pct(used: number, limit: number): number {
  if (!(limit > 0) || !(used > 0)) return 0;
  return Math.round((used / limit) * 1000) / 10;
}

export function applyQuotaExhaustionToTiers(
  tiers: TierSnapshot[],
  events: readonly QuotaExhaustionEvent[],
  nowMs: number,
  lastSuccessByTier?: ReadonlyMap<ModelTierId, number>,
): TierSnapshot[] {
  if (events.length === 0) return tiers;

  const active5h = new Map<ModelTierId, QuotaExhaustionEvent>();
  const active7d = new Map<ModelTierId, QuotaExhaustionEvent>();

  for (const ev of events) {
    if (ev.resetsAtMs <= nowMs) continue;
    if (ev.exhaustedAtMs > nowMs + ACCOUNT_SWITCH_GRACE_MS) continue;
    for (const tierId of ev.tiers) {
      const lastSuccess = lastSuccessByTier?.get(tierId) ?? null;
      if (
        lastSuccess !== null &&
        lastSuccess > ev.exhaustedAtMs + ACCOUNT_SWITCH_GRACE_MS
      ) {
        continue;
      }
      const targetMap = ev.window === "weekly" ? active7d : active5h;
      const prev = targetMap.get(tierId);
      if (
        !prev ||
        ev.exhaustedAtMs > prev.exhaustedAtMs ||
        (ev.exhaustedAtMs === prev.exhaustedAtMs && ev.resetsAtMs > prev.resetsAtMs)
      ) {
        targetMap.set(tierId, ev);
      }
    }
  }

  if (active5h.size === 0 && active7d.size === 0) return tiers;

  return tiers.map((tier) => {
    if (tier.id === "antigravity") return tier;
    const hit5h = active5h.get(tier.id);
    const hit7d = active7d.get(tier.id);
    if (!hit5h && !hit7d) return tier;

    const next = { ...tier };
    if (hit5h) {
      next.fiveHourExhausted = true;
      next.fiveHourPercent = Math.max(100, next.fiveHourPercent);
      next.fiveHourResetsAt = new Date(hit5h.resetsAtMs).toISOString();
    }
    if (hit7d) {
      next.weeklyExhausted = true;
      next.weeklyPercent = Math.max(100, next.weeklyPercent);
      next.weeklyResetsAt = new Date(hit7d.resetsAtMs).toISOString();
    }
    return next;
  });
}

function detectAccountCutoffMs(geminiRoot: string): number | null {
  const installIdPath = join(geminiRoot, "antigravity-cli", "installation_id");
  try {
    const st = statSync(installIdPath);
    if (st.isFile() && Number.isFinite(st.mtimeMs) && st.mtimeMs > 0) {
      return st.mtimeMs;
    }
  } catch {
    // No installation marker (e.g. unit tests or older setups).
  }
  return null;
}

export function computeFixedWindow(
  timestamps: readonly number[],
  durationMs: number,
  nowMs: number,
): { startMs: number; endMs: number } | null {
  if (timestamps.length === 0) return null;
  const sorted = [...timestamps].sort((a, b) => a - b);
  let windowStart: number | null = null;
  let windowEnd: number | null = null;
  for (const ts of sorted) {
    if (!Number.isFinite(ts) || ts > nowMs + 60_000) continue;
    if (windowEnd === null || ts >= windowEnd) {
      windowStart = ts;
      windowEnd = ts + durationMs;
    }
  }
  if (windowStart === null || windowEnd === null || nowMs >= windowEnd) {
    return null;
  }
  return { startMs: windowStart, endMs: windowEnd };
}

type QuotaPoolKey = PoolId;

function quotaPoolForTier(id: ModelTierId): QuotaPoolKey {
  if (id === "claude") return "claude";
  if (id === "argon") return "argon";
  return "gemini";
}

function shortModelBreakdownLabel(id: ModelTierId): string {
  switch (id) {
    case "carbon":
      return "Carbon";
    case "neon":
      return "Neon";
    case "hydrogen":
      return "Hydrogen";
    case "argon":
      return "Argon";
    case "flash":
      return "Flash";
    case "claude":
      return "Opus";
  }
}

const POOL_DEFAULT_META: Record<
  PoolId,
  { title: string; shortLabel: string; accent: TierSnapshot["accent"] }
> = {
  gemini: { title: "Gemini", shortLabel: "Gemini", accent: "blue" },
  claude: { title: "Claude / GPT", shortLabel: "Opus", accent: "amber" },
  argon: { title: "Gemini Argon", shortLabel: "Argon", accent: "indigo" },
};

function windowFromResetIso(
  resetsAt: string | null | undefined,
  durationMs: number,
  nowMs: number,
): { startMs: number; endMs: number } | null {
  if (!resetsAt) return null;
  const endMs = Date.parse(resetsAt);
  if (!Number.isFinite(endMs) || endMs <= nowMs) return null;
  return { startMs: endMs - durationMs, endMs };
}

function buildModelBreakdowns(
  tiers: readonly TierSnapshot[],
  poolId: PoolId,
): {
  fiveHourPrompts: number;
  weeklyPrompts: number;
  tokens: { fiveHour: number; today: number; weekly: number };
  models: PoolModelBreakdown[];
} {
  let fiveHourPrompts = 0;
  let weeklyPrompts = 0;
  let tok5h = 0;
  let tokToday = 0;
  let tok7d = 0;
  const models: PoolModelBreakdown[] = [];

  for (const tier of tiers) {
    if (tier.id === "antigravity") continue;
    if (quotaPoolForTier(tier.id) !== poolId) continue;
    fiveHourPrompts += tier.fiveHourUsed;
    weeklyPrompts += tier.weeklyUsed;
    tok5h += tier.tokens.fiveHour;
    tokToday += tier.tokens.today;
    tok7d += tier.tokens.weekly;
    // Skip internal flash sub-worker tokens when there are zero Flash prompts.
    if (tier.id === "flash" && tier.weeklyUsed === 0 && tier.fiveHourUsed === 0) {
      continue;
    }
    if (tier.weeklyUsed > 0 || tier.fiveHourUsed > 0 || tier.tokens.weekly > 0) {
      models.push({
        id: tier.id,
        label: shortModelBreakdownLabel(tier.id),
        accent: tier.accent,
        fiveHourPrompts: tier.fiveHourUsed,
        weeklyPrompts: tier.weeklyUsed,
        fiveHourTokens: tier.tokens.fiveHour,
        weeklyTokens: tier.tokens.weekly,
      });
    }
  }

  return {
    fiveHourPrompts,
    weeklyPrompts,
    tokens: { fiveHour: tok5h, today: tokToday, weekly: tok7d },
    models,
  };
}

export function buildPoolsFromTiers(
  tiers: readonly TierSnapshot[],
  agyUsage?: AgyUsageSnapshot | null,
): PoolSnapshot[] {
  if (agyUsage && agyUsage.groups.length > 0) {
    return agyUsage.groups.map((group) => {
      const defaults = POOL_DEFAULT_META[group.poolId];
      const agg = buildModelBreakdowns(tiers, group.poolId);
      const fiveHour = group.fiveHour;
      const weekly = group.weekly;
      return {
        id: group.poolId,
        title: group.title || defaults.title,
        shortLabel: group.shortLabel || defaults.shortLabel,
        accent: defaults.accent,
        source: "agy" as const,
        fiveHourPercent: fiveHour ? fiveHour.usedPercent : 0,
        fiveHourResetsAt: fiveHour ? fiveHour.resetsAt : null,
        fiveHourExhausted: fiveHour ? fiveHour.exhausted : false,
        fiveHourDisabled: fiveHour ? fiveHour.disabled : false,
        fiveHourPrompts: agg.fiveHourPrompts,
        weeklyPercent: weekly ? weekly.usedPercent : 0,
        weeklyResetsAt: weekly ? weekly.resetsAt : null,
        weeklyExhausted: weekly ? weekly.exhausted : false,
        weeklyDisabled: weekly ? weekly.disabled : false,
        weeklyPrompts: agg.weeklyPrompts,
        tokens: agg.tokens,
        models: agg.models,
      };
    });
  }

  const pools: PoolSnapshot[] = [];
  const order: PoolId[] = ["gemini", "claude", "argon"];
  for (const poolId of order) {
    const memberTiers = tiers.filter(
      (t) => t.id !== "antigravity" && quotaPoolForTier(t.id) === poolId,
    );
    const agg = buildModelBreakdowns(tiers, poolId);
    const anyExhausted5h = memberTiers.some((t) => t.fiveHourExhausted);
    const anyExhausted7d = memberTiers.some((t) => t.weeklyExhausted);
    const hasActivity =
      agg.weeklyPrompts > 0 ||
      agg.fiveHourPrompts > 0 ||
      anyExhausted5h ||
      anyExhausted7d;
    if (poolId === "argon" && !hasActivity) continue;

    const defaults = POOL_DEFAULT_META[poolId];
    const sum5h = memberTiers.reduce((s, t) => s + t.fiveHourPercent, 0);
    const sum7d = memberTiers.reduce((s, t) => s + t.weeklyPercent, 0);
    const reset5h = memberTiers.find((t) => t.fiveHourResetsAt)?.fiveHourResetsAt ?? null;
    const reset7d = memberTiers.find((t) => t.weeklyResetsAt)?.weeklyResetsAt ?? null;

    pools.push({
      id: poolId,
      title: defaults.title,
      shortLabel: defaults.shortLabel,
      accent: defaults.accent,
      source: "transcript",
      fiveHourPercent: anyExhausted5h
        ? 100
        : Math.min(100, Math.round(sum5h * 10) / 10),
      fiveHourResetsAt: reset5h,
      fiveHourExhausted: anyExhausted5h,
      fiveHourDisabled: false,
      fiveHourPrompts: agg.fiveHourPrompts,
      weeklyPercent: anyExhausted7d
        ? 100
        : Math.min(100, Math.round(sum7d * 10) / 10),
      weeklyResetsAt: reset7d,
      weeklyExhausted: anyExhausted7d,
      weeklyDisabled: false,
      weeklyPrompts: agg.weeklyPrompts,
      tokens: agg.tokens,
      models: agg.models,
    });
  }
  return pools;
}

export function collectLocalGeminiUsage(options?: {
  homeDir?: string;
  nowMs?: number;
  limits?: Partial<TierLimitsConfig>;
  extraQuotaEvents?: readonly QuotaExhaustionEvent[];
  accountCutoffMs?: number | null;
  agyUsage?: AgyUsageSnapshot | null;
}): {
  observedAt: number;
  scannedFiles: number;
  source: UsageSource;
  pools: PoolSnapshot[];
  tiers: TierSnapshot[];
} {
  const nowMs = options?.nowMs ?? Date.now();
  const home = options?.homeDir ?? homedir();
  const limits: TierLimitsConfig = { ...DEFAULT_TIER_LIMITS, ...options?.limits };
  const agyUsage = options?.agyUsage ?? null;
  const agyByPool = new Map(
    (agyUsage?.groups ?? []).map((g) => [g.poolId, g] as const),
  );

  const nowDate = new Date(nowMs);
  const todayStart = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate(),
    0,
    0,
    0,
    0,
  ).getTime();
  const tomorrowStart = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate() + 1,
    0,
    0,
    0,
    0,
  ).getTime();
  const sevenDaysAgo = nowMs - SEVEN_DAYS_MS;

  const dayMeta: Array<{ dateKey: string; dayLabel: string; isToday: boolean }> = [];
  for (let offset = 6; offset >= 0; offset -= 1) {
    const d = new Date(
      nowDate.getFullYear(),
      nowDate.getMonth(),
      nowDate.getDate() - offset,
      12,
      0,
      0,
      0,
    );
    dayMeta.push({
      dateKey: localDateKey(d),
      dayLabel: RU_WEEKDAYS[d.getDay()] ?? "Дн",
      isToday: offset === 0,
    });
  }
  const dayKeySet = new Set(dayMeta.map((d) => d.dateKey));

  interface Accumulator {
    fiveHourUsed: number;
    dailyUsed: number;
    weeklyUsed: number;
    lastActiveMs: number | null;
    byDay: Map<string, number>;
    tok5h: number;
    tokToday: number;
    tok7d: number;
  }

  const allTiers: readonly TierId[] = [...MODEL_TIER_ORDER, "antigravity"];
  const acc = new Map<TierId, Accumulator>();
  for (const id of allTiers) {
    acc.set(id, {
      fiveHourUsed: 0,
      dailyUsed: 0,
      weeklyUsed: 0,
      lastActiveMs: null,
      byDay: new Map(),
      tok5h: 0,
      tokToday: 0,
      tok7d: 0,
    });
  }

  const geminiRoot = join(home, ".gemini");
  const accountCutoffMs =
    options?.accountCutoffMs !== undefined
      ? options.accountCutoffMs
      : detectAccountCutoffMs(geminiRoot);
  const scanCutoffMs = Math.max(
    nowMs - HISTORY_SCAN_MS,
    accountCutoffMs !== null ? accountCutoffMs - 86_400_000 : 0,
  );
  const files = listRecentTranscriptPaths(geminiRoot, scanCutoffMs);
  const recent7dFileCount = files.filter((f) => f.mtimeMs >= sevenDaysAgo).length;

  const collectedQuotaEvents: QuotaExhaustionEvent[] = [
    ...(options?.extraQuotaEvents ?? []),
  ];
  const lastSuccessByTier = new Map<ModelTierId, number>();
  const allPrompts: PromptEvent[] = [];
  const allTokens: TokenEvent[] = [];
  const poolPromptTs: Record<QuotaPoolKey, number[]> = {
    gemini: [],
    claude: [],
    argon: [],
  };

  for (const file of files) {
    const parsed = readCachedTranscript(file.path, file.mtimeMs, file.size);
    if (!parsed) continue;
    for (const p of parsed.prompts) {
      if (p.ts > nowMs + 60_000) continue;
      if (accountCutoffMs !== null && p.ts < accountCutoffMs) continue;
      allPrompts.push(p);
      poolPromptTs[quotaPoolForTier(p.tier)].push(p.ts);
    }
    for (const t of parsed.tokens) {
      if (t.ts > nowMs + 60_000) continue;
      if (accountCutoffMs !== null && t.ts < accountCutoffMs) continue;
      allTokens.push(t);
    }
    for (const s of parsed.successes) {
      if (s.ts > nowMs + 60_000) continue;
      if (accountCutoffMs !== null && s.ts < accountCutoffMs) continue;
      const prev = lastSuccessByTier.get(s.tier);
      if (prev === undefined || s.ts > prev) {
        lastSuccessByTier.set(s.tier, s.ts);
      }
      const tierAcc = acc.get(s.tier)!;
      if (s.ts >= sevenDaysAgo && (tierAcc.lastActiveMs === null || s.ts > tierAcc.lastActiveMs)) {
        tierAcc.lastActiveMs = s.ts;
      }
    }
    for (const q of parsed.quotaEvents) {
      if (q.exhaustedAtMs > nowMs + 60_000) continue;
      if (accountCutoffMs !== null && q.exhaustedAtMs < accountCutoffMs) continue;
      collectedQuotaEvents.push(q);
    }
  }

  const resolvePoolWindow = (
    poolId: QuotaPoolKey,
    kind: "5h" | "weekly",
  ): { startMs: number; endMs: number } | null => {
    const durationMs = kind === "5h" ? FIVE_HOURS_MS : SEVEN_DAYS_MS;
    const agyGroup = agyByPool.get(poolId);
    if (agyGroup) {
      const bucket = kind === "5h" ? agyGroup.fiveHour : agyGroup.weekly;
      if (bucket?.disabled) return null;
      const aligned = windowFromResetIso(bucket?.resetsAt, durationMs, nowMs);
      if (aligned) return aligned;
    }
    return computeFixedWindow(poolPromptTs[poolId], durationMs, nowMs);
  };

  const poolWindows5h: Record<QuotaPoolKey, { startMs: number; endMs: number } | null> = {
    gemini: resolvePoolWindow("gemini", "5h"),
    claude: resolvePoolWindow("claude", "5h"),
    argon: resolvePoolWindow("argon", "5h"),
  };
  const poolWindows7d: Record<QuotaPoolKey, { startMs: number; endMs: number } | null> = {
    gemini: resolvePoolWindow("gemini", "weekly"),
    claude: resolvePoolWindow("claude", "weekly"),
    argon: resolvePoolWindow("argon", "weekly"),
  };

  const recordPrompt = (
    id: TierId,
    ts: number,
    dateKey: string,
    w5: { startMs: number; endMs: number } | null,
    w7: { startMs: number; endMs: number } | null,
  ) => {
    const item = acc.get(id)!;
    if (w7 && ts >= w7.startMs && ts < w7.endMs) {
      item.weeklyUsed += 1;
      if (item.lastActiveMs === null || ts > item.lastActiveMs) item.lastActiveMs = ts;
    }
    if (dayKeySet.has(dateKey)) {
      item.byDay.set(dateKey, (item.byDay.get(dateKey) ?? 0) + 1);
    }
    if (ts >= todayStart) {
      item.dailyUsed += 1;
    }
    if (w5 && ts >= w5.startMs && ts < w5.endMs) {
      item.fiveHourUsed += 1;
    }
  };

  const recordTokens = (
    id: TierId,
    ts: number,
    count: number,
    w5: { startMs: number; endMs: number } | null,
    w7: { startMs: number; endMs: number } | null,
  ) => {
    const item = acc.get(id)!;
    if (w7 && ts >= w7.startMs && ts < w7.endMs) item.tok7d += count;
    if (ts >= todayStart) item.tokToday += count;
    if (w5 && ts >= w5.startMs && ts < w5.endMs) item.tok5h += count;
  };

  for (const p of allPrompts) {
    const pool = quotaPoolForTier(p.tier);
    const w5 = poolWindows5h[pool];
    const w7 = poolWindows7d[pool];
    const dk = localDateKey(new Date(p.ts));
    if (!w7 && !w5 && !dayKeySet.has(dk) && p.ts < todayStart) continue;
    recordPrompt(p.tier, p.ts, dk, w5, w7);
    recordPrompt("antigravity", p.ts, dk, w5, w7);
  }

  for (const t of allTokens) {
    const pool = quotaPoolForTier(t.tier);
    const w5 = poolWindows5h[pool];
    const w7 = poolWindows7d[pool];
    if (!w7 && !w5 && t.ts < todayStart) continue;
    recordTokens(t.tier, t.ts, t.tokens, w5, w7);
    recordTokens("antigravity", t.ts, t.tokens, w5, w7);
  }

  const earliestEnd = (
    windows: Array<{ startMs: number; endMs: number } | null>,
  ): number | null => {
    let min: number | null = null;
    for (const w of windows) {
      if (w && (min === null || w.endMs < min)) min = w.endMs;
    }
    return min;
  };
  const agyReset5hMs = earliestEnd(Object.values(poolWindows5h));
  const agyReset7dMs = earliestEnd(Object.values(poolWindows7d));

  const baseTiers: TierSnapshot[] = allTiers.map((id) => {
    const meta = TIER_META[id];
    const item = acc.get(id)!;
    const [k5h, kDay, kWeek] = meta.limitKeys;
    const fiveHourLimit = limits[k5h];
    const dailyLimit = limits[kDay];
    const weeklyLimit = limits[kWeek];

    const reset5hMs =
      id === "antigravity"
        ? agyReset5hMs
        : (poolWindows5h[quotaPoolForTier(id)]?.endMs ?? null);
    const reset7dMs =
      id === "antigravity"
        ? agyReset7dMs
        : (poolWindows7d[quotaPoolForTier(id)]?.endMs ?? null);

    const weeklyDays: DailyBucket[] = dayMeta.map((d) => ({
      dateKey: d.dateKey,
      dayLabel: d.dayLabel,
      isToday: d.isToday,
      count: item.byDay.get(d.dateKey) ?? 0,
    }));

    return {
      id,
      title: meta.title,
      subtitle: meta.subtitle,
      accent: meta.accent,
      fiveHourUsed: item.fiveHourUsed,
      fiveHourLimit,
      fiveHourPercent: pct(item.fiveHourUsed, fiveHourLimit),
      fiveHourResetsAt: reset5hMs !== null ? new Date(reset5hMs).toISOString() : null,
      fiveHourExhausted: false,
      dailyUsed: item.dailyUsed,
      dailyLimit,
      dailyPercent: pct(item.dailyUsed, dailyLimit),
      dailyResetsAt: item.dailyUsed > 0 ? new Date(tomorrowStart).toISOString() : null,
      weeklyUsed: item.weeklyUsed,
      weeklyLimit,
      weeklyPercent: pct(item.weeklyUsed, weeklyLimit),
      weeklyResetsAt: reset7dMs !== null ? new Date(reset7dMs).toISOString() : null,
      weeklyExhausted: false,
      weeklyDays,
      tokens: {
        fiveHour: item.tok5h,
        today: item.tokToday,
        weekly: item.tok7d,
      },
      lastActiveAt: item.lastActiveMs !== null ? new Date(item.lastActiveMs).toISOString() : null,
    };
  });

  const tiers =
    agyUsage && agyUsage.groups.length > 0
      ? baseTiers.map((tier) => {
          if (tier.id === "antigravity") return tier;
          const group = agyByPool.get(quotaPoolForTier(tier.id));
          if (!group) return tier;
          return {
            ...tier,
            fiveHourExhausted: group.fiveHour?.exhausted ?? false,
            fiveHourResetsAt: group.fiveHour?.resetsAt ?? tier.fiveHourResetsAt,
            weeklyExhausted: group.weekly?.exhausted ?? false,
            weeklyResetsAt: group.weekly?.resetsAt ?? tier.weeklyResetsAt,
          };
        })
      : applyQuotaExhaustionToTiers(
          baseTiers,
          collectedQuotaEvents,
          nowMs,
          lastSuccessByTier,
        );

  const source: UsageSource =
    agyUsage && agyUsage.groups.length > 0 ? "agy" : "transcript";
  const pools = buildPoolsFromTiers(tiers, agyUsage);

  return {
    observedAt: nowMs,
    scannedFiles: recent7dFileCount,
    source,
    pools,
    tiers,
  };
}
