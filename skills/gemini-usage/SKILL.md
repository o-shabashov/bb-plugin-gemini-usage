---
name: gemini-usage
description: Inspect local Gemini and Antigravity 5h, daily, and 7-day request and token usage in BB via `bb gemini-usage`.
---

# Gemini Usage

Плагин считает расход запросов и токенов по моделям (`Gemini 4 Carbon`, `Gemini 4 Neon`, `Gemini Hydrogen`, `Gemini Argon`, `Gemini Flash`, `Claude Opus`, `Antigravity`) напрямую из локальных файлов `~/.gemini/*/brain/*/.system_generated/logs/transcript.jsonl` без сетевых запросов и вызовов `agy usage`.

## CLI

```sh
bb gemini-usage [--refresh] [--json]
```

## Интерфейс в BB

- Компактная полоска с двумя круговыми шкалами над футером сайдбара (открывает полную карточку по клику).
- Кнопка `Лимиты Gemini` в футере сайдбара и индикатор в шапке открытого треда.
- Настройка лимитов 5ч / день / 7 дней и переключателей отображения: `Settings -> Installed plugins -> Gemini Usage`.
