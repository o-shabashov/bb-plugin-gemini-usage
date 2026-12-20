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

export type AgyUsageFetchResult =
  | { ok: true; snapshot: AgyUsageSnapshot }
  | { ok: false; error: string };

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

function truncateErrorText(text: string, maxLen = 180): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, maxLen - 3)}...`;
}

function extractResponseError(raw: unknown): string | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  for (const key of ["error", "message", "response"]) {
    const val = obj[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return truncateErrorText(val);
    }
    if (val && typeof val === "object") {
      const nestedMsg = (val as Record<string, unknown>).message;
      if (typeof nestedMsg === "string" && nestedMsg.trim().length > 0) {
        return truncateErrorText(nestedMsg);
      }
    }
  }
  return null;
}

export function parseAgyUsageResult(
  stdout: string,
  nowMs = Date.now(),
): AgyUsageFetchResult {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return { ok: false, error: "agy usage --json вернул пустой ответ" };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: "agy usage --json вернул некорректный JSON" };
  }
  const parsed = agyUsageResponseSchema.safeParse(raw);
  if (!parsed.success) {
    const detail = extractResponseError(raw);
    return {
      ok: false,
      error: detail
        ? `agy usage --json не вернул квоты: ${detail}`
        : "agy usage --json не вернул данные по квотам",
    };
  }
  if (parsed.data.status && parsed.data.status.toUpperCase() !== "SUCCESS") {
    const detail = extractResponseError(raw);
    return {
      ok: false,
      error: detail
        ? `agy usage --json (${parsed.data.status}): ${detail}`
        : `agy usage --json вернул статус ${parsed.data.status}`,
    };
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
  if (groups.length === 0) {
    return {
      ok: false,
      error: "agy usage --json не вернул данные ни по одному пулу квот",
    };
  }

  return {
    ok: true,
    snapshot: {
      fetchedAt: nowMs,
      groups,
    },
  };
}

export function parseAgyUsageOutput(
  stdout: string,
  nowMs = Date.now(),
): AgyUsageSnapshot | null {
  const result = parseAgyUsageResult(stdout, nowMs);
  return result.ok ? result.snapshot : null;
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
let inFlightFetch: Promise<AgyUsageFetchResult> | null = null;

function formatExecError(error: unknown, timeoutMs: number): string {
  if (error && typeof error === "object") {
    const err = error as {
      killed?: boolean;
      signal?: string | null;
      stderr?: string | Buffer;
      stdout?: string | Buffer;
      message?: string;
      code?: string | number;
    };
    if (err.killed || err.signal === "SIGTERM") {
      return `Таймаут agy usage --json (${Math.round(timeoutMs / 1000)}с)`;
    }
    const stderrText =
      typeof err.stderr === "string"
        ? err.stderr
        : Buffer.isBuffer(err.stderr)
          ? err.stderr.toString("utf8")
          : "";
    if (stderrText.trim().length > 0) {
      return `Ошибка agy usage --json: ${truncateErrorText(stderrText)}`;
    }
    const stdoutText =
      typeof err.stdout === "string"
        ? err.stdout
        : Buffer.isBuffer(err.stdout)
          ? err.stdout.toString("utf8")
          : "";
    if (stdoutText.trim().length > 0) {
      const parsedFromStdout = parseAgyUsageResult(stdoutText);
      if (!parsedFromStdout.ok) return parsedFromStdout.error;
    }
    if (typeof err.message === "string" && err.message.trim().length > 0) {
      return `Ошибка agy usage --json: ${truncateErrorText(err.message)}`;
    }
  }
  return "Не удалось выполнить agy usage --json";
}

async function runAgyUsage(timeoutMs: number): Promise<AgyUsageFetchResult> {
  const bin = resolveAgyBinary();
  if (!bin) {
    cachedSnapshot = null;
    return { ok: false, error: "Команда agy не найдена в PATH" };
  }
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  try {
    const { stdout } = await execFileAsync(bin, ["usage", "--json"], {
      env,
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    });
    const parsed = parseAgyUsageResult(stdout, Date.now());
    if (parsed.ok) {
      cachedSnapshot = parsed.snapshot;
      return parsed;
    }
    cachedSnapshot = null;
    return parsed;
  } catch (error) {
    cachedSnapshot = null;
    return { ok: false, error: formatExecError(error, timeoutMs) };
  }
}

export async function fetchAgyUsageResult(options?: {
  force?: boolean;
  timeoutMs?: number;
}): Promise<AgyUsageFetchResult> {
  const now = Date.now();
  const force = options?.force === true;
  if (!force && cachedSnapshot && now - cachedSnapshot.fetchedAt < AGY_CACHE_TTL_MS) {
    return { ok: true, snapshot: cachedSnapshot };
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

export async function fetchAgyUsage(options?: {
  force?: boolean;
  timeoutMs?: number;
}): Promise<AgyUsageSnapshot | null> {
  const result = await fetchAgyUsageResult(options);
  return result.ok ? result.snapshot : null;
}
