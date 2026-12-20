---
name: gemini-usage
description: Inspect local Gemini and Antigravity 5h, daily, and 7-day request and token usage in BB via `bb gemini-usage`.
---

# Gemini Usage

Плагин показывает квоты пулов (`Gemini`, `Claude / GPT`, `Gemini Argon`) напрямую из `agy usage --json` (разбивка по моделям и токенам добирается из `~/.gemini/*/brain/*/.system_generated/logs/transcript.jsonl`), а также считает темп расхода для 7-дневного окна (маркер времени на шкале, запас/опережение относительно ровного темпа, допустимый бюджет до 100% к моменту сброса и прогноз к сбросу). Если `agy usage --json` не вернул данные, показывается ошибка без фолбэка на локальный расчёт.

## CLI

```sh
bb gemini-usage [--refresh] [--json]
```

## Интерфейс в BB

- Компактная полоска над футером сайдбара с барами 7д (яркий) / 5ч (тёмный) и риской темпа 7д (клик открывает полную карточку).
- Полная карточка по клику, кнопка `Лимиты Gemini` в футере сайдбара и индикатор в шапке открытого треда.
- Настройки отображения, темпа (`showPace`, `excludeWeekends`) и фолбэк-лимитов: `Settings -> Installed plugins -> Gemini Usage`.
