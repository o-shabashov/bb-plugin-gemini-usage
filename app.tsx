import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  definePluginApp,
  experimental_usePluginId,
  useBbNavigate,
  useRealtime,
  useRpc,
  useSettings,
} from "@get-bb/plugin-sdk/app";
import type { HostUsageReport, PoolSnapshot, rpcContract, TierSnapshot } from "./server";
import { Icon } from "@/components/ui/icon";
import {
  computeWindowPace,
  formatPaceBudget,
  formatPaceHeadroom,
  formatPaceTooltip,
  type PaceTier,
  type WindowPace,
} from "@/lib/pace";
import { cn } from "@/lib/utils";

const ACCENT_COLORS: Record<
  TierSnapshot["accent"],
  { dot: string; bar: string; darkBar: string; ring: string }
> = {
  blue: {
    dot: "#38bdf8",
    bar: "linear-gradient(90deg, #007acc 0%, #38bdf8 100%)",
    darkBar: "#0369a1",
    ring: "#38bdf8",
  },
  cyan: {
    dot: "#2dd4bf",
    bar: "linear-gradient(90deg, #14b8a6 0%, #38bdf8 100%)",
    darkBar: "#0f766e",
    ring: "#2dd4bf",
  },
  teal: {
    dot: "#34d399",
    bar: "linear-gradient(90deg, #10b981 0%, #2dd4bf 100%)",
    darkBar: "#047857",
    ring: "#34d399",
  },
  indigo: {
    dot: "#818cf8",
    bar: "linear-gradient(90deg, #6366f1 0%, #a855f7 100%)",
    darkBar: "#4338ca",
    ring: "#818cf8",
  },
  sky: {
    dot: "#60a5fa",
    bar: "linear-gradient(90deg, #0284c7 0%, #60a5fa 100%)",
    darkBar: "#1d4ed8",
    ring: "#60a5fa",
  },
  amber: {
    dot: "#e8975f",
    bar: "linear-gradient(90deg, #d97706 0%, #e8975f 100%)",
    darkBar: "#9a4f1f",
    ring: "#e8975f",
  },
  violet: {
    dot: "#a78bfa",
    bar: "linear-gradient(90deg, #007acc 0%, #8b5cf6 100%)",
    darkBar: "#6d28d9",
    ring: "#a78bfa",
  },
};

function barBackground(percent: number, accent: TierSnapshot["accent"]): string {
  if (percent >= 90) return "linear-gradient(90deg, #dc2626 0%, #f97316 100%)";
  if (percent >= 75) return "linear-gradient(90deg, #d97706 0%, #eab308 100%)";
  return ACCENT_COLORS[accent].bar;
}

function darkBarBackground(percent: number, accent: TierSnapshot["accent"]): string {
  if (percent >= 90) return "#991b1b";
  if (percent >= 75) return "#a16207";
  return ACCENT_COLORS[accent].darkBar;
}

function ringStrokeColor(percent: number, fallback: string): string {
  if (percent >= 90) return "#de5555";
  if (percent >= 75) return "#e8975f";
  return fallback;
}

const PACE_TIER_COLORS: Record<PaceTier, { marker: string; text: string }> = {
  comfortable: { marker: "#22c55e", text: "#4ade80" },
  onTrack: { marker: "#14b8a6", text: "#2dd4bf" },
  warming: { marker: "#eab308", text: "#facc15" },
  pressing: { marker: "#f97316", text: "#fb923c" },
  critical: { marker: "#ef4444", text: "#f87171" },
  runaway: { marker: "#a855f7", text: "#c084fc" },
};

function isUrgentPaceTier(tier: PaceTier | null): boolean {
  return tier === "pressing" || tier === "critical" || tier === "runaway";
}

function isOverPaceTier(tier: PaceTier | null): boolean {
  return tier === "critical" || tier === "runaway";
}

