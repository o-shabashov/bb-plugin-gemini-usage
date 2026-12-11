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
import type { HostUsageReport, rpcContract, TierSnapshot } from "./server";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

type WindowFilter = "all" | "5h" | "today" | "7d";

const ACCENT_COLORS: Record<
  TierSnapshot["accent"],
  { dot: string; bar: string; ring: string }
> = {
  blue: {
    dot: "#38bdf8",
    bar: "linear-gradient(90deg, #007acc 0%, #38bdf8 100%)",
    ring: "#38bdf8",
  },
  cyan: {
    dot: "#2dd4bf",
    bar: "linear-gradient(90deg, #14b8a6 0%, #38bdf8 100%)",
    ring: "#2dd4bf",
  },
  teal: {
    dot: "#34d399",
    bar: "linear-gradient(90deg, #10b981 0%, #2dd4bf 100%)",
    ring: "#34d399",
  },
  indigo: {
    dot: "#818cf8",
    bar: "linear-gradient(90deg, #6366f1 0%, #a855f7 100%)",
    ring: "#818cf8",
  },
  sky: {
    dot: "#60a5fa",
    bar: "linear-gradient(90deg, #0284c7 0%, #60a5fa 100%)",
    ring: "#60a5fa",
  },
  amber: {
    dot: "#e8975f",
    bar: "linear-gradient(90deg, #d97706 0%, #e8975f 100%)",
    ring: "#e8975f",
  },
  violet: {
    dot: "#a78bfa",
    bar: "linear-gradient(90deg, #007acc 0%, #8b5cf6 100%)",
    ring: "#a78bfa",
  },
};

function barBackground(percent: number, accent: TierSnapshot["accent"]): string {
  if (percent >= 90) return "linear-gradient(90deg, #dc2626 0%, #f97316 100%)";
  if (percent >= 75) return "linear-gradient(90deg, #d97706 0%, #eab308 100%)";
  return ACCENT_COLORS[accent].bar;
}

function ringStrokeColor(percent: number, fallback: string): string {
  if (percent >= 90) return "#de5555";
  if (percent >= 75) return "#e8975f";
  return fallback;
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
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) {
    const k = tokens / 1_000;
    return k >= 100 ? `${Math.round(k)}k` : `${k.toFixed(1)}k`;
  }
  return String(Math.round(tokens));
}

