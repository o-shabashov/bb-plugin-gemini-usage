import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const tierIdSchema = z.enum([
  "carbon",
  "neon",
  "hydrogen",
  "argon",
  "flash",
  "claude",
  "antigravity",
]);
export type TierId = z.infer<typeof tierIdSchema>;

export const poolIdSchema = z.enum(["gemini", "claude", "argon"]);
export type PoolId = z.infer<typeof poolIdSchema>;

export const usageSourceSchema = z.enum(["agy", "transcript"]);
export type UsageSource = z.infer<typeof usageSourceSchema>;

export const tierLimitsInputSchema = z.object({
  carbon5h: z.number().positive(),
  carbonDaily: z.number().positive(),
  carbonWeekly: z.number().positive(),
  neon5h: z.number().positive(),
  neonDaily: z.number().positive(),
  neonWeekly: z.number().positive(),
  hydrogen5h: z.number().positive(),
  hydrogenDaily: z.number().positive(),
  hydrogenWeekly: z.number().positive(),
  argon5h: z.number().positive(),
  argonDaily: z.number().positive(),
  argonWeekly: z.number().positive(),
  flash5h: z.number().positive(),
  flashDaily: z.number().positive(),
  flashWeekly: z.number().positive(),
  claude5h: z.number().positive(),
  claudeDaily: z.number().positive(),
  claudeWeekly: z.number().positive(),
  agy5h: z.number().positive(),
  agyDaily: z.number().positive(),
  agyWeekly: z.number().positive(),
});
export type TierLimitsConfig = z.infer<typeof tierLimitsInputSchema>;

export const DEFAULT_TIER_LIMITS: TierLimitsConfig = {
  carbon5h: 120,
  carbonDaily: 200,
  carbonWeekly: 400,
  neon5h: 75,
  neonDaily: 120,
  neonWeekly: 250,
  hydrogen5h: 20,
  hydrogenDaily: 25,
  hydrogenWeekly: 30,
  argon5h: 15,
  argonDaily: 20,
  argonWeekly: 25,
  flash5h: 60,
  flashDaily: 100,
  flashWeekly: 500,
  claude5h: 25,
  claudeDaily: 40,
  claudeWeekly: 60,
  agy5h: 120,
  agyDaily: 200,
  agyWeekly: 400,
};

export const dailyBucketSchema = z.object({
  dateKey: z.string(),
  dayLabel: z.string(),
  isToday: z.boolean(),
  count: z.number().nonnegative(),
});
export type DailyBucket = z.infer<typeof dailyBucketSchema>;

export const tokenTotalsSchema = z.object({
  fiveHour: z.number().nonnegative(),
  today: z.number().nonnegative(),
  weekly: z.number().nonnegative(),
});
export type TokenTotals = z.infer<typeof tokenTotalsSchema>;

export const tierSnapshotSchema = z.object({
  id: tierIdSchema,
  title: z.string(),
  subtitle: z.string(),
  accent: z.enum(["blue", "cyan", "teal", "indigo", "sky", "amber", "violet"]),
  fiveHourUsed: z.number().nonnegative(),
  fiveHourLimit: z.number().positive(),
  fiveHourPercent: z.number().nonnegative(),
  fiveHourResetsAt: z.string().nullable(),
  fiveHourExhausted: z.boolean().default(false),
  dailyUsed: z.number().nonnegative(),
  dailyLimit: z.number().positive(),
  dailyPercent: z.number().nonnegative(),
  dailyResetsAt: z.string().nullable(),
  weeklyUsed: z.number().nonnegative(),
  weeklyLimit: z.number().positive(),
  weeklyPercent: z.number().nonnegative(),
  weeklyResetsAt: z.string().nullable(),
  weeklyExhausted: z.boolean().default(false),
  weeklyDays: z.array(dailyBucketSchema),
  tokens: tokenTotalsSchema,
  lastActiveAt: z.string().nullable(),
});
export type TierSnapshot = z.infer<typeof tierSnapshotSchema>;

export const poolModelBreakdownSchema = z.object({
  id: tierIdSchema,
  label: z.string(),
  accent: z.enum(["blue", "cyan", "teal", "indigo", "sky", "amber", "violet"]),
  fiveHourPrompts: z.number().nonnegative(),
  weeklyPrompts: z.number().nonnegative(),
  fiveHourTokens: z.number().nonnegative(),
  weeklyTokens: z.number().nonnegative(),
});
export type PoolModelBreakdown = z.infer<typeof poolModelBreakdownSchema>;

export const poolSnapshotSchema = z.object({
  id: poolIdSchema,
  title: z.string(),
  shortLabel: z.string(),
  accent: z.enum(["blue", "cyan", "teal", "indigo", "sky", "amber", "violet"]),
  source: usageSourceSchema,
  fiveHourPercent: z.number().nonnegative(),
  fiveHourResetsAt: z.string().nullable(),
  fiveHourExhausted: z.boolean().default(false),
  fiveHourDisabled: z.boolean().default(false),
  fiveHourPrompts: z.number().nonnegative(),
  weeklyPercent: z.number().nonnegative(),
  weeklyResetsAt: z.string().nullable(),
  weeklyExhausted: z.boolean().default(false),
  weeklyDisabled: z.boolean().default(false),
  weeklyPrompts: z.number().nonnegative(),
  tokens: tokenTotalsSchema,
  models: z.array(poolModelBreakdownSchema),
});
export type PoolSnapshot = z.infer<typeof poolSnapshotSchema>;

export const hostUsageReportSchema = z.object({
  hostId: z.string(),
  hostName: z.string(),
  observedAt: z.number().int().nonnegative(),
  scannedFiles: z.number().int().nonnegative(),
  source: usageSourceSchema,
  error: z.string().nullable().default(null),
  geminiMaxPercent: z.number().nonnegative(),
  agyMaxPercent: z.number().nonnegative(),
  primaryResetAt: z.string().nullable(),
  pools: z.array(poolSnapshotSchema),
  tiers: z.array(tierSnapshotSchema),
});
export type HostUsageReport = z.infer<typeof hostUsageReportSchema>;

export const hostContract = defineRpcContract({
  collectUsage: {
    input: z.object({
      limits: tierLimitsInputSchema,
      force: z.boolean().optional(),
    }),
    output: z.object({
      observedAt: z.number().int().nonnegative(),
      scannedFiles: z.number().int().nonnegative(),
      source: usageSourceSchema,
      error: z.string().nullable().default(null),
      pools: z.array(poolSnapshotSchema),
      tiers: z.array(tierSnapshotSchema),
    }),
    experimental_retryable: true,
  },
});

export const rpcContract = defineRpcContract({
  getUsage: {
    input: z.object({
      force: z.boolean().optional(),
      hostId: z.string().nullable().optional(),
    }),
    output: z.object({
      hosts: z.array(hostUsageReportSchema),
      selectedHostId: z.string().nullable(),
    }),
  },
});

export const USAGE_UPDATED_CHANNEL = "usage-updated";
