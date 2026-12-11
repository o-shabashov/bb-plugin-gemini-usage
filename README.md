# Gemini Usage for BB

Виджет расхода лимитов Gemini и Antigravity внутри BB по аналогии с `muradjabir/gemini_usage_menubar`:

- Двойные круговые индикаторы (Antigravity + Gemini) и компактная живая строка над футером сайдбара.
- Полная карточка с окнами **5ч** (и обратным отсчетом сброса старейшего слота), **Сегодня** и **7 дней** по каждой активной модели (`Gemini 4 Carbon`, `Gemini 4 Neon`, `Hydrogen`, `Argon`, `Flash`, `Claude Opus`, `Antigravity`).
- График дневной активности за 7 дней и подсчет токенов.
- Работает полностью офлайн по `~/.gemini/*/brain/*/.system_generated/logs/transcript.jsonl` без вызовов `agy usage` и ошибок региональной проверки.
- Публикует `provider-usage.v1` для `bb-pals` и встроенной панели `Provider usage`.