function shortTierLabel(tier: TierSnapshot): string {
  switch (tier.id) {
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
      return "Claude";
    case "antigravity":
      return "Всего";
  }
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
  used,
  limit,
  percent,
  resetText,
  accent,
}: {
  label: string;
  used: number;
  limit: number;
  percent: number;
  resetText?: string | null;
  accent: TierSnapshot["accent"];
}) {
  const clamped = Math.min(100, Math.round(percent));
  const widthPct = used > 0 ? Math.max(2.5, Math.min(100, percent)) : 0;

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2 text-[11px] leading-none">
        <div className="flex min-w-0 items-center gap-2">
          <span className="w-14 shrink-0 whitespace-nowrap font-medium text-muted-foreground">
            {label}
          </span>
          {resetText ? (
            <span className="whitespace-nowrap text-[10px] text-subtle-foreground">
              сброс {resetText}
            </span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-2.5 font-mono tabular-nums">
          <span className="whitespace-nowrap text-[10.5px] text-subtle-foreground">
            {used} / {limit}
          </span>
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
        </div>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-border/70">
        {widthPct > 0 ? (
          <div
            className="h-full rounded-full transition-[width] duration-300 ease-out"
            style={{
              width: `${widthPct}%`,
              background: barBackground(percent, accent),
            }}
          />
        ) : null}
      </div>
    </div>
  );
}

function TierCard({
  tier,
  filter,
  nowMs,
}: {
  tier: TierSnapshot;
  filter: WindowFilter;
  nowMs: number;
}) {
  const maxPct = Math.max(tier.fiveHourPercent, tier.dailyPercent, tier.weeklyPercent);
  const reset5h = formatShortReset(tier.fiveHourResetsAt, nowMs);
  const tokLabel =
    filter === "5h"
      ? formatCompactTokens(tier.tokens.fiveHour)
      : filter === "today"
        ? formatCompactTokens(tier.tokens.today)
        : formatCompactTokens(tier.tokens.weekly);

  return (
    <div className="rounded-lg border border-border/80 bg-background/65 px-3 py-2.5">
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className="size-2 shrink-0 rounded-full"
            style={{ backgroundColor: ACCENT_COLORS[tier.accent].dot }}
          />
          <span className="whitespace-nowrap text-[12.5px] font-semibold text-foreground">
            {tier.title}
          </span>
          {tier.id === "antigravity" ? (
            <span className="whitespace-nowrap rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
              Все агенты
            </span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {maxPct >= 85 ? (
            <span className="whitespace-nowrap rounded bg-destructive/15 px-1.5 py-0.5 text-[10px] font-semibold text-destructive">
              Почти лимит
            </span>
          ) : null}
          {tier.tokens.weekly > 0 ? (
            <span
              className="whitespace-nowrap rounded bg-secondary/80 px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-muted-foreground"
              title="Сумма входных, кэшированных и выходных токенов"
            >
              {tokLabel} ток
            </span>
          ) : null}
        </div>
      </div>

      <div className="space-y-1.5">
        {filter === "all" || filter === "5h" ? (
          <MetricBarRow
            label="5ч окно"
            used={tier.fiveHourUsed}
            limit={tier.fiveHourLimit}
            percent={tier.fiveHourPercent}
            resetText={reset5h}
            accent={tier.accent}
          />
        ) : null}
        {filter === "all" || filter === "today" ? (
          <MetricBarRow
            label="Сегодня"
            used={tier.dailyUsed}
            limit={tier.dailyLimit}
            percent={tier.dailyPercent}
            accent={tier.accent}
          />
        ) : null}
        {filter === "all" || filter === "7d" ? (
          <MetricBarRow
            label="7 дней"
            used={tier.weeklyUsed}
            limit={tier.weeklyLimit}
            percent={tier.weeklyPercent}
            accent={tier.accent}
          />
        ) : null}
      </div>
    </div>
  );
}

function WeeklyActivityChart({ tiers }: { tiers: TierSnapshot[] }) {
  const modelTiers = useMemo(
    () => tiers.filter((t) => t.id !== "antigravity" && t.weeklyUsed > 0),
    [tiers],
  );
  const agy = tiers.find((t) => t.id === "antigravity");
  const days = agy?.weeklyDays ?? modelTiers[0]?.weeklyDays ?? [];
  if (days.length === 0) return null;

  const maxDayTotal = Math.max(
    4,
    ...days.map((_, idx) =>
      modelTiers.reduce((sum, t) => sum + (t.weeklyDays[idx]?.count ?? 0), 0),
    ),
  );

  return (
    <div className="rounded-lg border border-border/80 bg-background/65 px-3 py-2.5">
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="whitespace-nowrap text-[11.5px] font-medium text-muted-foreground">
          Активность за 7 дней
        </span>
        <div className="flex flex-wrap items-center justify-end gap-2.5">
          {modelTiers.map((t) => (
            <span
              key={t.id}
              className="flex items-center gap-1 whitespace-nowrap text-[10.5px] text-muted-foreground"
            >
              <span
                className="size-1.5 rounded-full"
                style={{ backgroundColor: ACCENT_COLORS[t.accent].dot }}
              />
              {shortTierLabel(t)}
            </span>
          ))}
        </div>
      </div>

      <div className="grid grid-cols-7 gap-2 pt-0.5">
        {days.map((day, idx) => {
          const dayTotal = modelTiers.reduce(
            (sum, t) => sum + (t.weeklyDays[idx]?.count ?? 0),
            0,
          );
          return (
            <div
              key={day.dateKey}
              className="flex flex-col items-center gap-1"
              title={`${day.dateKey}: ${dayTotal} запр.`}
            >
              <div className="flex h-10 w-full items-end justify-center gap-0.5 rounded bg-secondary/45 px-1 pb-0.5">
                {modelTiers.length === 0 ? (
                  <span className="h-0.5 w-2 rounded-full bg-border" />
                ) : (
                  modelTiers.map((t) => {
                    const c = t.weeklyDays[idx]?.count ?? 0;
                    const h = c > 0 ? Math.max(4, Math.round((c / maxDayTotal) * 34)) : 2;
                    return (
                      <span
                        key={t.id}
                        className="w-1.5 rounded-t-sm transition-[height] duration-300"
                        style={{
                          height: `${h}px`,
                          backgroundColor:
                            c > 0 ? ACCENT_COLORS[t.accent].dot : "rgba(128,128,128,0.2)",
                        }}
                      />
                    );
                  })
                )}
              </div>
              <span
                className={cn(
                  "font-mono text-[10px] leading-none",
                  day.isToday
                    ? "font-semibold text-foreground"
                    : "text-subtle-foreground",
                )}
              >
                {day.dayLabel}
              </span>
            </div>
          );
        })}
      </div>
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
  const [filter, setFilter] = useState<WindowFilter>("all");

  const showZeroTiers = settings?.showZeroTiers === true;

  const visibleTiers = useMemo(() => {
    if (!report) return [];
    return report.tiers.filter((t) => {
      if (showZeroTiers) return true;
      if (t.id === "antigravity") return true;
      if (t.weeklyUsed > 0 || t.dailyUsed > 0 || t.fiveHourUsed > 0) return true;
      return t.id === "carbon" || t.id === "neon";
    });
  }, [report, showZeroTiers]);

  const nearestReset = report ? formatShortReset(report.primaryResetAt, nowMs) : null;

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
          {nearestReset ? (
            <span className="whitespace-nowrap rounded bg-secondary px-1.5 py-0.5 font-mono text-[10.5px] tabular-nums text-muted-foreground">
              5ч: {nearestReset}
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

      <div className="flex items-center justify-between gap-2 border-b border-border/70 px-3 py-1.5">
        <div className="flex items-center gap-0.5 rounded-md bg-background/80 p-0.5">
          {(
            [
              ["all", "Все"],
              ["5h", "5ч"],
              ["today", "Сегодня"],
              ["7d", "7д"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setFilter(id)}
              className={cn(
                "whitespace-nowrap rounded px-2.5 py-0.5 text-[11px] font-medium transition-colors",
                filter === id
                  ? "bg-secondary text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {label}
            </button>
          ))}
        </div>
        {report ? (
          <span className="whitespace-nowrap font-mono text-[10.5px] tabular-nums text-subtle-foreground">
            {report.scannedFiles} сессий за 7д
          </span>
        ) : null}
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
            Чтение транскриптов Gemini...
          </div>
        ) : (
          <>
            {visibleTiers.map((tier) => (
              <TierCard key={tier.id} tier={tier} filter={filter} nowMs={nowMs} />
            ))}
            <WeeklyActivityChart tiers={report.tiers} />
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
      if (!footerBody) {
        setDockNode(null);
        return;
      }
      let dock = document.getElementById(SIDEBAR_DOCK_ID);
      if (!dock) {
        dock = document.createElement("div");
        dock.id = SIDEBAR_DOCK_ID;
        dock.setAttribute("data-bb-plugin", pluginId);
        dock.setAttribute("data-bb-plugin-root", "");
        dock.style.marginBottom = "4px";
      }
      if (dock.parentElement !== footerBody) {
        footerBody.prepend(dock);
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
      const footerEl = document.querySelector<HTMLElement>(
        '[data-testid="sidebar-footer-body"]',
      );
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

  const topTiers = useMemo(() => {
    if (!report) return [];
    return report.tiers
      .filter((t) => t.id !== "antigravity" && (t.fiveHourUsed > 0 || t.dailyUsed > 0))
      .sort(
        (a, b) =>
          Math.max(b.fiveHourPercent, b.dailyPercent) -
          Math.max(a.fiveHourPercent, a.dailyPercent),
      )
      .slice(0, 2);
  }, [report]);

  const resetLabel = report ? formatShortReset(report.primaryResetAt, nowMs) : null;

  return (
    <>
      {stripEnabled && dockNode && report
        ? createPortal(
            <button
              type="button"
              onClick={() => toggleHud("sidebar")}
              title="Открыть виджет лимитов Gemini и Antigravity"
              className={cn(
                "flex w-full flex-col gap-1 rounded-lg border px-2 py-1.5 text-left transition-colors",
                hud.open
                  ? "border-primary/50 bg-sidebar-accent text-sidebar-foreground"
                  : "border-sidebar-border bg-sidebar-accent/35 text-sidebar-foreground hover:bg-sidebar-accent/70",
              )}
            >
              <div className="flex w-full items-center justify-between gap-1.5">
                <div className="flex items-center gap-1.5">
                  <CircularRing
                    percent={report.agyMaxPercent}
                    size={16}
                    strokeWidth={2.1}
                    color="#a78bfa"
                    kind="agy"
                  />
                  <CircularRing
                    percent={report.geminiMaxPercent}
                    size={16}
                    strokeWidth={2.1}
                    color="#38bdf8"
                    kind="gemini"
                  />
                  <span className="whitespace-nowrap text-[11px] font-medium text-sidebar-foreground">
                    Gemini{" "}
                    <span className="font-mono font-semibold tabular-nums">
                      {report.geminiMaxPercent}%
                    </span>
                  </span>
                </div>

                <div className="flex items-center gap-1 font-mono text-[10px] tabular-nums text-subtle-foreground">
                  {resetLabel ? (
                    <span className="whitespace-nowrap">{resetLabel}</span>
                  ) : null}
                  <Icon
                    name={hud.open ? "ChevronDown" : "ChevronUp"}
                    className="size-3 text-muted-foreground"
                  />
                </div>
              </div>

              {topTiers.length > 0 ? (
                <div className="flex w-full items-center justify-between gap-2 text-[10.5px] leading-none">
                  {topTiers.map((t) => {
                    const p = Math.min(
                      100,
                      Math.round(Math.max(t.fiveHourPercent, t.dailyPercent)),
                    );
                    return (
                      <span
                        key={t.id}
                        className="flex min-w-0 items-center gap-1 whitespace-nowrap"
                      >
                        <span
                          className="size-1.5 shrink-0 rounded-full"
                          style={{ backgroundColor: ACCENT_COLORS[t.accent].dot }}
                        />
                        <span className="text-muted-foreground">
                          {shortTierLabel(t)}
                        </span>
                        <span
                          className={cn(
                            "font-mono font-semibold tabular-nums",
                            p >= 90
                              ? "text-destructive"
                              : p >= 75
                                ? "text-warning"
                                : "text-sidebar-foreground",
                          )}
                        >
                          {p}%
                        </span>
                      </span>
                    );
                  })}
                </div>
              ) : null}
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
  const reset = formatShortReset(report.primaryResetAt, nowMs);
  const pct = Math.max(report.geminiMaxPercent, report.agyMaxPercent);
  return {
    label: reset
      ? `Gemini ${report.geminiMaxPercent}% · ${reset}`
      : `Gemini ${report.geminiMaxPercent}%`,
    detail: `Пик по активным моделям: ${pct}% (клик открывает окно лимитов)`,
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
    title: "Текущий расход по моделям",
    description:
      "Данные считаются локально по логам ~/.gemini/*/brain/*/.system_generated/logs/transcript.jsonl без вызовов agy usage и сетевых проверок региона.",
    component: SettingsUsageSection,
  });
});
