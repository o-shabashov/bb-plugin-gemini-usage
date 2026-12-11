Keep live 5-hour rolling windows, daily and weekly request counts, reset countdowns, and a 7-day activity chart in view for Gemini and Antigravity sessions without calling `agy usage`.

## What you get

- **Compact sidebar strip and dual circular gauges.** Shows live Antigravity and Gemini exhaustion rings, top active model percentages, and the nearest 5-hour slot reset timer right above the sidebar footer.
- **Wide floating HUD popover.** Click the sidebar strip, the sidebar footer icon, or the thread header badge to open a 380 px popover with per-model progress bars (`Gemini 4 Carbon`, `Gemini 4 Neon`, `Gemini Hydrogen`, `Gemini Argon`, `Gemini Flash`, `Claude Opus`, and combined `Antigravity`), window filters (`All`, `5h`, `Today`, `7d`), token totals, and a 7-day bar chart.
- **Native BB usage integration and CLI.** Publishes `provider-usage.v1` windows for connected BB hosts and adds `bb gemini-usage [--refresh] [--json]` for terminal and agent checks.
- **Configurable quota baselines.** Adjust 5-hour, daily, and 7-day request baselines per model tier and toggle individual UI surfaces under Settings -> Installed plugins -> Gemini Usage.

## How it works

The host collector scans local `~/.gemini/*/brain/*/.system_generated/logs/transcript.jsonl` files modified in the past 7 days with an incremental `(mtime, size)` cache. It pairs each `USER_INPUT` prompt with the model reported on the turn's `PLANNER_RESPONSE` step, aggregates token usage, and computes when the oldest slot in the active 5-hour rolling window expires. No external network calls, credentials, or CLI print-mode eligibility checks are used.

## Requirements

Requires BB 0.52 or later and local Antigravity / Gemini session transcripts under `~/.gemini` on the connected BB host. No separate account, API key, or external service is needed.
