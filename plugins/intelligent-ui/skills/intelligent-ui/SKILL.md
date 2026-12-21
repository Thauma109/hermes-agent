---
name: intelligent-ui
description: Compose inline interactive Intelligent UI cards (comparisons, calculators, charts, tables, diffs, timelines, HTML sandboxes) with render_ui in Hermes Desktop.
---

# Intelligent UI (`render_ui`)

Use `render_ui` when an interactive visual answer communicates faster or more clearly than a wall of Markdown text. Keep plain text for short conversational answers — reach for `render_ui` when structure, comparison, exploration, or live calculation adds real value.

## When to use `render_ui`

- **Calculators & simulators**: mortgage/savings/tip/budget calculators, recipe scalers, unit/timezone converters (`slider`, `stepper`, `input`, `select` + `{{ expr }}`).
- **Side-by-side comparisons**: comparing 2–4 cities, plans, libraries, or options (`grid` of `card` + `metric` + `kv` + `callout`).
- **Interactive data**: bar/line/area/donut charts with click-to-inspect (`chart` + `bind`), sortable/searchable `table`.
- **Revision diffs & step-by-step guides**: `diff` for text/draft edits, `timeline` for multi-step workflows or itineraries.
- **Actionable follow-ups**: `button` with `{ "type": "send", "prompt": "..." }` so clicking a card choice continues the conversation seamlessly.
- **Custom visuals (escape hatch)**: `html` for bespoke SVG/Canvas diagrams, physics/orbit simulations, or interactive maps that primitives cannot express.

## Authoring workflow

1. Call `render_ui` with a compact declarative spec (`title`, optional `subtitle`, `state`, and `root` or `children`).
2. In your final assistant reply, put the returned `media_tag` (`MEDIA:/.../*.iui.json`) on its own line (or `directive` `::iui{id="..."}`).
3. Add 1–2 concise sentences of prose around the widget so non-Desktop surfaces (CLI/TUI/messaging) also get the core answer.

## Primitives quick reference

- **Layout**: `stack` (`direction: "vertical"|"horizontal"`, `gap`, `align`, `wrap`, `children`), `grid` (`columns: 1..4`, `children`), `card` (`title`, `subtitle`, `badge`, `tone`, `children`), `tabs` (`bind?`, `tabs: [{ id, label, children }]`), `divider`
- **Content**: `heading` (`text`, `level: 1..3`), `text` (`content`, `tone`, `size: "sm"|"md"|"lg"`, `mono`), `callout` (`title`, `content`, `tone: "info"|"success"|"warning"|"danger"`), `badge` (`label`, `tone`), `kv` (`items: [{ label, value, tone? }]`)
- **Data**: `metric` (`label`, `value`, `delta?`, `deltaTone?`, `hint?`), `progress` (`label`, `value`, `max`, `tone`), `table` (`columns`, `rows`, `sortable`, `searchable`), `chart` (`chartType: "bar"|"line"|"area"|"donut"`, `title`, `unit`, `bind?`, `data: [{ label, value, detail?, color? }]`), `diff` (`title`, `before`, `after`, `beforeLabel`, `afterLabel`), `timeline` (`steps: [{ title, subtitle?, detail?, status: "done"|"active"|"upcoming" }]`, `bind?`)
- **Controls**: `slider` (`bind`, `label`, `min`, `max`, `step`, `unit`), `stepper` (`bind`, `label`, `min`, `max`, `step`, `unit`), `input` (`bind`, `label`, `placeholder`, `inputType: "text"|"number"`), `select` (`bind`, `label`, `options`, `variant: "segmented"|"dropdown"`), `toggle` (`bind`, `label`, `description`), `button` (`label`, `variant: "primary"|"secondary"|"ghost"|"danger"`, `action` or `actions`)
- **Escape hatch**: `html` (`code`, `title`, `height`) — exposes `window.hermes.send(prompt)` and `data-hermes-send="..."` plus theme CSS vars (`--fg`, `--muted`, `--card`, `--border`, `--accent`).

## Reactive expressions (`{{ ... }}`)

Any string prop (and `metric.value`, `progress.value`, `visible`, `set.value`, `send.prompt`) supports safe expressions over `state`:

- Operators: `+ - * / % ** == != < <= > >= && || ! ? :`
- Helpers: `round(x, d)`, `floor(x)`, `ceil(x)`, `abs(x)`, `min(...)`, `max(...)`, `clamp(x, lo, hi)`, `fixed(x, d)`, `currency(x, "$")`, `percent(x, d)`, `pow(a, b)`, `sqrt(x)`, `sum(arr)`, `avg(arr)`, `len(x)`, `fmt(n)`

## Minimal example (Recipe Scaler)

```json
{
  "title": "Bagel Recipe Scaler",
  "subtitle": "Adjust the count to scale ingredients live.",
  "state": { "bagels": 7 },
  "children": [
    { "type": "stepper", "bind": "bagels", "label": "Bagels", "min": 1, "max": 24, "step": 1 },
    {
      "type": "kv",
      "items": [
        { "label": "Bread flour", "value": "{{ round(225 * bagels / 3) }} g" },
        { "label": "Water", "value": "{{ round(135 * bagels / 3) }} g" },
        { "label": "Salt", "value": "{{ round(6 * bagels / 3, 1) }} g" }
      ]
    },
    {
      "type": "button",
      "label": "Generate step-by-step baking schedule",
      "variant": "primary",
      "action": { "type": "send", "prompt": "Give me a step-by-step baking schedule for {{ bagels }} bagels." }
    }
  ]
}
```
