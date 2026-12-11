import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { collectLocalGeminiUsage } from "./collector.ts";
import {
  DEFAULT_TIER_LIMITS,
  hostContract,
  rpcContract,
  USAGE_UPDATED_CHANNEL,
  type HostUsageReport,
  type TierLimitsConfig,
  type TierSnapshot,
} from "./contract.ts";

export { rpcContract };
export type { HostUsageReport, TierSnapshot };

const CACHE_TTL_MS = 15_000;
const HOST_RPC_TIMEOUT_MS = 8_000;

const GEMINI_TIER_IDS = new Set(["carbon", "neon", "hydrogen", "argon", "flash"]);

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

function maxTierExhaustion(tier: TierSnapshot): number {
  return Math.min(
    100,
    Math.round(Math.max(tier.fiveHourPercent, tier.dailyPercent, tier.weeklyPercent)),
  );
}

function summarizeReport(
  hostId: string,
  hostName: string,
  raw: { observedAt: number; scannedFiles: number; tiers: TierSnapshot[] },
): HostUsageReport {
  const geminiTiers = raw.tiers.filter((t) => GEMINI_TIER_IDS.has(t.id));
  const agyTier = raw.tiers.find((t) => t.id === "antigravity");

  let geminiMax = 0;
  let primaryResetAt: string | null = null;
  for (const tier of geminiTiers) {
    const m = maxTierExhaustion(tier);
    if (m >= geminiMax) {
      geminiMax = m;
      if (tier.fiveHourResetsAt) primaryResetAt = tier.fiveHourResetsAt;
    }
  }
  if (!primaryResetAt && agyTier?.fiveHourResetsAt) {
    primaryResetAt = agyTier.fiveHourResetsAt;
  }

  const agyMax = agyTier ? maxTierExhaustion(agyTier) : geminiMax;

  return {
    hostId,
    hostName,
    observedAt: raw.observedAt,
    scannedFiles: raw.scannedFiles,
    geminiMaxPercent: geminiMax,
    agyMaxPercent: agyMax,
    primaryResetAt,
    tiers: raw.tiers,
  };
}

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(0)}k`;
  return String(Math.round(n));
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
      description: "Показывать компактную кнопку с процентом расхода в верхней панели открытого треда.",
      default: true,
    },
    showZeroTiers: {
      type: "boolean",
      label: "Показывать модели без активности",
      description: "Отображать в карточке модели, у которых 0 запросов за последние 7 дней.",
      default: false,
    },
    carbon5h: {
      type: "number",
      label: "Gemini 4 Carbon - лимит 5ч (запросов)",
      experimental_schema: posInt,
      default: DEFAULT_TIER_LIMITS.carbon5h,
    },
    carbonDaily: {
      type: "number",
      label: "Gemini 4 Carbon - лимит в день",
      experimental_schema: posInt,
      default: DEFAULT_TIER_LIMITS.carbonDaily,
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
    neonDaily: {
      type: "number",
      label: "Gemini 4 Neon - лимит в день",
      experimental_schema: posInt,
      default: DEFAULT_TIER_LIMITS.neonDaily,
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
    claudeDaily: {
      type: "number",
      label: "Claude Opus - лимит в день",
      experimental_schema: posInt,
      default: DEFAULT_TIER_LIMITS.claudeDaily,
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
    agyDaily: {
      type: "number",
      label: "Antigravity (всего) - лимит в день",
      experimental_schema: posInt,
      default: DEFAULT_TIER_LIMITS.agyDaily,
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

  async function currentLimits(): Promise<TierLimitsConfig> {
    const vals = await settings.get();
    return {
      ...DEFAULT_TIER_LIMITS,
      carbon5h: vals.carbon5h,
      carbonDaily: vals.carbonDaily,
      carbonWeekly: vals.carbonWeekly,
      neon5h: vals.neon5h,
      neonDaily: vals.neonDaily,
      neonWeekly: vals.neonWeekly,
      claude5h: vals.claude5h,
      claudeDaily: vals.claudeDaily,
      claudeWeekly: vals.claudeWeekly,
      agy5h: vals.agy5h,
      agyDaily: vals.agyDaily,
      agyWeekly: vals.agyWeekly,
    };
  }

  async function collectForHost(
    hostId: string,
    hostName: string,
    force: boolean,
    isPrimaryLocal: boolean,
  ): Promise<HostUsageReport> {
    const cached = cache.get(hostId);
    if (!force && cached && Date.now() - cached.observedAt < CACHE_TTL_MS) {
      return cached;
    }
    const limits = await currentLimits();
    try {
      const raw = await hostClient.call(
        "collectUsage",
        { limits },
        { hostId, signal: AbortSignal.timeout(HOST_RPC_TIMEOUT_MS) },
      );
      const report = summarizeReport(hostId, hostName, raw);
      cache.set(hostId, report);
      return report;
    } catch (error) {
      if (isPrimaryLocal) {
        const raw = collectLocalGeminiUsage({ limits });
        const report = summarizeReport(hostId, hostName, raw);
        cache.set(hostId, report);
        return report;
      }
      if (cached) return cached;
      throw error;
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
      const localReport = summarizeReport("local", "Локальный мак", collectLocalGeminiUsage({ limits }));
      cache.set("local", localReport);
      return { hosts: [localReport], selectedHostId: "local" };
    }

    rawHosts.sort((a, b) => Number(b.id === primaryId) - Number(a.id === primaryId));
    const settled = await Promise.allSettled(
      rawHosts.map((h) => collectForHost(h.id, h.name, force, h.id === primaryId)),
    );
    const reports: HostUsageReport[] = [];
    for (const item of settled) {
      if (item.status === "fulfilled") reports.push(item.value);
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
          const activeModelTiers = report.tiers.filter(
            (t) => t.id !== "antigravity" && (t.weeklyUsed > 0 || t.id === "carbon" || t.id === "neon"),
          );
          const agyTier = report.tiers.find((t) => t.id === "antigravity");
          const windows = [];
          for (const tier of activeModelTiers) {
            const shortName = tier.title.replace(/^Gemini 4 /, "Gemini ").replace(/^Claude Opus$/, "Claude");
            windows.push({
              kind: "custom" as const,
              id: `${tier.id}:5h`,
              label: `${shortName} 5h`,
              usedPercent: Math.min(100, Math.round(tier.fiveHourPercent)),
              resetsAt: tier.fiveHourResetsAt,
              model: tier.id,
              cost: null,
            });
            windows.push({
              kind: "custom" as const,
              id: `${tier.id}:7d`,
              label: `${shortName} 7d`,
              usedPercent: Math.min(100, Math.round(tier.weeklyPercent)),
              resetsAt: tier.weeklyResetsAt,
              model: tier.id,
              cost: null,
            });
          }
          if (agyTier) {
            windows.push({
              kind: "five-hour" as const,
              id: "agy:5h",
              label: "Antigravity 5h",
              usedPercent: Math.min(100, Math.round(agyTier.fiveHourPercent)),
              resetsAt: agyTier.fiveHourResetsAt,
              model: null,
              cost: null,
            });
            windows.push({
              kind: "weekly" as const,
              id: "agy:7d",
              label: "Antigravity 7d",
              usedPercent: Math.min(100, Math.round(agyTier.weeklyPercent)),
              resetsAt: agyTier.weeklyResetsAt,
              model: null,
              cost: null,
            });
          }
          return {
            accountKey: `local-transcript:${host.id}`,
            observedAt: report.observedAt,
            usage: {
              status: "ok" as const,
              plan: null,
              accountEmail: null,
              planLabel: "Transcript",
              windows,
            },
          };
        } catch (error) {
          return {
            accountKey: `local-transcript:${host.id}`,
            observedAt: null,
            usage: {
              status: "error" as const,
              plan: null,
              accountEmail: null,
              planLabel: null,
              message: error instanceof Error ? error.message : "Не удалось прочитать логи.",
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
        summary: "Вывести расход за 5ч, сегодня и 7 дней",
        usage: "bb gemini-usage [status] [--refresh] [--json]",
      },
    ],
    async run(argv) {
      const json = argv.includes("--json");
      const force = argv.includes("--refresh");
      const result = await readAllHosts({ force });
      if (json) {
        return { exitCode: 0, stdout: JSON.stringify(result, null, 2) };
      }
      const lines: string[] = [];
      for (const report of result.hosts) {
        lines.push(
          `${report.hostName} (${report.scannedFiles} сессий за 7д): Gemini пик ${report.geminiMaxPercent}%, всего ${report.agyMaxPercent}%`,
        );
        for (const t of report.tiers) {
          if (t.weeklyUsed === 0 && t.id !== "antigravity") continue;
          lines.push(
            `  ${t.title.padEnd(18)} 5ч: ${String(t.fiveHourUsed).padStart(3)}/${t.fiveHourLimit} (${Math.round(t.fiveHourPercent)}%) | сегодня: ${String(t.dailyUsed).padStart(3)}/${t.dailyLimit} (${Math.round(t.dailyPercent)}%) | 7д: ${String(t.weeklyUsed).padStart(3)}/${t.weeklyLimit} (${Math.round(t.weeklyPercent)}%) | токены 7д: ${formatCompactTokens(t.tokens.weekly)}`,
          );
        }
      }
      return { exitCode: 0, stdout: lines.join("\n") };
    },
  });

  bb.onDispose(() => {
    cache.clear();
  });
}
