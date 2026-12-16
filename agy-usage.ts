import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import type { PoolId } from "./contract.ts";

const execFileAsync = promisify(execFile);

const AGY_EXEC_TIMEOUT_MS = 15_000;
const AGY_CACHE_TTL_MS = 30_000;
const AGY_STALE_FALLBACK_MS = 10 * 60_000;

const agyBucketSchema = z
  .object({
    id: z.string().optional(),
    name: z.string().min(1),
    description: z.string().optional(),
    window: z.string().optional(),
    remaining_fraction: z.number().optional(),
    remaining_amount: z.number().optional(),
    disabled: z.boolean().optional(),
    reset_time: z.string().nullable().optional(),
  })
  .passthrough();

const agyGroupSchema = z
  .object({
    name: z.string().min(1),
    description: z.string().optional(),
    buckets: z.array(agyBucketSchema).default([]),
  })
  .passthrough();

const agyUsageResponseSchema = z
  .object({
    status: z.string().optional(),
    command: z
      .object({
        name: z.literal("usage"),
        data: z
          .object({
            groups: z.array(agyGroupSchema).default([]),
            buckets: z.array(agyBucketSchema).optional(),
          })
          .passthrough(),
      })
      .passthrough(),
  })
  .passthrough();

type AgyBucketRaw = z.infer<typeof agyBucketSchema>;

export interface AgyBucketSnapshot {
  usedPercent: number;
  resetsAt: string | null;
  exhausted: boolean;
  disabled: boolean;
}

export interface AgyGroupSnapshot {
  poolId: PoolId;
  title: string;
  shortLabel: string;
  fiveHour: AgyBucketSnapshot | null;
  weekly: AgyBucketSnapshot | null;
}

export interface AgyUsageSnapshot {
  fetchedAt: number;
  groups: AgyGroupSnapshot[];
}

function normalizeResetIso(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const parsed = new Date(raw);
  const ms = parsed.getTime();
  return Number.isFinite(ms) && ms > 0 ? parsed.toISOString() : null;
}

function classifyGroup(name: string): {
  poolId: PoolId;
  title: string;
  shortLabel: string;
} | null {
  const lower = name.trim().toLowerCase();
  if (lower.includes("argon")) {
    return { poolId: "argon", title: "Gemini Argon", shortLabel: "Argon" };
  }
  if (lower.includes("gemini")) {
    return { poolId: "gemini", title: "Gemini", shortLabel: "Gemini" };
  }
  if (
    lower.includes("claude") ||
    lower.includes("gpt") ||
    lower.includes("third") ||
    lower.includes("3p")
  ) {
    return { poolId: "claude", title: "Claude / GPT", shortLabel: "Opus" };
  }
  return null;
}

function classifyBucketWindow(bucket: AgyBucketRaw): "5h" | "weekly" | null {
  const win = bucket.window?.trim().toLowerCase() ?? "";
  const id = bucket.id?.trim().toLowerCase() ?? "";
  const name = bucket.name.trim().toLowerCase();
  if (
    win === "5h" ||
    win === "five-hour" ||
    id.includes("5h") ||
    name.includes("five hour") ||
    name.includes("5-hour")
  ) {
    return "5h";
  }
  if (
    win === "weekly" ||
    win === "7d" ||
    id.includes("weekly") ||
    name.includes("weekly")
  ) {
    return "weekly";
  }
  return null;
}

function parseBucket(bucket: AgyBucketRaw): AgyBucketSnapshot | null {
  const resetsAt = normalizeResetIso(bucket.reset_time);
  if (bucket.disabled) {
    return {
      usedPercent: 0,
      resetsAt,
      exhausted: false,
      disabled: true,
    };
  }
  if (
    typeof bucket.remaining_fraction === "number" &&
    Number.isFinite(bucket.remaining_fraction)
  ) {
    const rem = Math.max(0, Math.min(1, bucket.remaining_fraction));
    const exhausted = rem <= 0;
    const rawUsed = Math.round((1 - rem) * 1000) / 10;
    // Keep non-exhausted fractions (e.g. 0.0012 remaining) below 99.5 so integer
    // display shows 99% rather than falsely claiming 100% exhaustion.
    const usedPercent = exhausted ? 100 : Math.min(99.4, Math.max(0, rawUsed));
    return {
      usedPercent,
      resetsAt,
      exhausted,
      disabled: false,
    };
  }
  // agy 1.5.28+ omits remaining_fraction when a bucket is 100% exhausted with a reset_time.
  if (bucket.remaining_amount === undefined && resetsAt !== null) {
    return {
      usedPercent: 100,
      resetsAt,
      exhausted: true,
      disabled: false,
    };
  }
  return null;
}