function formatShortReset(iso: string | null, nowMs: number): string | null {
  if (!iso) return null;
  const target = Date.parse(iso);
  if (!Number.isFinite(target)) return null;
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

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(1)}B`;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) {
    const k = tokens / 1_000;
    return k >= 100 ? `${Math.round(k)}k` : `${k.toFixed(1)}k`;
  }
  return String(Math.round(tokens));
}

interface SharedUsageState {
  hosts: HostUsageReport[];
  selectedHostId: string | null;
  isRefreshing: boolean;
  error: string | null;
}

let globalState: SharedUsageState = {
  hosts: [],
  selectedHostId: null,
  isRefreshing: false,
  error: null,
};
const listeners = new Set<() => void>();

function setGlobalState(next: SharedUsageState): void {
  globalState = next;
  for (const fn of listeners) fn();
}

// Floating HUD open state shared across sidebar strip, footer icon, and header button.
type HudAnchorHint = "sidebar" | "header";
let hudOpenState: { open: boolean; anchor: HudAnchorHint } = {
  open: false,
  anchor: "sidebar",
};
const hudListeners = new Set<() => void>();

function setHudOpen(open: boolean, anchor: HudAnchorHint = hudOpenState.anchor): void {
  hudOpenState = { open, anchor };
  for (const fn of hudListeners) fn();
}

function toggleHud(anchor: HudAnchorHint = "sidebar"): void {
  setHudOpen(!hudOpenState.open, anchor);
}

function useHudOpen() {
  const [, bump] = useState(0);
  useEffect(() => {
    const fn = () => bump((n) => n + 1);
    hudListeners.add(fn);
    return () => {
      hudListeners.delete(fn);
    };
  }, []);
  return hudOpenState;
}

function useSharedUsage() {
  const rpc = useRpc<typeof rpcContract>();
  const [, bump] = useState(0);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const onUpdate = () => bump((n) => n + 1);
    listeners.add(onUpdate);
    return () => {
      listeners.delete(onUpdate);
    };
  }, []);

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const refresh = useCallback(
    (force = false, hostId?: string | null) => {
      setGlobalState({ ...globalState, isRefreshing: true, error: null });
      rpc
        .call("getUsage", {
          force,
          hostId: hostId ?? globalState.selectedHostId,
        })
        .then(
          (res) => {
            setGlobalState({
              hosts: res.hosts,
              selectedHostId: res.selectedHostId,
              isRefreshing: false,
              error: null,
            });
            setNowMs(Date.now());
          },
          (err) => {
            setGlobalState({
              ...globalState,
              isRefreshing: false,
              error: err instanceof Error ? err.message : "Ошибка чтения лимитов",
            });
          },
        );
    },
    [rpc],
  );

  useEffect(() => {
    if (globalState.hosts.length === 0 && !globalState.isRefreshing) {
      refresh(false);
    }
  }, [refresh]);

  useRealtime("usage-updated", () => {
    refresh(false);
  });

  const activeReport = useMemo(() => {
    if (globalState.hosts.length === 0) return null;
    return (
      globalState.hosts.find((h) => h.hostId === globalState.selectedHostId) ??
      globalState.hosts[0] ??
      null
    );
  }, [globalState.hosts, globalState.selectedHostId]);

  const selectHost = useCallback((hostId: string) => {
    setGlobalState({ ...globalState, selectedHostId: hostId });
  }, []);

  return {
    state: globalState,
    report: activeReport,
    nowMs,
    refresh,
    selectHost,
  };
}

function CircularRing({
  percent,
  size = 22,
  strokeWidth = 2.4,
  color,
  kind,
}: {
  percent: number;
  size?: number;
  strokeWidth?: number;
  color: string;
  kind: "agy" | "gemini";
}) {
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  const clamped = Math.max(0, Math.min(100, percent));
  const dashOffset = circumference * (1 - clamped / 100);
  const stroke = ringStrokeColor(clamped, color);
  const center = size / 2;

  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      className="shrink-0"
      aria-hidden="true"
    >
      <circle
        cx={center}
        cy={center}
        r={radius}
        fill="none"
        stroke="currentColor"
        strokeOpacity={0.14}
        strokeWidth={strokeWidth}
      />
      <circle
        cx={center}
        cy={center}
        r={radius}
        fill="none"
        stroke={stroke}
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeDasharray={circumference}
        strokeDashoffset={dashOffset}
        transform={`rotate(-90 ${center} ${center})`}
      />
      {kind === "gemini" ? (
        <path
          d={`M ${center} ${center - size * 0.22} C ${center + size * 0.03} ${center - size * 0.05}, ${center + size * 0.05} ${center - size * 0.03}, ${center + size * 0.22} ${center} C ${center + size * 0.05} ${center + size * 0.03}, ${center + size * 0.03} ${center + size * 0.05}, ${center} ${center + size * 0.22} C ${center - size * 0.03} ${center + size * 0.05}, ${center - size * 0.05} ${center + size * 0.03}, ${center - size * 0.22} ${center} C ${center - size * 0.05} ${center - size * 0.03}, ${center - size * 0.03} ${center - size * 0.05}, ${center} ${center - size * 0.22} Z`}
          fill={stroke}
        />
      ) : (
        <path
          d={`M ${center} ${center - size * 0.2} L ${center + size * 0.17} ${center + size * 0.17} L ${center} ${center + size * 0.07} L ${center - size * 0.17} ${center + size * 0.17} Z`}
          fill={stroke}
        />
      )}
    </svg>
  );
}

function MetricBarRow({
  label,
  prompts = 0,
  percent,
  exhausted = false,
  disabled = false,
  resetText,
  accent,
  pace = null,
  excludeWeekends = false,
}: {
  label: string;
  prompts?: number;
  percent: number;
  exhausted?: boolean;
  disabled?: boolean;
  resetText?: string | null;
  accent: TierSnapshot["accent"];
  pace?: WindowPace | null;
  excludeWeekends?: boolean;
}) {
  const effectivePercent = disabled ? 0 : exhausted ? 100 : percent;
  const clamped = Math.min(100, Math.round(effectivePercent));
  const widthPct =
    effectivePercent > 0 ? Math.max(2.5, Math.min(100, effectivePercent)) : 0;
  const showMarker =
    !disabled && pace !== null && pace.targetPercent > 0 && pace.targetPercent < 100;
  const markerLeft = pace ? Math.max(0.5, Math.min(99.5, pace.targetPercent)) : 0;
  const paceTooltip =
    !disabled && pace ? formatPaceTooltip(pace, excludeWeekends) : undefined;
  const headroom = !disabled && !exhausted && pace ? formatPaceHeadroom(pace) : null;
  const budgetText = !disabled && !exhausted && pace ? formatPaceBudget(pace) : null;
  const urgentTextColor =
    pace?.tier && isUrgentPaceTier(pace.tier)
      ? PACE_TIER_COLORS[pace.tier].text
      : undefined;

  return (
    <div className="space-y-1" title={paceTooltip}>
      <div className="flex items-center justify-between gap-2 text-[11px] leading-none">
        <div className="flex min-w-0 items-center gap-2">
          <span className="w-14 shrink-0 whitespace-nowrap font-medium text-muted-foreground">
            {label}
          </span>
          {!disabled && resetText ? (
            <span className="whitespace-nowrap text-[10px] text-subtle-foreground">
              сброс {resetText}
            </span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-2.5 font-mono tabular-nums">
          {disabled ? (
            <span className="whitespace-nowrap font-sans text-[10.5px] text-subtle-foreground">
              не активно
            </span>
          ) : (
            <>
              {prompts > 0 ? (
                <span className="whitespace-nowrap text-[10.5px] text-subtle-foreground">
                  {prompts} запр
                </span>
              ) : null}
              <span
                className={cn(
                  "w-8 text-right text-[11px] font-semibold",
                  clamped >= 90
                    ? "text-destructive"
                    : clamped >= 75
                      ? "text-warning"
                      : "text-foreground",
                )}
              >
                {clamped}%
              </span>
            </>
          )}
        </div>
      </div>
      <div className="relative flex h-2.5 items-center">
        <div
          className={cn(
            "h-1.5 w-full overflow-hidden rounded-full",
            disabled ? "bg-border/40" : "bg-border/70",
          )}
        >
          {widthPct > 0 ? (
            <div
              className="h-full rounded-full transition-[width] duration-300 ease-out"
              style={{
                width: `${widthPct}%`,
                background: barBackground(effectivePercent, accent),
              }}
            />
          ) : null}
        </div>
        {showMarker && pace ? (
          <span
            aria-hidden="true"
            className={cn(
              "pointer-events-none absolute top-0 h-2.5 w-[2.5px] -translate-x-1/2 rounded-full",
              !pace.tier && "bg-foreground/55",
            )}
            style={{
              left: `${markerLeft}%`,
              backgroundColor: pace.tier
                ? PACE_TIER_COLORS[pace.tier].marker
                : undefined,
              boxShadow: "0 0 0 1px rgba(0, 0, 0, 0.45)",
            }}
          />
        ) : null}
      </div>
      {headroom && budgetText && pace ? (
        <div className="flex items-center justify-between gap-2 text-[10px] leading-none tabular-nums">
          <div className="flex min-w-0 items-center gap-1.5 whitespace-nowrap">
            <span
              className={cn(
                headroom.ahead ? "font-medium" : "text-muted-foreground",
              )}
              style={
                headroom.ahead
                  ? { color: urgentTextColor ?? "#f87171" }
                  : undefined
              }
            >
              {headroom.text}
            </span>
            <span className="text-subtle-foreground/60">·</span>
            <span className="text-foreground/85">{budgetText}</span>
          </div>
          {pace.projectedPercent !== null ? (
            <span
              className={cn(
                "shrink-0 whitespace-nowrap",
                isUrgentPaceTier(pace.tier)
                  ? "font-medium"
                  : "text-subtle-foreground",
              )}
              style={urgentTextColor ? { color: urgentTextColor } : undefined}
            >
              прогноз {pace.projectedPercent}%
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function PoolCard({
  pool,
  nowMs,
  showPace,
  excludeWeekends,
}: {
  pool: PoolSnapshot;
  nowMs: number;
  showPace: boolean;
  excludeWeekends: boolean;
}) {
  const maxPct = Math.max(
    pool.fiveHourDisabled ? 0 : pool.fiveHourPercent,
    pool.weeklyDisabled ? 0 : pool.weeklyPercent,
  );
  const isExhausted = pool.fiveHourExhausted || pool.weeklyExhausted;
  const reset5h = formatShortReset(pool.fiveHourResetsAt, nowMs);
  const reset7d = formatShortReset(pool.weeklyResetsAt, nowMs);
  const tokLabel = formatCompactTokens(pool.tokens.weekly);
  const pace5h = showPace
    ? computeWindowPace({
        window: "five-hour",
        usedPercent: pool.fiveHourPercent,
        resetsAt: pool.fiveHourResetsAt,
        exhausted: pool.fiveHourExhausted,
        disabled: pool.fiveHourDisabled,
        nowMs,
      })
    : null;
  const pace7d = showPace
    ? computeWindowPace({
        window: "weekly",
        usedPercent: pool.weeklyPercent,
        resetsAt: pool.weeklyResetsAt,
        exhausted: pool.weeklyExhausted,
        disabled: pool.weeklyDisabled,
        nowMs,
        excludeWeekends,
      })
    : null;

  return (
    <div className="rounded-lg border border-border/80 bg-background/65 px-3 py-2.5">
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className="size-2 shrink-0 rounded-full"
            style={{
              backgroundColor: isExhausted
                ? "#dc2626"
                : ACCENT_COLORS[pool.accent].dot,
            }}
          />
          <span className="whitespace-nowrap text-[12.5px] font-semibold text-foreground">
            {pool.title}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {isExhausted ? (
            <span className="whitespace-nowrap rounded bg-destructive/15 px-1.5 py-0.5 text-[10px] font-semibold text-destructive">
              Лимит исчерпан
            </span>
          ) : maxPct >= 85 ? (
            <span className="whitespace-nowrap rounded bg-destructive/15 px-1.5 py-0.5 text-[10px] font-semibold text-destructive">
              Почти лимит
            </span>
          ) : null}
          {pool.tokens.weekly > 0 ? (
            <span
              className="whitespace-nowrap rounded bg-secondary/80 px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-muted-foreground"
              title="Сумма входных, кэшированных и выходных токенов за текущий недельный цикл"
            >
              {tokLabel} ток
            </span>
          ) : null}
        </div>
      </div>

      <div className="space-y-2.5">
        <MetricBarRow
          label="5ч окно"
          prompts={pool.fiveHourPrompts}
          percent={pool.fiveHourPercent}
          exhausted={pool.fiveHourExhausted}
          disabled={pool.fiveHourDisabled}
          resetText={reset5h}
          accent={pool.accent}
          pace={pace5h}
        />
        <MetricBarRow
          label="7 дней"
          prompts={pool.weeklyPrompts}
          percent={pool.weeklyPercent}
          exhausted={pool.weeklyExhausted}
          disabled={pool.weeklyDisabled}
          resetText={reset7d}
          accent={pool.accent}
          pace={pace7d}
          excludeWeekends={excludeWeekends}
        />
      </div>

      {pool.models.length > 1 ? (
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border/50 pt-1.5 text-[10.5px] leading-none text-muted-foreground">
          {pool.models.map((m) => (
            <span key={m.id} className="flex items-center gap-1 whitespace-nowrap">
              <span
                className="size-1.5 shrink-0 rounded-full"
                style={{ backgroundColor: ACCENT_COLORS[m.accent].dot }}
              />
              <span>{m.label}</span>
              <span className="font-mono tabular-nums text-subtle-foreground">
                {m.weeklyPrompts}
                {m.weeklyTokens > 0 ? ` · ${formatCompactTokens(m.weeklyTokens)}` : ""}
              </span>
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function GeminiUsageDashboard({
  onDismiss,
  fullPage = false,
}: {
  onDismiss?: () => void;
  fullPage?: boolean;
}) {
  const pluginId = experimental_usePluginId();
  const navigate = useBbNavigate();
  const { values: settings } = useSettings();
  const { state, report, nowMs, refresh, selectHost } = useSharedUsage();
  const showPace = settings?.showPace !== false;
  const excludeWeekends = settings?.excludeWeekends === true;

  return (
    <div className="flex min-h-0 flex-col text-foreground">
      <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <div className="flex shrink-0 items-center gap-1">
            <CircularRing
              percent={report?.agyMaxPercent ?? 0}
              size={22}
              strokeWidth={2.3}
              color="#a78bfa"
              kind="agy"
            />
            <CircularRing
              percent={report?.geminiMaxPercent ?? 0}
              size={22}
              strokeWidth={2.3}
              color="#38bdf8"
              kind="gemini"
            />
          </div>
          <span className="whitespace-nowrap text-[13px] font-semibold">
            Лимиты Gemini
          </span>
          {report?.source === "transcript" ? (
            <span
              className="whitespace-nowrap rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground"
              title="agy usage недоступен - показана оценка по локальным логам"
            >
              Оценка
            </span>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {state.hosts.length > 1 ? (
            <select
              aria-label="Хост"
              value={report?.hostId ?? ""}
              onChange={(e) => selectHost(e.target.value)}
              className="h-6 rounded border border-border bg-background px-1.5 text-[11px] text-foreground"
            >
              {state.hosts.map((h) => (
                <option key={h.hostId} value={h.hostId}>
                  {h.hostName}
                </option>
              ))}
            </select>
          ) : null}

          {!fullPage ? (
            <button
              type="button"
              title="Настройки лимитов"
              aria-label="Настройки лимитов"
              onClick={() => {
                onDismiss?.();
                navigate.experimental_toPluginManagement(pluginId);
              }}
              className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-secondary hover:text-foreground"
            >
              <Icon name="SlidersHorizontal" className="size-3.5" />
            </button>
          ) : null}

          <button
            type="button"
            title="Обновить данные"
            aria-label="Обновить данные"
            disabled={state.isRefreshing}
            onClick={() => refresh(true)}
            className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-secondary hover:text-foreground disabled:opacity-50"
          >
            <Icon
              name="RotateCcw"
              className={cn("size-3.5", state.isRefreshing && "animate-spin")}
            />
          </button>

          {onDismiss ? (
            <button
              type="button"
              title="Закрыть"
              aria-label="Закрыть"
              onClick={onDismiss}
              className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-secondary hover:text-foreground"
            >
              <Icon name="X" className="size-3.5" />
            </button>
          ) : null}
        </div>
      </div>

      <div
        className={cn(
          "space-y-2 overflow-y-auto p-3",
          !fullPage && "max-h-[min(72vh,640px)]",
        )}
      >
        {state.error ? (
          <p className="rounded border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-xs text-destructive">
            {state.error}
          </p>
        ) : null}

        {!report ? (
          <div className="py-4 text-center text-xs text-muted-foreground">
            Загрузка лимитов...
          </div>
        ) : (
          <>
            {report.pools.map((pool) => (
              <PoolCard
                key={pool.id}
                pool={pool}
                nowMs={nowMs}
                showPace={showPace}
                excludeWeekends={excludeWeekends}
              />
            ))}
          </>
        )}
      </div>
    </div>
  );
}

function SettingsUsageSection() {
  return (
    <div className="overflow-hidden rounded-lg border border-border bg-card">
      <GeminiUsageDashboard fullPage />
    </div>
  );
}

const SIDEBAR_DOCK_ID = "bb-gemini-usage-sidebar-dock";
const FLOATING_PORTAL_ID = "bb-gemini-usage-floating-portal";

function UsageOverlayManager() {
  const pluginId = experimental_usePluginId();
  const { values: settings } = useSettings();
  const { report, nowMs } = useSharedUsage();
  const hud = useHudOpen();

  const [dockNode, setDockNode] = useState<HTMLElement | null>(null);
  const [portalNode, setPortalNode] = useState<HTMLElement | null>(null);
  const [popoverPos, setPopoverPos] = useState<{
    left?: number;
    right?: number;
    bottom?: number;
    top?: number;
  }>({ left: 12, bottom: 52 });

  const popoverRef = useRef<HTMLDivElement | null>(null);
  const stripEnabled = settings?.showSidebarStrip !== false;
  const showPace = settings?.showPace !== false;
  const excludeWeekends = settings?.excludeWeekends === true;

  // Ensure floating portal root exists on document.body with plugin scoping attributes.
  useEffect(() => {
    let node = document.getElementById(FLOATING_PORTAL_ID);
    if (!node) {
      node = document.createElement("div");
      node.id = FLOATING_PORTAL_ID;
      node.setAttribute("data-bb-plugin", pluginId);
      node.setAttribute("data-bb-plugin-root", "");
      document.body.appendChild(node);
    }
    setPortalNode(node);
    return () => {
      node?.remove();
    };
  }, [pluginId]);

  // Ensure compact strip dock sits above sidebar footer icons.
  useEffect(() => {
    if (!stripEnabled) {
      document.getElementById(SIDEBAR_DOCK_ID)?.remove();
      setDockNode(null);
      return;
    }

    const syncDock = () => {
      const footerBody = document.querySelector<HTMLElement>(
        '[data-testid="sidebar-footer-body"]',
      );
      if (footerBody) {
        let dock = document.getElementById(SIDEBAR_DOCK_ID);
        if (!dock) {
          dock = document.createElement("div");
          dock.id = SIDEBAR_DOCK_ID;
          dock.setAttribute("data-bb-plugin", pluginId);
          dock.setAttribute("data-bb-plugin-root", "");
        }
        dock.style.marginBottom = "4px";
        dock.style.padding = "";
        if (dock.parentElement !== footerBody || footerBody.firstElementChild !== dock) {
          footerBody.prepend(dock);
        }
        setDockNode(dock);
        return;
      }

      const footerEl = document.querySelector<HTMLElement>(
        '[data-testid="app-sidebar-body"] > [data-sidebar="footer"]',
      );
      const sidebarBody = footerEl?.parentElement;
      if (!footerEl || !sidebarBody) {
        setDockNode(null);
        return;
      }
      let dock = document.getElementById(SIDEBAR_DOCK_ID);
      if (!dock) {
        dock = document.createElement("div");
        dock.id = SIDEBAR_DOCK_ID;
        dock.setAttribute("data-bb-plugin", pluginId);
        dock.setAttribute("data-bb-plugin-root", "");
      }
      dock.style.marginBottom = "0";
      dock.style.padding = "4px 8px 0";
      if (dock.parentElement !== sidebarBody || dock.nextElementSibling !== footerEl) {
        sidebarBody.insertBefore(dock, footerEl);
      }
      setDockNode(dock);
    };

    syncDock();
    const observer = new MutationObserver(syncDock);
    observer.observe(document.body, { childList: true, subtree: true });

    return () => {
      observer.disconnect();
      document.getElementById(SIDEBAR_DOCK_ID)?.remove();
    };
  }, [stripEnabled, pluginId]);

  // Compute floating popover position so it escapes the 230px sidebar at 380px width.
  useEffect(() => {
    if (!hud.open) return;

    const updatePosition = () => {
      const dockEl = document.getElementById(SIDEBAR_DOCK_ID);
      const footerEl =
        document.querySelector<HTMLElement>('[data-testid="sidebar-footer-body"]') ??
        document.querySelector<HTMLElement>('[data-sidebar="footer"]');
      const anchorEl =
        hud.anchor === "sidebar" ? (dockEl ?? footerEl) : null;

      if (anchorEl) {
        const rect = anchorEl.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          setPopoverPos({
            left: Math.max(10, Math.round(rect.left)),
            bottom: Math.max(12, Math.round(window.innerHeight - rect.top + 8)),
          });
          return;
        }
      }
      // Header or collapsed-sidebar fallback: top-right under the thread header.
      setPopoverPos({
        top: 46,
        right: 14,
      });
    };

    updatePosition();
    window.addEventListener("resize", updatePosition);
    return () => window.removeEventListener("resize", updatePosition);
  }, [hud.open, hud.anchor]);

  // Close on Escape or click outside.
  useEffect(() => {
    if (!hud.open) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setHudOpen(false);
      }
    };

    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target)) return;
      const dockEl = document.getElementById(SIDEBAR_DOCK_ID);
      if (dockEl?.contains(target)) return;
      const footerBtn = document.querySelector(
        `[data-testid="plugin-sidebar-footer-item-${pluginId}-hud"]`,
      );
      if (footerBtn?.contains(target)) return;
      setHudOpen(false);
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("mousedown", onPointerDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("mousedown", onPointerDown, true);
    };
  }, [hud.open, pluginId]);

  const sidebarPools = report?.pools ?? [];

  return (
    <>
      {stripEnabled && dockNode && report && sidebarPools.length > 0
        ? createPortal(
            <button
              type="button"
              onClick={() => toggleHud("sidebar")}
              title={
                showPace
                  ? "Лимиты 7д (яркий) и 5ч (тёмный), риски - темп к 100% на сброс. Клик открывает подробности"
                  : "Лимиты 7д (яркий) и 5ч (тёмный) - клик открывает подробности"
              }
              className={cn(
                "flex w-full flex-col gap-1.5 rounded-lg border px-2.5 py-1.5 text-left transition-colors",
                hud.open
                  ? "border-primary/50 bg-sidebar-accent text-sidebar-foreground"
                  : "border-sidebar-border bg-sidebar-accent/35 text-sidebar-foreground hover:bg-sidebar-accent/70",
              )}
            >
              {sidebarPools.map((pool) => {
                const isExhausted = pool.weeklyExhausted || pool.fiveHourExhausted;
                const weeklyEffective = pool.weeklyExhausted ? 100 : pool.weeklyPercent;
                const fiveHourEffective = pool.fiveHourDisabled
                  ? 0
                  : pool.fiveHourExhausted
                    ? 100
                    : pool.fiveHourPercent;
                const p = isExhausted
                  ? 100
                  : Math.min(100, Math.round(weeklyEffective));
                const weeklyWidthPct =
                  weeklyEffective > 0
                    ? Math.max(4, Math.min(100, weeklyEffective))
                    : 0;
                const fiveHourWidthPct =
                  fiveHourEffective > 0
                    ? Math.max(4, Math.min(100, fiveHourEffective))
                    : 0;
                const pace7d = showPace
                  ? computeWindowPace({
                      window: "weekly",
                      usedPercent: pool.weeklyPercent,
                      resetsAt: pool.weeklyResetsAt,
                      exhausted: pool.weeklyExhausted,
                      disabled: pool.weeklyDisabled,
                      nowMs,
                      excludeWeekends,
                    })
                  : null;
                const pace5h = showPace
                  ? computeWindowPace({
                      window: "five-hour",
                      usedPercent: pool.fiveHourPercent,
                      resetsAt: pool.fiveHourResetsAt,
                      exhausted: pool.fiveHourExhausted,
                      disabled: pool.fiveHourDisabled,
                      nowMs,
                    })
                  : null;
                const reset7d = formatShortReset(pool.weeklyResetsAt, nowMs);
                const reset5h = formatShortReset(pool.fiveHourResetsAt, nowMs);
                const pace7dMeta =
                  pace7d && !pool.weeklyExhausted
                    ? `${formatPaceHeadroom(pace7d).text}, ${formatPaceBudget(pace7d)}`
                    : null;
                const pace5hMeta =
                  pace5h && !pool.fiveHourExhausted
                    ? `${formatPaceHeadroom(pace5h).text}, ${formatPaceBudget(pace5h)}`
                    : null;
                const details7d = [pace7dMeta, reset7d ? `сброс ${reset7d}` : null]
                  .filter(Boolean)
                  .join(", ");
                const details5h = [pace5hMeta, reset5h ? `сброс ${reset5h}` : null]
                  .filter(Boolean)
                  .join(", ");
                const part7d = pool.weeklyExhausted
                  ? `7д 100% (исчерпан${reset7d ? `, сброс ${reset7d}` : ""})`
                  : `7д ${Math.min(100, Math.round(weeklyEffective))}%${details7d ? ` (${details7d})` : ""}`;
                const part5h = pool.fiveHourDisabled
                  ? "5ч не активно"
                  : pool.fiveHourExhausted
                    ? `5ч 100% (исчерпан${reset5h ? `, сброс ${reset5h}` : ""})`
                    : `5ч ${Math.min(100, Math.round(fiveHourEffective))}%${details5h ? ` (${details5h})` : ""}`;
                const split =
                  pool.models.length > 1
                    ? ` - ${pool.models.map((m) => `${m.label}: ${m.weeklyPrompts}`).join(", ")}`
                    : "";
                const rowTitle = `${pool.title}: ${part7d}, ${part5h}${split}`;
                const showMarker7d =
                  pace7d !== null &&
                  !pool.weeklyExhausted &&
                  pace7d.targetPercent > 0 &&
                  pace7d.targetPercent < 100;
                const showMarker5h =
                  pace5h !== null &&
                  !pool.fiveHourExhausted &&
                  pace5h.targetPercent > 0 &&
                  pace5h.targetPercent < 100;
                const fiveHourOver = isOverPaceTier(pace5h?.tier ?? null);
                return (
                  <div
                    key={pool.id}
                    title={rowTitle}
                    className="flex w-full items-center gap-1.5 text-[10.5px] leading-none"
                  >
                    <span
                      className="size-1.5 shrink-0 rounded-full"
                      style={{
                        backgroundColor: isExhausted
                          ? "#dc2626"
                          : ACCENT_COLORS[pool.accent].dot,
                      }}
                    />
                    <span className="w-11 shrink-0 whitespace-nowrap text-muted-foreground">
                      {pool.shortLabel}
                    </span>
                    <div className="relative flex h-2.5 flex-1 items-center">
                      <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-border/70">
                        {fiveHourWidthPct > 0 ? (
                          <div
                            className="absolute inset-y-0 left-0 rounded-full transition-[width] duration-300 ease-out"
                            style={{
                              width: `${fiveHourWidthPct}%`,
                              background: darkBarBackground(fiveHourEffective, pool.accent),
                            }}
                          />
                        ) : null}
                        {weeklyWidthPct > 0 ? (
                          <div
                            className="absolute inset-y-0 left-0 rounded-full transition-[width] duration-300 ease-out"
                            style={{
                              width: `${weeklyWidthPct}%`,
                              background: barBackground(weeklyEffective, pool.accent),
                            }}
                          />
                        ) : null}
                      </div>
                      {showMarker5h && pace5h ? (
                        <span
                          aria-hidden="true"
                          className={cn(
                            "pointer-events-none absolute -translate-x-1/2 rounded-full",
                            fiveHourOver
                              ? "top-0 h-2.5 w-[2px]"
                              : "top-[2px] h-1.5 w-[1.5px] opacity-75",
                            !pace5h.tier && "bg-foreground/50",
                          )}
                          style={{
                            left: `${Math.max(1, Math.min(99, pace5h.targetPercent))}%`,
                            backgroundColor: pace5h.tier
                              ? PACE_TIER_COLORS[pace5h.tier].marker
                              : undefined,
                            boxShadow: fiveHourOver
                              ? "0 0 0 1px rgba(0, 0, 0, 0.45)"
                              : undefined,
                          }}
                        />
                      ) : null}
                      {showMarker7d && pace7d ? (
                        <span
                          aria-hidden="true"
                          className={cn(
                            "pointer-events-none absolute top-0 h-2.5 w-[2px] -translate-x-1/2 rounded-full",
                            !pace7d.tier && "bg-foreground/60",
                          )}
                          style={{
                            left: `${Math.max(1, Math.min(99, pace7d.targetPercent))}%`,
                            backgroundColor: pace7d.tier
                              ? PACE_TIER_COLORS[pace7d.tier].marker
                              : undefined,
                            boxShadow: "0 0 0 1px rgba(0, 0, 0, 0.45)",
                          }}
                        />
                      ) : null}
                    </div>
                    <span
                      className={cn(
                        "w-8 shrink-0 text-right font-mono font-semibold tabular-nums",
                        p >= 90
                          ? "text-destructive"
                          : p >= 75
                            ? "text-warning"
                            : "text-sidebar-foreground",
                      )}
                    >
                      {p}%
                    </span>
                  </div>
                );
              })}
            </button>,
            dockNode,
          )
        : null}

      {hud.open && portalNode
        ? createPortal(
            <div
              ref={popoverRef}
              role="dialog"
              aria-label="Лимиты Gemini и Antigravity"
              className="fixed z-50 w-[380px] max-w-[calc(100vw-20px)] overflow-hidden rounded-xl border border-border bg-popover shadow-2xl"
              style={{
                ...popoverPos,
                boxShadow: "0 20px 50px rgba(0, 0, 0, 0.72), 0 0 0 1px rgba(255, 255, 255, 0.04)",
              }}
            >
              <GeminiUsageDashboard onDismiss={() => setHudOpen(false)} />
            </div>,
            portalNode,
          )
        : null}
    </>
  );
}

function useHeaderBadgeData() {
  const { values: settings } = useSettings();
  const { report, nowMs } = useSharedUsage();
  const show = settings?.showThreadHeader !== false;
  if (!show || !report) return null;
  const showPace = settings?.showPace !== false;
  const excludeWeekends = settings?.excludeWeekends === true;
  const reset = formatShortReset(report.primaryResetAt, nowMs);
  const pct = Math.max(report.geminiMaxPercent, report.agyMaxPercent);
  const geminiPool = report.pools.find((p) => p.id === "gemini");
  const paceBits: string[] = [];
  if (showPace && geminiPool) {
    const p5h = !geminiPool.fiveHourExhausted
      ? computeWindowPace({
          window: "five-hour",
          usedPercent: geminiPool.fiveHourPercent,
          resetsAt: geminiPool.fiveHourResetsAt,
          exhausted: geminiPool.fiveHourExhausted,
          disabled: geminiPool.fiveHourDisabled,
          nowMs,
        })
      : null;
    const p7d = !geminiPool.weeklyExhausted
      ? computeWindowPace({
          window: "weekly",
          usedPercent: geminiPool.weeklyPercent,
          resetsAt: geminiPool.weeklyResetsAt,
          exhausted: geminiPool.weeklyExhausted,
          disabled: geminiPool.weeklyDisabled,
          nowMs,
          excludeWeekends,
        })
      : null;
    if (p5h) paceBits.push(`5ч: ${formatPaceHeadroom(p5h).text}, ${formatPaceBudget(p5h)}`);
    if (p7d) paceBits.push(`7д: ${formatPaceHeadroom(p7d).text}, ${formatPaceBudget(p7d)}`);
  }
  const detail =
    paceBits.length > 0
      ? `Пик: ${pct}% · ${paceBits.join(" | ")}`
      : `Пик по активным моделям: ${pct}% (клик открывает окно лимитов)`;
  return {
    label: reset
      ? `Gemini ${report.geminiMaxPercent}% · ${reset}`
      : `Gemini ${report.geminiMaxPercent}%`,
    detail,
  };
}

export default definePluginApp((app) => {
  app.experimental_sidebarFooter.register({
    kind: "action",
    id: "hud",
    label: "Лимиты Gemini",
    icon: "Gauge",
    onActivate: () => {
      toggleHud("sidebar");
    },
  });

  app.slots.experimental_appOverlay({
    id: "usage-overlay-manager",
    component: UsageOverlayManager,
  });

  app.slots.experimental_threadAction({
    id: "header-quota-pill",
    title: "Лимиты Gemini",
    icon: "Gauge",
    group: "gemini-usage",
    placement: "header",
    useData: () => useHeaderBadgeData(),
    item: ({ data }) =>
      data
        ? {
            label: data.label,
            detail: data.detail,
            icon: "Gauge",
            run: () => {
              toggleHud("header");
            },
          }
        : null,
  });

  app.slots.settingsSection({
    id: "live-dashboard",
    title: "Текущий расход по пулам",
    description:
      "Квоты берутся напрямую из agy usage --json, а разбивка по моделям и токенам - из локальных транскриптов (при недоступности agy автоматически включается локальная оценка).",
    component: SettingsUsageSection,
  });
});
