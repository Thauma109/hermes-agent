"""Intelligent UI plugin — registers the ``render_ui`` tool and bundled authoring skill.

Works out of the box with Hermes Desktop's ``TOOL_MEDIA_RENDERER_AREA`` (when the model emits
the returned ``MEDIA:<path>`` line) and ``TRANSCRIPT_DIRECTIVE_AREA`` (when the model emits
``::iui{id="<id>"}``), while returning a clean Markdown fallback summary for CLI/TUI/messaging.
"""

from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Any

from .schema import (
    ALLOWED_ACTION_TYPES,
    ALLOWED_CHART_TYPES,
    NODE_TYPES,
    SpecValidationError,
    summarize_spec_text,
    validate_and_normalize_spec,
)
from .store import DEFAULT_MAX_RENDERS, generate_render_id, save_render

logger = logging.getLogger(__name__)

_PLUGIN_DIR = Path(__file__).resolve().parent
_SKILL_PATH = _PLUGIN_DIR / "skills" / "intelligent-ui" / "SKILL.md"

RENDER_UI_SCHEMA: dict[str, Any] = {
    "name": "render_ui",
    "description": (
        "Render an inline interactive Intelligent UI card directly inside the Hermes Desktop "
        "conversation. Use when visuals or interactive controls communicate better than plain "
        "text: side-by-side comparisons, calculators/simulators with sliders or steppers, "
        "interactive charts, sortable tables, text diffs, timelines, or checklists. "
        "Prefer compact declarative primitives (`root` + `state` with `{{ expr }}` bindings); "
        "use the `html` escape hatch only for custom canvas/SVG visuals that primitives cannot "
        "express. After calling this tool, include the returned `media_tag` line (or `directive`) "
        "verbatim in your reply so Desktop paints the widget inline."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "title": {
                "type": "string",
                "description": "Concise header title for the card.",
            },
            "subtitle": {
                "type": "string",
                "description": "Optional one-line subtitle or takeaway.",
            },
            "state": {
                "type": "object",
                "description": (
                    "Initial reactive client-side state (numbers, strings, booleans, arrays). "
                    "Interpolate anywhere in text/metric/progress values with `{{ expr }}`, "
                    "e.g. `{{ round(amount * rate / 12, 2) }}`."
                ),
            },
            "root": {
                "type": "object",
                "description": (
                    "Root UI node `{type, ...}`. Supported node types: "
                    f"{', '.join(sorted(NODE_TYPES))}. "
                    f"Chart types: {', '.join(sorted(ALLOWED_CHART_TYPES))}. "
                    f"Button action types: {', '.join(sorted(ALLOWED_ACTION_TYPES))}."
                ),
            },
            "children": {
                "type": "array",
                "items": {"type": "object"},
                "description": "Shorthand vertical stack of child nodes when you omit `root`.",
            },
            "html": {
                "type": "string",
                "description": (
                    "Escape hatch: raw interactive HTML/CSS/JS fragment or document rendered in "
                    "an isolated sandboxed iframe with theme variables and `window.hermes.send(prompt)`."
                ),
            },
            "height": {
                "type": "integer",
                "description": "Initial height in pixels when using the `html` escape hatch (120-1200).",
            },
        },
        "required": [],
    },
}


def _make_render_handler(config: dict[str, Any]):
    max_stored = int(config.get("max_stored_renders", DEFAULT_MAX_RENDERS))
    allow_html = bool(config.get("allow_html_escape_hatch", True))

    def _handle_render_ui(args: dict[str, Any], **_kwargs: Any) -> str:
        render_id = generate_render_id()
        try:
            spec = validate_and_normalize_spec(args or {}, render_id=render_id, allow_html=allow_html)
            path = save_render(spec, max_stored=max_stored)
        except SpecValidationError as exc:
            return json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False)
        except Exception as exc:  # pragma: no cover - defensive I/O guard
            logger.exception("intelligent-ui: failed to save render")
            return json.dumps({"ok": False, "error": f"failed to persist UI spec: {exc}"}, ensure_ascii=False)

        media_tag = f"MEDIA:{path}"
        directive = f'::iui{{id="{render_id}"}}'
        return json.dumps(
            {
                "ok": True,
                "render_id": render_id,
                "path": str(path),
                "media_tag": media_tag,
                "directive": directive,
                "spec": spec,
                "text_fallback": summarize_spec_text(spec),
                "instruction": (
                    f"Include `{media_tag}` on its own line in your final response to render this "
                    f"interactive UI inline in Hermes Desktop (or `{directive}` when REST is enabled)."
                ),
            },
            ensure_ascii=False,
        )

    return _handle_render_ui


def _read_config(ctx) -> dict[str, Any]:
    if not hasattr(ctx, "get_config"):
        return {}
    return {
        "max_stored_renders": ctx.get_config("max_stored_renders", DEFAULT_MAX_RENDERS),
        "allow_html_escape_hatch": ctx.get_config("allow_html_escape_hatch", True),
    }


def register(ctx) -> None:
    """Register the ``render_ui`` tool and bundled Intelligent UI authoring skill."""
    config = _read_config(ctx)
    ctx.register_tool(
        name="render_ui",
        toolset="intelligent_ui",
        schema=RENDER_UI_SCHEMA,
        handler=_make_render_handler(config),
        description="Render inline interactive Intelligent UI cards in Hermes Desktop.",
        emoji="✨",
    )
    if _SKILL_PATH.is_file() and hasattr(ctx, "register_skill"):
        ctx.register_skill(
            name="intelligent-ui",
            path=_SKILL_PATH,
            description=(
                "Compose inline interactive Intelligent UI cards (comparisons, calculators, "
                "charts, tables, diffs, timelines, HTML sandboxes) with render_ui."
            ),
            frontmatter={
                "name": "intelligent-ui",
                "description": "Author inline interactive Intelligent UI cards using render_ui.",
            },
        )
