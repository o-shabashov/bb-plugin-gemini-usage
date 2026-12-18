---
name: gemini-usage
description: Inspect local Gemini and Antigravity 5h, daily, and 7-day request and token usage in BB via `bb gemini-usage`.
---

# Gemini Usage

Плагин показывает квоты пулов (`Gemini`, `Claude / GPT`, `Gemini Argon`) из `agy usage --json` с автоматическим фолбэком на локальные транскрипты `~/.gemini/*/brain/*/.system_generated/logs/transcript.jsonl`, а также считает темп расхода для 5-часового и 7-дневного окон (маркер времени на шкале, запас/опережение относительно ровного темпа, допустимый бюджет до 100% к моменту сброса в `%/ч` и `%/д` и прогноз к сбросу).

## CLI

```sh
bb gemini-usage [--refresh] [--json]
```

## Интерфейс в BB

- Компактная полоска над футером сайдбара с барами 7д (яркий) / 5ч (тёмный) и рисками темпа (клик открывает полную карточку).
- Полная карточка по клику, кнопка `Лимиты Gemini` в футере сайдбара и индикатор в шапке открытого треда.
- Настройки отображения, темпа (`showPace`, `excludeWeekends`) и фолбэк-лимитов: `Settings -> Installed plugins -> Gemini Usage`.
