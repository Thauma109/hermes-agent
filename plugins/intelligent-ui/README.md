# Intelligent UI (`intelligent-ui`)

Inline Generative / Intelligent UI plugin for **Hermes Agent** + **Hermes Desktop**.

Lets the agent answer with **native, interactive, stateful UI cards** directly inside the conversation (comparisons, calculators/simulators, interactive charts, sortable/searchable tables, word-level diffs, timelines, and actionable follow-up buttons) — plus an isolated `<iframe sandbox="allow-scripts">` HTML escape hatch with bidirectional `window.hermes.send()` talk-back.

Zero changes to Hermes core — shipped as a single self-contained unified package (Python tool + bundled Skill + FastAPI render store + Desktop runtime plugin).

## Architecture

```
plugins/intelligent-ui/
├── plugin.yaml                       # Unified manifest (provides render_ui tool)
├── __init__.py                       # Registers render_ui tool & intelligent-ui skill
├── schema.py                         # Strict spec validator, normalizer, HTML sandbox wrapper, text fallback
├── store.py                          # Profile-scoped .iui.json persistence (get_hermes_home())
├── skills/intelligent-ui/SKILL.md    # Authoring guide for the model
├── dashboard/
│   ├── manifest.json                 # Mounts /api/plugins/intelligent-ui/
│   └── plugin_api.py                 # GET /renders & GET /renders/{id}
└── desktop/
    └── plugin.js                     # Self-contained ESM renderer (zero eval, zero build step)
```

### How rendering & talk-back work

1. **Model calls `render_ui(spec)`** with a compact JSON tree (`state` + `root` / `children`) or an `html` escape hatch.
2. **Backend validates & persists** the normalized spec to `<HERMES_HOME>/plugin-data/intelligent-ui/renders/<id>.iui.json` and returns `media_tag` (`MEDIA:<path>`), `directive` (`::iui{id="<id>"}`), and a Markdown `text_fallback` for CLI/TUI/messaging platforms.
3. **Hermes Desktop renders inline** through:
   - `TOOL_MEDIA_RENDERER_AREA` (`tools: ['render_ui']`) when the reply includes `MEDIA:<path>` (renders instantaneously from tool result or decodes via `file.resolveUrl()`, works on local & remote backends).
   - `TRANSCRIPT_DIRECTIVE_AREA` (`name: 'iui'`) when the reply includes `::iui{id="<id>"}` (fetches via `ctx.rest`).
4. **Interactive state & talk-back**:
   - Sliders, steppers, inputs, selects, toggles, tabs, and clickable charts update local state live via a safe, zero-`eval` recursive-descent expression parser (`{{ round(75 * bagels) }}`).
   - Action buttons (`{ type: "send", prompt: "..." }`) and HTML widgets (`window.hermes.send(...)`) send structured follow-up prompts back to the owning chat via `host.composer.submit(sessionId, prompt)`.

## Local Development & Testing

### 1. Link into your Hermes profile for live hot-reload

```bash
ln -s "$(pwd)/plugins/intelligent-ui" ~/.hermes/plugins/intelligent-ui
```

Then:
1. Enable **`intelligent-ui`** in `~/.hermes/config.yaml` (`plugins.enabled`) or in **Hermes Desktop → Capabilities → Plugins** (toggle both the Agent half and the Desktop half on).
2. Open the built-in **Interactive Gallery & Live Spec Playground** anytime via **`⌘K` → `Intelligent UI: Open Gallery & Playground`** to preview every primitive and edit specs live.
3. Ask Hermes in a Desktop chat: *"Build an interactive mortgage calculator with sliders for loan amount, interest rate, and term"* or *"Compare Seattle vs Portland weather side-by-side"*.

### 2. Run automated tests & Hermes admission validator

```bash
# Python unit, integration, profile-isolation, and plugin-validator tests
scripts/run_tests.sh tests/plugins/test_intelligent_ui.py

# Desktop ESM engine & registration tests (Node 22 built-in test runner)
node --test plugins/intelligent-ui/tests/test_desktop_plugin.mjs

# Official Hermes plugin admission check
uv run python -m hermes_cli.main plugins validate plugins/intelligent-ui
```

## Extracting for `plugin-catalog` (Upstream Contribution)

Because `plugins/intelligent-ui/` has zero imports of private Hermes internals and touches no core files, this folder can be published as a standalone repository (`hermes-intelligent-ui`) and submitted directly to `plugin-catalog/` once verified locally.
