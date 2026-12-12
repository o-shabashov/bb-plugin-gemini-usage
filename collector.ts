import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_TIER_LIMITS,
  type DailyBucket,
  type TierId,
  type TierLimitsConfig,
  type TierSnapshot,
} from "./contract.ts";

const FIVE_HOURS_MS = 5 * 3600 * 1000;
const SEVEN_DAYS_MS = 7 * 86_400 * 1000;
const MAX_CACHE_FILES = 256;

type ModelTierId = Exclude<TierId, "antigravity">;

interface PromptEvent {
  ts: number;
  tier: ModelTierId;
}

interface TokenEvent {
  ts: number;
  tier: ModelTierId;
  tokens: number;
}

interface CachedTranscript {
  mtimeMs: number;
  size: number;
  prompts: PromptEvent[];
  tokens: TokenEvent[];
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

const GEMINI_POOL_TIERS: ReadonlySet<TierId> = new Set([
  "carbon",
  "neon",
  "hydrogen",
  "flash",
]);

const MODEL_SELECTION_RE =
  /changed setting `Model Selection` from [^\n]+? to ([^.\n]+)\./gi;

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

function localDateKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function parseTranscriptContent(content: string): {
  prompts: PromptEvent[];
  tokens: TokenEvent[];
} {
  const lines = content.split(/\r?\n/);
  interface RawStep {
    kind: "input" | "planner" | "setting";
    ts: number | null;
    model: string | null;
    tokens: number;
  }
  const steps: RawStep[] = [];
  let fallbackModel: string | null = null;

  for (const line of lines) {
    if (!line) continue;
    const hasUserInput = line.includes('"USER_INPUT"');
    const hasPlanner = line.includes('"PLANNER_RESPONSE"');
    const hasSetting =
      line.includes("USER_SETTINGS_CHANGE") || line.includes("Model Selection");
    if (!hasUserInput && !hasPlanner && !hasSetting) continue;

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
      steps.push({
        kind: "planner",
        ts,
        model,
        tokens: input + cache + output,
      });
    } else if (type === "USER_INPUT") {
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
      });
    } else if (hasSetting) {
      const selected = extractSelectedModel(line);
      if (selected) {
        if (!fallbackModel) fallbackModel = selected;
        steps.push({
          kind: "setting",
          ts,
          model: selected,
          tokens: 0,
        });
      }
    }
  }

  const prompts: PromptEvent[] = [];
  const tokens: TokenEvent[] = [];
  let runningModel: string | null = fallbackModel;

  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i]!;
    if (step.kind === "setting" && step.model) {
      runningModel = step.model;
      continue;
    }
    if (step.kind === "planner") {
      if (step.model && !isSubWorkerModel(step.model)) runningModel = step.model;
      if (step.ts !== null && step.tokens > 0) {
        tokens.push({
          ts: step.ts,
          tier: classifyModelTier(step.model ?? runningModel),
          tokens: step.tokens,
        });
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

  return { prompts, tokens };
}

function readCachedTranscript(path: string, mtimeMs: number, size: number): CachedTranscript | null {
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
  };
  fileCache.set(path, entry);
  return entry;
}