export function parseAgyUsageOutput(
  stdout: string,
  nowMs = Date.now(),
): AgyUsageSnapshot | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch {
    return null;
  }
  const parsed = agyUsageResponseSchema.safeParse(raw);
  if (!parsed.success) return null;
  if (parsed.data.status && parsed.data.status.toUpperCase() !== "SUCCESS") {
    return null;
  }

  const byPool = new Map<PoolId, AgyGroupSnapshot>();
  for (const group of parsed.data.command.data.groups) {
    const meta = classifyGroup(group.name);
    if (!meta) continue;
    let fiveHour: AgyBucketSnapshot | null = null;
    let weekly: AgyBucketSnapshot | null = null;
    for (const bucket of group.buckets) {
      const kind = classifyBucketWindow(bucket);
      if (!kind) continue;
      const snap = parseBucket(bucket);
      if (!snap) continue;
      if (kind === "5h") fiveHour = snap;
      else weekly = snap;
    }
    if (!fiveHour && !weekly) continue;
    byPool.set(meta.poolId, {
      poolId: meta.poolId,
      title: meta.title,
      shortLabel: meta.shortLabel,
      fiveHour,
      weekly,
    });
  }

  const order: PoolId[] = ["gemini", "claude", "argon"];
  const groups = order
    .map((id) => byPool.get(id))
    .filter((g): g is AgyGroupSnapshot => g !== undefined);
  if (groups.length === 0) return null;

  return {
    fetchedAt: nowMs,
    groups,
  };
}

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveAgyBinary(
  homeDir = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const candidates: string[] = [];
  const pathEnv = env.PATH ?? "";
  for (const dir of pathEnv.split(delimiter)) {
    if (dir) candidates.push(join(dir, "agy"));
  }
  candidates.push(
    join(homeDir, ".local", "bin", "agy"),
    "/opt/homebrew/bin/agy",
    "/usr/local/bin/agy",
    "/Applications/Antigravity.app/Contents/Resources/app/bin/agy",
  );
  for (const candidate of candidates) {
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

let cachedSnapshot: AgyUsageSnapshot | null = null;
let inFlightFetch: Promise<AgyUsageSnapshot | null> | null = null;

async function runAgyUsage(timeoutMs: number): Promise<AgyUsageSnapshot | null> {
  const bin = resolveAgyBinary();
  if (!bin) return null;
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  try {
    const { stdout } = await execFileAsync(bin, ["usage", "--json"], {
      env,
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    });
    const parsed = parseAgyUsageOutput(stdout, Date.now());
    if (parsed) {
      cachedSnapshot = parsed;
      return parsed;
    }
  } catch {
    // Fall through to stale cache or local transcript fallback.
  }
  if (cachedSnapshot && Date.now() - cachedSnapshot.fetchedAt < AGY_STALE_FALLBACK_MS) {
    return cachedSnapshot;
  }
  return null;
}

export async function fetchAgyUsage(options?: {
  force?: boolean;
  timeoutMs?: number;
}): Promise<AgyUsageSnapshot | null> {
  const now = Date.now();
  const force = options?.force === true;
  if (!force && cachedSnapshot && now - cachedSnapshot.fetchedAt < AGY_CACHE_TTL_MS) {
    return cachedSnapshot;
  }
  if (inFlightFetch) {
    return inFlightFetch;
  }
  const timeoutMs = options?.timeoutMs ?? AGY_EXEC_TIMEOUT_MS;
  inFlightFetch = runAgyUsage(timeoutMs).finally(() => {
    inFlightFetch = null;
  });
  return inFlightFetch;
}
