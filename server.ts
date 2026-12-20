import {
  defineRpcContract,
  type BbPluginApi,
  type PluginTurnFailedEvent,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import { fetchAgyUsageResult } from "./agy-usage.ts";
import {
  classifyModelTier,
  classifyQuotaWindow,
  collectLocalGeminiUsage,
  parseQuotaExhaustionNotice,
  type ModelTierId,
  type QuotaExhaustionEvent,
} from "./collector.ts";
import {
  DEFAULT_TIER_LIMITS,
  hostContract,
  rpcContract,
  USAGE_UPDATED_CHANNEL,
  type HostUsageReport,
  type PoolSnapshot,
  type TierLimitsConfig,
  type TierSnapshot,
  type UsageSource,
} from "./contract.ts";
import {
  computeWindowPace,
  formatPaceBudget,
  formatPaceHeadroom,
} from "./lib/pace.ts";

export { rpcContract };
export type { HostUsageReport, PoolSnapshot, TierSnapshot };

const CACHE_TTL_MS = 15_000;
const HOST_RPC_TIMEOUT_MS = 20_000;
const UNKNOWN_QUOTA_COOLDOWN_MS = 30 * 60_000;
const GLOBAL_HOST_KEY = "*";
const KV_QUOTA_BLOCKS_KEY = "quota-blocks";

const TRACKED_PROVIDERS = new Set(["antigravity-plus", "acp-antigravity"]);

interface PersistedQuotaBlock extends QuotaExhaustionEvent {
  hostKey: string;
}

const baseUsageFields = {
  plan: z
    .object({
      id: z.string().min(1),
      multiplier: z.number().int().positive().nullable(),
    })
    .nullable()
    .default(null),
  accountEmail: z.string().nullable(),
  planLabel: z.string().nullable(),
};

const usageResourceWindowSchema = z.object({
  kind: z.enum(["five-hour", "daily", "weekly", "custom"]).default("custom"),
  id: z.string().min(1),
  label: z.string().min(1),
  usedPercent: z.number().nonnegative(),
  resetsAt: z.string().nullable(),
  model: z.string().nullable(),
  cost: z
    .object({
      usedUsdCents: z.number().nonnegative(),
      limitUsdCents: z.number().positive(),
    })
    .nullable(),
});

const providerUsageSourceContract = defineRpcContract({
  "provider-usage.v1.listResources": {
    input: z.object({}),
    output: z.object({
      label: z.string().min(1).optional(),
      resources: z.array(
        z.object({
          accountKey: z.string().min(1).nullable().default(null),
          id: z.string().min(1),
          providerId: z.string().min(1),
          label: z.string().min(1),
          scope: z.discriminatedUnion("kind", [
            z.object({ kind: z.literal("shared") }),
            z.object({
              kind: z.literal("host"),
              hostId: z.string().min(1),
              hostName: z.string().min(1),
            }),
          ]),
        }),
      ),
    }),
  },
  "provider-usage.v1.getResource": {
    input: z.object({
      resourceId: z.string().min(1),
      refresh: z.boolean(),
    }),
    output: z.object({
      accountKey: z.string().min(1).nullable().default(null),
      observedAt: z.number().int().nonnegative().nullable(),
      usage: z.discriminatedUnion("status", [
        z.object({
          status: z.literal("ok"),
          ...baseUsageFields,
          windows: z.array(usageResourceWindowSchema),
        }),
        z.object({
          status: z.literal("error"),
          ...baseUsageFields,
          message: z.string(),
        }),
      ]),
    }),
  },
});

function maxPoolExhaustion(pool: PoolSnapshot): number {
  if (pool.fiveHourExhausted || pool.weeklyExhausted) return 100;
  const fiveHour = pool.fiveHourDisabled ? 0 : pool.fiveHourPercent;
  const weekly = pool.weeklyDisabled ? 0 : pool.weeklyPercent;
  return Math.min(100, Math.round(Math.max(fiveHour, weekly)));
}

function isQuotaFailure(event: PluginTurnFailedEvent): boolean {
  const info = event.errorInfo;
  if (
    info &&
    (info.category === "rate-limit" ||
      info.httpStatusCode === 429 ||
      info.providerCode === "quota_reached")
  ) {
    return true;
  }
  return event.rateLimits?.status === "blocked";
}

function extractRateLimitFailureWindow(
  event: PluginTurnFailedEvent,
  nowMs: number,
): { resetsAtMs: number; window: "five-hour" | "weekly" } {
  const windows = event.rateLimits?.windows ?? [];
  const blocked = windows.filter((w) => w.status === "blocked");
  const active = blocked.length > 0 ? blocked : windows;
  const resetCandidates = active.flatMap((w) =>
    typeof w.resetsAtMs === "number" && Number.isFinite(w.resetsAtMs) && w.resetsAtMs > nowMs
      ? [Math.round(w.resetsAtMs)]
      : [],
  );
  const resetsAtMs =
    resetCandidates.length > 0
      ? Math.max(...resetCandidates)
      : nowMs + UNKNOWN_QUOTA_COOLDOWN_MS;
  const durationMs = Math.max(0, resetsAtMs - nowMs);
  const hintParts: string[] = [];
  if (event.rateLimits?.reachedReason) hintParts.push(event.rateLimits.reachedReason);
  for (const w of active) {
    if (w.label) hintParts.push(w.label);
    if (w.providerKey) hintParts.push(w.providerKey);
  }
  return {
    resetsAtMs,
    window: classifyQuotaWindow(hintParts.join(" "), durationMs),
  };
}

function buildErrorReport(
  hostId: string,
  hostName: string,
  error: string,
  observedAt = Date.now(),
): HostUsageReport {
  return {
    hostId,
    hostName,
    observedAt,
    scannedFiles: 0,
    source: "agy",
    error,
    geminiMaxPercent: 0,
    agyMaxPercent: 0,
    primaryResetAt: null,
    pools: [],
    tiers: [],
  };
}

function summarizeReport(
  hostId: string,
  hostName: string,
  raw: {
    observedAt: number;
    scannedFiles: number;
    source: UsageSource;
    error?: string | null;
    pools: PoolSnapshot[];
    tiers: TierSnapshot[];
  },
): HostUsageReport {
  if (raw.error) {
    return buildErrorReport(hostId, hostName, raw.error, raw.observedAt);
  }

  const tiers = raw.tiers;
  const pools = raw.pools;

  const geminiPool = pools.find((p) => p.id === "gemini");
  const geminiMax = geminiPool ? maxPoolExhaustion(geminiPool) : 0;
  const primaryResetAt =
    (geminiPool?.weeklyExhausted
      ? geminiPool.weeklyResetsAt
      : geminiPool?.fiveHourResetsAt ?? geminiPool?.weeklyResetsAt) ??
    pools.find((p) => p.fiveHourResetsAt)?.fiveHourResetsAt ??
    pools.find((p) => p.weeklyResetsAt)?.weeklyResetsAt ??
    null;

  let peakAcrossAll = geminiMax;
  for (const pool of pools) {
    const m = maxPoolExhaustion(pool);
    if (m > peakAcrossAll) peakAcrossAll = m;
  }

  return {
    hostId,
    hostName,
    observedAt: raw.observedAt,
    scannedFiles: raw.scannedFiles,
    source: raw.source,
    error: null,
    geminiMaxPercent: geminiMax,
    agyMaxPercent: peakAcrossAll,
    primaryResetAt,
    pools,
    tiers,
  };
}

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(0)}k`;
  return String(Math.round(n));
}

function formatResetCountdown(iso: string | null, nowMs: number): string {
  if (!iso) return "?";
  const target = Date.parse(iso);
  if (!Number.isFinite(target)) return iso;
  const diff = target - nowMs;
  if (diff <= 0) return "сейчас";
  const totalMin = Math.ceil(diff / 60_000);
  if (totalMin < 60) return `${totalMin}м`;
  const hrs = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (hrs < 24) return mins === 0 ? `${hrs}ч` : `${hrs}ч ${mins}м`;
  const days = Math.floor(hrs / 24);
  const remHrs = hrs % 24;
  return remHrs === 0 ? `${days}д` : `${days}д ${remHrs}ч`;
}

export default async function plugin(bb: BbPluginApi) {
  const posInt = z.number().int().min(1).max(100_000);

  const settings = bb.settings.define({
    showSidebarStrip: {
      type: "boolean",
      label: "Компактная панель над футером сайдбара",
      description:
        "Всегда показывать мини-индикатор лимитов Gemini и Antigravity внизу сайдбара. Клик открывает полную карточку.",
      default: true,
    },
    showThreadHeader: {
      type: "boolean",
      label: "Кнопка лимитов в шапке чата",
      description:
        "Показывать компактную кнопку с процентом расхода в верхней панели открытого треда.",
      default: true,
    },
    showPace: {
      type: "boolean",
      label: "Показывать темп расхода (7д)",
      description:
        "Рисовать маркер времени на шкале 7д, запас до ровного темпа и допустимый расход до сброса (%/д и %/ч).",
      default: true,
    },
    excludeWeekends: {
      type: "boolean",
      label: "Исключать выходные из темпа 7д",
      description:
        "Ставить маркер темпа 7-дневного окна на паузу в субботу и воскресенье (для будничного графика).",
      default: false,
    },
    showZeroTiers: {
      type: "boolean",
      label: "Показывать модели без активности",
      description:
        "Отображать в карточке модели, у которых 0 запросов за последние 7 дней.",
      default: false,
    },
    carbon5h: {
      type: "number",
      label: "Gemini 4 Carbon - лимит 5ч (запросов)",
      experimental_schema: posInt,
      default: DEFAULT_TIER_LIMITS.carbon5h,
    },
    carbonWeekly: {
      type: "number",
      label: "Gemini 4 Carbon - лимит за 7 дней",
      experimental_schema: posInt,
      default: DEFAULT_TIER_LIMITS.carbonWeekly,
    },
    neon5h: {
      type: "number",
      label: "Gemini 4 Neon - лимит 5ч (запросов)",
      experimental_schema: posInt,
      default: DEFAULT_TIER_LIMITS.neon5h,
    },
    neonWeekly: {
      type: "number",
      label: "Gemini 4 Neon - лимит за 7 дней",
      experimental_schema: posInt,
      default: DEFAULT_TIER_LIMITS.neonWeekly,
    },
    claude5h: {
      type: "number",
      label: "Claude Opus - лимит 5ч (запросов)",
      experimental_schema: posInt,
      default: DEFAULT_TIER_LIMITS.claude5h,
    },
    claudeWeekly: {
      type: "number",
      label: "Claude Opus - лимит за 7 дней",
      experimental_schema: posInt,
      default: DEFAULT_TIER_LIMITS.claudeWeekly,
    },
    agy5h: {
      type: "number",
      label: "Antigravity (всего) - лимит 5ч",
      experimental_schema: posInt,
      default: DEFAULT_TIER_LIMITS.agy5h,
    },
    agyWeekly: {
      type: "number",
      label: "Antigravity (всего) - лимит за 7 дней",
      experimental_schema: posInt,
      default: DEFAULT_TIER_LIMITS.agyWeekly,
    },
  });

  const hostClient = bb.hosts.experimental_client({ contract: hostContract });
  const cache = new Map<string, HostUsageReport>();

  let quotaBlocks: PersistedQuotaBlock[] = [];
  const storedBlocks =
    (await bb.storage.kv.get<PersistedQuotaBlock[]>(KV_QUOTA_BLOCKS_KEY)) ?? [];
  const startupNow = Date.now();
  for (const item of storedBlocks) {
    if (
      item &&
      typeof item.resetsAtMs === "number" &&
      item.resetsAtMs > startupNow &&
      Array.isArray(item.tiers) &&
      item.tiers.length > 0
    ) {
      quotaBlocks.push(item);
    }
  }

  async function persistQuotaBlocks(): Promise<void> {
    const now = Date.now();
    quotaBlocks = quotaBlocks.filter((b) => b.resetsAtMs > now);
    await bb.storage.kv.set(KV_QUOTA_BLOCKS_KEY, quotaBlocks);
  }

  async function recordQuotaBlock(block: PersistedQuotaBlock): Promise<void> {
    const now = Date.now();
    quotaBlocks = quotaBlocks.filter((b) => {
      if (b.resetsAtMs <= now) return false;
      const sameTarget =
        b.hostKey === block.hostKey &&
        b.window === block.window &&
        b.tiers.length === block.tiers.length &&
        b.tiers.every((t) => block.tiers.includes(t));
      return !sameTarget;
    });
    quotaBlocks.push(block);
    await persistQuotaBlocks();
  }

  async function clearQuotaBlocksOnSuccess(
    hostId: string | null,
    tier: ModelTierId,
    nowMs: number,
  ): Promise<boolean> {
    const before = quotaBlocks.length;
    quotaBlocks = quotaBlocks.filter((b) => {
      if (b.resetsAtMs <= nowMs) return false;
      const hostMatches =
        b.hostKey === GLOBAL_HOST_KEY || !hostId || b.hostKey === hostId;
      if (!hostMatches || !b.tiers.includes(tier)) return true;
      if (nowMs <= b.exhaustedAtMs + 60_000) return true;
      return false;
    });
    if (quotaBlocks.length !== before) {
      await persistQuotaBlocks();
      return true;
    }
    return false;
  }

  function blocksForHost(hostId: string, nowMs: number): QuotaExhaustionEvent[] {
    return quotaBlocks.filter(
      (b) =>
        b.resetsAtMs > nowMs &&
        (b.hostKey === GLOBAL_HOST_KEY || b.hostKey === hostId),
    );
  }

  async function inspectThreadExecution(
    threadId: string,
    requestId?: string | null,
  ): Promise<{ providerId: string | null; model: string | null; hostId: string | null }> {
    let providerId: string | null = null;
    let model: string | null = null;
    let hostId: string | null = null;

    try {
      const detail: any = await bb.sdk.threads.get({
        threadId,
        include: "environment",
      });
      const thread = detail?.thread ?? detail;
      if (thread) {
        if (typeof thread.providerId === "string") providerId = thread.providerId;
        if (typeof thread.model === "string") model = thread.model;
      }
      const envHostId = detail?.environment?.hostId;
      if (typeof envHostId === "string" && envHostId.length > 0) {
        hostId = envHostId;
      }
    } catch {
      // Fall through.
    }

    try {
      const events = await bb.sdk.threads.events.list({
        threadId,
        types: ["client/turn/requested"],
        order: "desc",
        limit: 10,
      });
      const typedEvents = events as Array<{ data?: any }>;
      const matched =
        (requestId
          ? typedEvents.find((ev) => ev?.data?.requestId === requestId)
          : undefined) ?? typedEvents[0];
      const exec = matched?.data?.execution;
      if (exec && typeof exec === "object") {
        if (typeof exec.providerId === "string") providerId = exec.providerId;
        if (typeof exec.model === "string") model = exec.model;
      }
    } catch {
      // Keep thread fallback values.
    }

    return { providerId, model, hostId };
  }

  async function currentLimits(): Promise<TierLimitsConfig> {
    const vals = await settings.get();
    return {
      ...DEFAULT_TIER_LIMITS,
      carbon5h: vals.carbon5h,
      carbonWeekly: vals.carbonWeekly,
      neon5h: vals.neon5h,
      neonWeekly: vals.neonWeekly,
      claude5h: vals.claude5h,
      claudeWeekly: vals.claudeWeekly,
      agy5h: vals.agy5h,
      agyWeekly: vals.agyWeekly,
    };
  }

  async function collectDirectlyViaAgy(
    hostId: string,
    hostName: string,
    limits: TierLimitsConfig,
    force: boolean,
  ): Promise<HostUsageReport> {
    const agyResult = await fetchAgyUsageResult({ force });
    if (!agyResult.ok) {
      cache.delete(hostId);
      return buildErrorReport(hostId, hostName, agyResult.error);
    }
    const raw = collectLocalGeminiUsage({
      limits,
      agyUsage: agyResult.snapshot,
    });
    const report = summarizeReport(hostId, hostName, raw);
    cache.set(hostId, report);
    return report;
  }

  async function collectForHost(
    hostId: string,
    hostName: string,
    force: boolean,
    isPrimaryLocal: boolean,
  ): Promise<HostUsageReport> {
    const cached = cache.get(hostId);
    if (!force && cached && !cached.error && Date.now() - cached.observedAt < CACHE_TTL_MS) {
      return cached;
    }
    const limits = await currentLimits();
    try {
      const raw = await hostClient.call(
        "collectUsage",
        { limits, force },
        { hostId, signal: AbortSignal.timeout(HOST_RPC_TIMEOUT_MS) },
      );
      const report = summarizeReport(hostId, hostName, raw);
      if (report.error) {
        cache.delete(hostId);
      } else {
        cache.set(hostId, report);
      }
      return report;
    } catch (error) {
      if (isPrimaryLocal) {
        return collectDirectlyViaAgy(hostId, hostName, limits, force);
      }
      cache.delete(hostId);
      const message =
        error instanceof Error && error.message.trim().length > 0
          ? `Ошибка опроса хоста ${hostName}: ${error.message}`
          : `Не удалось получить данные agy usage --json с хоста ${hostName}`;
      return buildErrorReport(hostId, hostName, message);
    }
  }

  async function readAllHosts(options?: {
    force?: boolean;
    hostId?: string | null;
  }): Promise<{ hosts: HostUsageReport[]; selectedHostId: string | null }> {
    const force = options?.force === true;
    const [rawHosts, sysConfig] = await Promise.all([
      bb.sdk.hosts
        .list()
        .then((list) => list.filter((h) => h.type !== "ephemeral" && h.status === "connected"))
        .catch(() => []),
      bb.sdk.system.config().catch(() => null),
    ]);

    const primaryId = sysConfig?.primaryHostId ?? rawHosts[0]?.id ?? "local";
    if (rawHosts.length === 0) {
      const limits = await currentLimits();
      const localReport = await collectDirectlyViaAgy(
        "local",
        "Локальный мак",
        limits,
        force,
      );
      return { hosts: [localReport], selectedHostId: "local" };
    }

    rawHosts.sort((a, b) => Number(b.id === primaryId) - Number(a.id === primaryId));
    const settled = await Promise.allSettled(
      rawHosts.map((h) => collectForHost(h.id, h.name, force, h.id === primaryId)),
    );
    const reports: HostUsageReport[] = [];
    for (let i = 0; i < settled.length; i += 1) {
      const item = settled[i]!;
      const host = rawHosts[i]!;
      if (item.status === "fulfilled") {
        reports.push(item.value);
      } else {
        const errMsg =
          item.reason instanceof Error && item.reason.message.trim().length > 0
            ? item.reason.message
            : "Не удалось получить данные из agy usage --json";
        reports.push(buildErrorReport(host.id, host.name, errMsg));
      }
    }

    const requested = options?.hostId ?? null;
    const selectedHostId =
      requested && reports.some((r) => r.hostId === requested)
        ? requested
        : (reports[0]?.hostId ?? null);

    return { hosts: reports, selectedHostId };
  }

  function invalidateAndBroadcast(): void {
    cache.clear();
    bb.realtime.publish(USAGE_UPDATED_CHANNEL, { at: Date.now() });
  }

  settings.onChange(() => {
    invalidateAndBroadcast();
  });

  bb.events.on("thread.idle", () => {
    invalidateAndBroadcast();
  });
  bb.events.on("thread.failed", () => {
    invalidateAndBroadcast();
  });

  bb.events.on("turn.failed", async (event) => {
    if (isQuotaFailure(event)) {
      const info = await inspectThreadExecution(event.threadId, event.requestId);
      if (info.providerId && TRACKED_PROVIDERS.has(info.providerId) && info.model) {
        const now = Date.now();
        const tier = classifyModelTier(info.model);
        const { resetsAtMs, window } = extractRateLimitFailureWindow(event, now);
        await recordQuotaBlock({
          hostKey: info.hostId ?? GLOBAL_HOST_KEY,
          exhaustedAtMs: now,
          resetsAtMs,
          window,
          tiers: [tier],
        });
      }
    }
    invalidateAndBroadcast();
  });

  bb.events.on("experimental_thread.settled", async (event) => {
    if (event.outcome !== "completed") return;
    const now = Date.now();
    const info = await inspectThreadExecution(event.thread.id, null);
    if (!info.providerId || !TRACKED_PROVIDERS.has(info.providerId)) return;

    const inlineQuota = parseQuotaExhaustionNotice(
      event.lastAssistantText,
      now,
      info.model,
      { requireInlineWarning: true },
    );
    if (inlineQuota) {
      await recordQuotaBlock({
        ...inlineQuota,
        hostKey: info.hostId ?? GLOBAL_HOST_KEY,
      });
      invalidateAndBroadcast();
      return;
    }

    if (info.model) {
      const cleared = await clearQuotaBlocksOnSuccess(
        info.hostId,
        classifyModelTier(info.model),
        now,
      );
      if (cleared) invalidateAndBroadcast();
    }
  });

  bb.background.schedule("refresh-tick", "* * * * *", () => {
    bb.realtime.publish(USAGE_UPDATED_CHANNEL, { at: Date.now() });
  });

  bb.rpc.register(rpcContract, {
    getUsage: async ({ force, hostId }) => {
      return readAllHosts({ force: force === true, hostId: hostId ?? null });
    },
  });

  // Publish provider-usage.v1 so bb-pals quota-tick and BB's Provider usage panel
  // receive live local transcript quota snapshots too.
  bb.rpc.register(
    providerUsageSourceContract,
    {
      async "provider-usage.v1.listResources"() {
        const hosts = await bb.sdk.hosts
          .list()
          .then((list) => list.filter((h) => h.type !== "ephemeral"))
          .catch(() => []);
        const resources = [];
        for (const host of hosts) {
          const providers = await bb.sdk.providers.list({ hostId: host.id }).catch(() => []);
          const target =
            providers.find((p) => p.id === "antigravity-plus") ??
            providers.find((p) => p.id === "acp-antigravity");
          const providerId = target?.id ?? "antigravity-plus";
          resources.push({
            id: host.id,
            accountKey: `local-transcript:${host.id}`,
            providerId,
            label: "Gemini Local Tracker",
            scope: {
              kind: "host" as const,
              hostId: host.id,
              hostName: host.name,
            },
          });
        }
        return { resources };
      },
      async "provider-usage.v1.getResource"({ resourceId, refresh }) {
        const hosts = await bb.sdk.hosts.list().catch(() => []);
        const host = hosts.find((h) => h.id === resourceId);
        if (!host) {
          throw new Error(`Host ${resourceId} not found.`);
        }
        const sysConfig = await bb.sdk.system.config().catch(() => null);
        const isPrimary = host.id === (sysConfig?.primaryHostId ?? host.id);
        try {
          const report = await collectForHost(host.id, host.name, refresh, isPrimary);
          if (report.error) {
            return {
              accountKey: `antigravity-usage:${host.id}`,
              observedAt: report.observedAt,
              usage: {
                status: "error" as const,
                plan: null,
                accountEmail: null,
                planLabel: "Antigravity",
                message: report.error,
              },
            };
          }
          const windows = [];
          for (const pool of report.pools) {
            if (!pool.fiveHourDisabled) {
              windows.push({
                kind: "custom" as const,
                id: `${pool.id}:5h`,
                label: `${pool.title} 5h`,
                usedPercent: pool.fiveHourExhausted
                  ? 100
                  : Math.min(100, Math.round(pool.fiveHourPercent)),
                resetsAt: pool.fiveHourResetsAt,
                model: pool.id,
                cost: null,
              });
            }
            if (!pool.weeklyDisabled) {
              windows.push({
                kind: "custom" as const,
                id: `${pool.id}:7d`,
                label: `${pool.title} 7d`,
                usedPercent: pool.weeklyExhausted
                  ? 100
                  : Math.min(100, Math.round(pool.weeklyPercent)),
                resetsAt: pool.weeklyResetsAt,
                model: pool.id,
                cost: null,
              });
            }
          }
          return {
            accountKey: `antigravity-usage:${host.id}`,
            observedAt: report.observedAt,
            usage: {
              status: "ok" as const,
              plan: null,
              accountEmail: null,
              planLabel: "Antigravity",
              windows,
            },
          };
        } catch (error) {
          return {
            accountKey: `antigravity-usage:${host.id}`,
            observedAt: null,
            usage: {
              status: "error" as const,
              plan: null,
              accountEmail: null,
              planLabel: "Antigravity",
              message: error instanceof Error ? error.message : "Не удалось получить данные из agy usage --json.",
            },
          };
        }
      },
    },
    {
      experimental_discoverable: true,
      experimental_description:
        "Local ~/.gemini transcript usage windows (5h, daily, 7d) for Antigravity and Gemini models.",
    },
  );

  bb.cli.register({
    name: "gemini-usage",
    summary: "Показать расход лимитов Gemini и Antigravity по локальным транскриптам",
    commands: [
      {
        name: "status",
        summary: "Вывести расход за 5ч и 7 дней",
        usage: "bb gemini-usage [status] [--refresh] [--json]",
      },
    ],
    async run(argv) {
      const json = argv.includes("--json");
      const force = argv.includes("--refresh");
      const result = await readAllHosts({ force });
      const hasError = result.hosts.some((h) => Boolean(h.error));
      if (json) {
        return { exitCode: hasError ? 1 : 0, stdout: JSON.stringify(result, null, 2) };
      }
      const now = Date.now();
      const vals = await settings.get();
      const formatCliWindow = (
        window: "five-hour" | "weekly",
        percent: number,
        resetsAt: string | null,
        exhausted: boolean,
        disabled: boolean,
      ): string => {
        if (disabled) return "не активно";
        const pct = exhausted ? 100 : Math.min(100, Math.round(percent));
        const meta: string[] = [];
        if (window === "weekly" && vals.showPace && !exhausted) {
          const pace = computeWindowPace({
            window,
            usedPercent: percent,
            resetsAt,
            exhausted,
            disabled,
            nowMs: now,
            excludeWeekends: vals.excludeWeekends,
          });
          if (pace) {
            meta.push(formatPaceHeadroom(pace).text);
            meta.push(formatPaceBudget(pace));
            if (pace.projectedPercent !== null && pace.projectedPercent > 100) {
              meta.push(`прогноз ${pace.projectedPercent}%`);
            }
          }
        }
        if (resetsAt) {
          meta.push(`сброс ${formatResetCountdown(resetsAt, now)}`);
        }
        return meta.length > 0 ? `${pct}% (${meta.join(", ")})` : `${pct}%`;
      };

      const lines: string[] = [];
      for (const report of result.hosts) {
        if (report.error) {
          lines.push(`${report.hostName}: ошибка - ${report.error}`);
          continue;
        }
        lines.push(
          `${report.hostName} (agy usage, ${report.scannedFiles} сессий за 7д): Gemini ${report.geminiMaxPercent}%, пик ${report.agyMaxPercent}%`,
        );
        for (const p of report.pools) {
          const pct5h = formatCliWindow(
            "five-hour",
            p.fiveHourPercent,
            p.fiveHourResetsAt,
            p.fiveHourExhausted,
            p.fiveHourDisabled,
          );
          const pct7d = formatCliWindow(
            "weekly",
            p.weeklyPercent,
            p.weeklyResetsAt,
            p.weeklyExhausted,
            p.weeklyDisabled,
          );
          const breakdown =
            p.models.length > 0
              ? ` | ${p.models.map((m) => `${m.label}: ${m.weeklyPrompts}`).join(", ")}`
              : "";
          const tok = p.tokens.weekly > 0 ? ` | ${formatCompactTokens(p.tokens.weekly)} ток` : "";
          lines.push(
            `  ${p.title.padEnd(14)} 5ч: ${pct5h} | 7д: ${pct7d}${tok}${breakdown}`,
          );
        }
      }
      return { exitCode: hasError ? 1 : 0, stdout: lines.join("\n") };
    },
  });

  bb.onDispose(() => {
    cache.clear();
  });
}