function listRecentTranscriptPaths(geminiRoot: string, cutoffMs: number): Array<{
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

export function collectLocalGeminiUsage(options?: {
  homeDir?: string;
  nowMs?: number;
  limits?: Partial<TierLimitsConfig>;
}): {
  observedAt: number;
  scannedFiles: number;
  tiers: TierSnapshot[];
} {
  const nowMs = options?.nowMs ?? Date.now();
  const home = options?.homeDir ?? homedir();
  const limits: TierLimitsConfig = { ...DEFAULT_TIER_LIMITS, ...options?.limits };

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
  const fiveHoursAgo = nowMs - FIVE_HOURS_MS;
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
    oldest5hMs: number | null;
    dailyUsed: number;
    weeklyUsed: number;
    oldest7dMs: number | null;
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
      oldest5hMs: null,
      dailyUsed: 0,
      weeklyUsed: 0,
      oldest7dMs: null,
      lastActiveMs: null,
      byDay: new Map(),
      tok5h: 0,
      tokToday: 0,
      tok7d: 0,
    });
  }

  const geminiRoot = join(home, ".gemini");
  const files = listRecentTranscriptPaths(geminiRoot, sevenDaysAgo - 86_400_000);

  const recordPrompt = (id: TierId, ts: number, dateKey: string) => {
    const item = acc.get(id)!;
    if (ts >= sevenDaysAgo) {
      item.weeklyUsed += 1;
      if (item.oldest7dMs === null || ts < item.oldest7dMs) item.oldest7dMs = ts;
      if (item.lastActiveMs === null || ts > item.lastActiveMs) item.lastActiveMs = ts;
    }
    if (dayKeySet.has(dateKey)) {
      item.byDay.set(dateKey, (item.byDay.get(dateKey) ?? 0) + 1);
    }
    if (ts >= todayStart) {
      item.dailyUsed += 1;
    }
    if (ts >= fiveHoursAgo) {
      item.fiveHourUsed += 1;
      if (item.oldest5hMs === null || ts < item.oldest5hMs) item.oldest5hMs = ts;
    }
  };

  const recordTokens = (id: TierId, ts: number, count: number) => {
    const item = acc.get(id)!;
    if (ts >= sevenDaysAgo) item.tok7d += count;
    if (ts >= todayStart) item.tokToday += count;
    if (ts >= fiveHoursAgo) item.tok5h += count;
  };

  for (const file of files) {
    const parsed = readCachedTranscript(file.path, file.mtimeMs, file.size);
    if (!parsed) continue;
    for (const p of parsed.prompts) {
      if (p.ts > nowMs + 60_000) continue;
      const dk = localDateKey(new Date(p.ts));
      if (p.ts < sevenDaysAgo && !dayKeySet.has(dk)) continue;
      recordPrompt(p.tier, p.ts, dk);
      recordPrompt("antigravity", p.ts, dk);
    }
    for (const t of parsed.tokens) {
      if (t.ts < sevenDaysAgo || t.ts > nowMs + 60_000) continue;
      recordTokens(t.tier, t.ts, t.tokens);
      recordTokens("antigravity", t.ts, t.tokens);
    }
  }

  let geminiOldest5hMs: number | null = null;
  let geminiOldest7dMs: number | null = null;
  for (const id of GEMINI_POOL_TIERS) {
    const item = acc.get(id)!;
    if (
      item.oldest5hMs !== null &&
      (geminiOldest5hMs === null || item.oldest5hMs < geminiOldest5hMs)
    ) {
      geminiOldest5hMs = item.oldest5hMs;
    }
    if (
      item.oldest7dMs !== null &&
      (geminiOldest7dMs === null || item.oldest7dMs < geminiOldest7dMs)
    ) {
      geminiOldest7dMs = item.oldest7dMs;
    }
  }

  const tiers: TierSnapshot[] = allTiers.map((id) => {
    const meta = TIER_META[id];
    const item = acc.get(id)!;
    const [k5h, kDay, kWeek] = meta.limitKeys;
    const fiveHourLimit = limits[k5h];
    const dailyLimit = limits[kDay];
    const weeklyLimit = limits[kWeek];

    const isGeminiPool = GEMINI_POOL_TIERS.has(id);
    const effectiveOldest5hMs = isGeminiPool ? geminiOldest5hMs : item.oldest5hMs;
    const effectiveOldest7dMs = isGeminiPool ? geminiOldest7dMs : item.oldest7dMs;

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
      fiveHourResetsAt:
        effectiveOldest5hMs !== null
          ? new Date(effectiveOldest5hMs + FIVE_HOURS_MS).toISOString()
          : null,
      dailyUsed: item.dailyUsed,
      dailyLimit,
      dailyPercent: pct(item.dailyUsed, dailyLimit),
      dailyResetsAt: item.dailyUsed > 0 ? new Date(tomorrowStart).toISOString() : null,
      weeklyUsed: item.weeklyUsed,
      weeklyLimit,
      weeklyPercent: pct(item.weeklyUsed, weeklyLimit),
      weeklyResetsAt:
        effectiveOldest7dMs !== null
          ? new Date(effectiveOldest7dMs + SEVEN_DAYS_MS).toISOString()
          : null,
      weeklyDays,
      tokens: {
        fiveHour: item.tok5h,
        today: item.tokToday,
        weekly: item.tok7d,
      },
      lastActiveAt: item.lastActiveMs !== null ? new Date(item.lastActiveMs).toISOString() : null,
    };
  });

  return {
    observedAt: nowMs,
    scannedFiles: files.length,
    tiers,
  };
}
