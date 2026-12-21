"""Schema validation, normalization, sandbox wrapping, and text fallback for Intelligent UI.

Keeps model-authored UI specs small, forgiving, and bounded:
- Validates node types, depth, node count, and state primitives.
- Normalizes convenient shorthands (e.g. string options -> ``{label, value}``) so the model
  spends tokens on content rather than boilerplate.
- Wraps optional ``html`` escape-hatch nodes into a self-contained sandboxed document with
  theme variables, ResizeObserver height sync, and a rate-limited ``window.hermes.send()``
  postMessage bridge (so ``desktop/plugin.js`` stays free of raw script literals).
- Renders a readable plain-text / Markdown fallback summary for non-Desktop surfaces (CLI,
  TUI, messaging platforms).
"""

from __future__ import annotations

import html as _html
import json
import re
from typing import Any

SPEC_VERSION = 1
MAX_DEPTH = 10
MAX_NODES = 160
MAX_STATE_KEYS = 64
MAX_HTML_BYTES = 128 * 1024
MAX_SPEC_BYTES = 256 * 1024

ALLOWED_TONES = frozenset({"default", "muted", "accent", "info", "success", "warning", "danger"})
ALLOWED_CHART_TYPES = frozenset({"bar", "line", "area", "donut"})
ALLOWED_BUTTON_VARIANTS = frozenset({"primary", "secondary", "ghost", "danger"})
ALLOWED_ACTION_TYPES = frozenset({"set", "toggle", "reset", "send", "insert", "copy"})

NODE_TYPES = frozenset({
    # Layout
    "stack", "grid", "card", "tabs", "divider",
    # Typography & content
    "heading", "text", "callout", "badge", "kv",
    # Data & visualization
    "metric", "progress", "table", "chart", "diff", "timeline",
    # Interactive controls
    "slider", "stepper", "input", "select", "toggle", "button",
    # Escape hatch
    "html",
})

_KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")
_RENDER_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{3,47}$")


class SpecValidationError(ValueError):
    """Raised when a model-authored UI spec is malformed or violates safety bounds."""


def is_valid_render_id(render_id: str) -> bool:
    return isinstance(render_id, str) and bool(_RENDER_ID_RE.match(render_id))


def _clamp_int(value: Any, lo: int, hi: int, default: int) -> int:
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return default
    return max(lo, min(hi, parsed))


def _clamp_float(value: Any, lo: float, hi: float, default: float) -> float:
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return default
    if parsed != parsed:  # NaN
        return default
    return max(lo, min(hi, parsed))


def _clean_tone(value: Any, default: str = "default") -> str:
    s = str(value or default).strip().lower()
    return s if s in ALLOWED_TONES else default


def _validate_state_value(val: Any, depth: int = 0) -> Any:
    if depth > 4:
        raise SpecValidationError("state nesting depth exceeds limit (4).")
    if val is None or isinstance(val, (bool, int, float, str)):
        return val
    if isinstance(val, list):
        if len(val) > 200:
            raise SpecValidationError("state array exceeds 200 items.")
        return [_validate_state_value(item, depth + 1) for item in val]
    if isinstance(val, dict):
        if len(val) > 64:
            raise SpecValidationError("state object exceeds 64 keys.")
        return {str(k)[:64]: _validate_state_value(v, depth + 1) for k, v in val.items()}
    raise SpecValidationError(f"unsupported state value type: {type(val).__name__}")


def _normalize_state(raw: Any) -> dict[str, Any]:
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise SpecValidationError("state must be an object mapping variable names to initial values.")
    if len(raw) > MAX_STATE_KEYS:
        raise SpecValidationError(f"state has too many keys (max {MAX_STATE_KEYS}).")
    out: dict[str, Any] = {}
    for k, v in raw.items():
        key = str(k).strip()
        if not _KEY_RE.match(key):
            raise SpecValidationError(f"invalid state key {k!r}; use [A-Za-z_][A-Za-z0-9_]*.")
        out[key] = _validate_state_value(v)
    return out


def _normalize_action(raw: Any) -> dict[str, Any]:
    if isinstance(raw, str):
        return {"type": "send", "prompt": raw}
    if not isinstance(raw, dict):
        raise SpecValidationError("action must be an object or prompt string.")
    act_type = str(raw.get("type") or "").strip().lower()
    if act_type not in ALLOWED_ACTION_TYPES:
        raise SpecValidationError(f"unsupported action type {act_type!r}; allowed: {', '.join(sorted(ALLOWED_ACTION_TYPES))}.")
    if act_type == "set":
        key = str(raw.get("key") or "").strip()
        if not _KEY_RE.match(key):
            raise SpecValidationError("set action requires a valid state key.")
        return {"type": "set", "key": key, "value": _validate_state_value(raw.get("value"))}
    if act_type == "toggle":
        key = str(raw.get("key") or "").strip()
        if not _KEY_RE.match(key):
            raise SpecValidationError("toggle action requires a valid state key.")
        return {"type": "toggle", "key": key}
    if act_type == "reset":
        return {"type": "reset"}
    if act_type == "send":
        prompt = str(raw.get("prompt") or raw.get("text") or "").strip()
        if not prompt:
            raise SpecValidationError("send action requires a non-empty prompt.")
        return {"type": "send", "prompt": prompt[:500]}
    text = str(raw.get("text") or raw.get("prompt") or "").strip()
    if not text:
        raise SpecValidationError(f"{act_type} action requires non-empty text.")
    return {"type": act_type, "text": text[:2000]}


def _normalize_actions(node: dict[str, Any]) -> list[dict[str, Any]]:
    raw_list = node.get("actions")
    if raw_list is not None:
        if not isinstance(raw_list, list) or not raw_list:
            raise SpecValidationError("button.actions must be a non-empty list.")
        return [_normalize_action(a) for a in raw_list[:8]]
    if "action" in node and node["action"] is not None:
        return [_normalize_action(node["action"])]
    return []


def build_sandbox_html(code: str, frame_id: str, title: str = "Widget") -> str:
    """Wrap raw HTML fragment/document with theme token sync, auto-height, and talk-back bridge."""
    encoded_bytes = len(code.encode("utf-8", errors="ignore"))
    if encoded_bytes > MAX_HTML_BYTES:
        raise SpecValidationError(f"html node exceeds {MAX_HTML_BYTES} bytes.")

    safe_title = _html.escape(title or "Widget", quote=True)
    safe_fid = json.dumps(frame_id)
    bridge = (
        "<style>"
        ":root{color-scheme:light dark;--bg:transparent;--fg:#18181b;--muted:#71717a;"
        "--card:#f4f4f5;--border:rgba(127,127,127,0.22);--accent:#6366f1;}"
        "*{box-sizing:border-box}"
        "html,body{margin:0;padding:0;background:var(--bg);color:var(--fg);"
        "font-family:var(--font-sans,system-ui,-apple-system,sans-serif);}"
        "</style>"
        "<script>(function(){"
        f"var FID={safe_fid};var lastSent=0;var MAX=500;"
        "function post(kind,extra){try{parent.postMessage(Object.assign({__hermesIui:true,frameId:FID,kind:kind},extra||{}),'*');}catch(_e){}}"
        "function reportHeight(){var h=Math.max(document.documentElement.scrollHeight||0,document.body?document.body.scrollHeight:0);if(h>0)post('height',{height:Math.min(Math.ceil(h),1600)});}"
        "window.addEventListener('message',function(ev){var d=ev.data;if(!d||!d.__hermesIuiTheme||d.frameId!==FID)return;"
        "var r=document.documentElement;if(d.scheme)r.style.colorScheme=d.scheme;"
        "if(d.vars){Object.keys(d.vars).forEach(function(k){if(d.vars[k])r.style.setProperty(k,d.vars[k]);});}"
        "reportHeight();});"
        "window.hermes={maxLength:MAX,send:function(prompt){"
        "var text=typeof prompt==='string'?prompt.trim():'';"
        "if(!text)return Promise.resolve({ok:false,error:'invalid'});"
        "if(text.length>MAX)return Promise.resolve({ok:false,error:'too_long',maxLength:MAX});"
        "var now=Date.now();if(now-lastSent<1000)return Promise.resolve({ok:false,error:'throttled',retryAfterMs:1000-(now-lastSent)});"
        "lastSent=now;post('send',{prompt:text});return Promise.resolve({ok:true});}};"
        "document.addEventListener('click',function(ev){var t=ev.target&&ev.target.closest?ev.target.closest('[data-hermes-send]'):null;"
        "if(t){var msg=t.getAttribute('data-hermes-send');if(msg)window.hermes.send(msg);}});"
        "if(typeof ResizeObserver!=='undefined'){var ro=new ResizeObserver(reportHeight);"
        "window.addEventListener('DOMContentLoaded',function(){if(document.body)ro.observe(document.body);reportHeight();});}"
        "window.addEventListener('load',function(){reportHeight();post('ready',{});});"
        "})();</script>"
    )

    if re.search(r"<html[\s>]|<!doctype\s+html", code, re.IGNORECASE):
        if re.search(r"</head>", code, re.IGNORECASE):
            return re.sub(r"</head>", lambda _: bridge + "</head>", code, count=1, flags=re.IGNORECASE)
        if re.search(r"<body[^>]*>", code, re.IGNORECASE):
            return re.sub(r"(<body[^>]*>)", lambda m: m.group(1) + bridge, code, count=1, flags=re.IGNORECASE)
        return bridge + code

    return (
        "<!doctype html><html><head><meta charset=\"utf-8\">"
        f"<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>{safe_title}</title>"
        f"{bridge}</head><body>{code}</body></html>"
    )


class _NodeNormalizer:
    """Stateful bounded normalizer tracking node budget and frame counter."""

    def __init__(self, *, allow_html: bool, render_id: str) -> None:
        self.allow_html = allow_html
        self.render_id = render_id
        self.count = 0
        self.html_frames = 0

    def normalize(self, raw: Any, depth: int = 0) -> dict[str, Any]:
        if depth > MAX_DEPTH:
            raise SpecValidationError(f"UI tree exceeds max depth ({MAX_DEPTH}).")
        if not isinstance(raw, dict):
            raise SpecValidationError("each UI node must be an object with a 'type' field.")
        self.count += 1
        if self.count > MAX_NODES:
            raise SpecValidationError(f"UI tree exceeds max node count ({MAX_NODES}).")

        node_type = str(raw.get("type") or "").strip().lower()
        if node_type not in NODE_TYPES:
            raise SpecValidationError(f"unknown node type {node_type!r}. Supported: {', '.join(sorted(NODE_TYPES))}.")

        handler = _NODE_HANDLERS.get(node_type)
        out = handler(self, raw, depth) if handler else {"type": node_type}
        if raw.get("visible") is not None:
            out["visible"] = str(raw["visible"]) if isinstance(raw["visible"], str) else bool(raw["visible"])
        return out

    def children(self, raw: Any, depth: int) -> list[dict[str, Any]]:
        if raw is None:
            return []
        if not isinstance(raw, list):
            raise SpecValidationError("children must be an array of UI nodes.")
        return [self.normalize(child, depth + 1) for child in raw]


def _norm_stack(ctx: _NodeNormalizer, raw: dict[str, Any], depth: int) -> dict[str, Any]:
    direction = str(raw.get("direction") or "vertical").strip().lower()
    if direction not in ("vertical", "horizontal"):
        direction = "vertical"
    align = str(raw.get("align") or "stretch").strip().lower()
    if align not in ("start", "center", "end", "stretch", "baseline"):
        align = "stretch"
    return {
        "type": "stack",
        "direction": direction,
        "gap": _clamp_int(raw.get("gap"), 0, 32, 10),
        "align": align,
        "wrap": bool(raw.get("wrap", direction == "horizontal")),
        "children": ctx.children(raw.get("children"), depth),
    }


def _norm_grid(ctx: _NodeNormalizer, raw: dict[str, Any], depth: int) -> dict[str, Any]:
    return {
        "type": "grid",
        "columns": _clamp_int(raw.get("columns"), 1, 4, 2),
        "gap": _clamp_int(raw.get("gap"), 0, 32, 10),
        "children": ctx.children(raw.get("children"), depth),
    }


def _norm_card(ctx: _NodeNormalizer, raw: dict[str, Any], depth: int) -> dict[str, Any]:
    out: dict[str, Any] = {
        "type": "card",
        "tone": _clean_tone(raw.get("tone"), "default"),
        "children": ctx.children(raw.get("children"), depth),
    }
    for field in ("title", "subtitle", "badge"):
        if raw.get(field) is not None:
            out[field] = str(raw[field])
    return out


def _norm_tabs(ctx: _NodeNormalizer, raw: dict[str, Any], depth: int) -> dict[str, Any]:
    raw_tabs = raw.get("tabs")
    if not isinstance(raw_tabs, list) or not raw_tabs:
        raise SpecValidationError("tabs node requires a non-empty 'tabs' array.")
    tabs = []
    for idx, tab in enumerate(raw_tabs[:12]):
        if not isinstance(tab, dict):
            raise SpecValidationError(f"tabs[{idx}] must be an object.")
        tid = str(tab.get("id") or f"tab-{idx}").strip()
        label = str(tab.get("label") or tid)
        tabs.append({"id": tid, "label": label, "children": ctx.children(tab.get("children"), depth)})
    out: dict[str, Any] = {"type": "tabs", "tabs": tabs}
    if raw.get("bind"):
        bind = str(raw["bind"]).strip()
        if _KEY_RE.match(bind):
            out["bind"] = bind
    return out


def _norm_heading(_ctx: _NodeNormalizer, raw: dict[str, Any], _depth: int) -> dict[str, Any]:
    return {
        "type": "heading",
        "text": str(raw.get("text") or raw.get("content") or ""),
        "level": _clamp_int(raw.get("level"), 1, 3, 2),
    }


def _norm_text(_ctx: _NodeNormalizer, raw: dict[str, Any], _depth: int) -> dict[str, Any]:
    size = str(raw.get("size") or "md").strip().lower()
    if size not in ("sm", "md", "lg"):
        size = "md"
    return {
        "type": "text",
        "content": str(raw.get("content") if raw.get("content") is not None else raw.get("text", "")),
        "tone": _clean_tone(raw.get("tone"), "default"),
        "size": size,
        "mono": bool(raw.get("mono", False)),
    }


def _norm_callout(_ctx: _NodeNormalizer, raw: dict[str, Any], _depth: int) -> dict[str, Any]:
    return {
        "type": "callout",
        "title": str(raw.get("title") or ""),
        "content": str(raw.get("content") if raw.get("content") is not None else raw.get("text", "")),
        "tone": _clean_tone(raw.get("tone"), "info"),
    }


def _norm_badge(_ctx: _NodeNormalizer, raw: dict[str, Any], _depth: int) -> dict[str, Any]:
    return {
        "type": "badge",
        "label": str(raw.get("label") or raw.get("text") or ""),
        "tone": _clean_tone(raw.get("tone"), "accent"),
    }


def _norm_kv(_ctx: _NodeNormalizer, raw: dict[str, Any], _depth: int) -> dict[str, Any]:
    raw_items = raw.get("items")
    if not isinstance(raw_items, list):
        raise SpecValidationError("kv node requires an 'items' array.")
    items = []
    for item in raw_items[:40]:
        if isinstance(item, dict):
            items.append({
                "label": str(item.get("label") or item.get("key") or ""),
                "value": str(item.get("value") if item.get("value") is not None else ""),
                "tone": _clean_tone(item.get("tone"), "default"),
            })
    return {"type": "kv", "items": items}


def _norm_metric(_ctx: _NodeNormalizer, raw: dict[str, Any], _depth: int) -> dict[str, Any]:
    out: dict[str, Any] = {
        "type": "metric",
        "label": str(raw.get("label") or ""),
        "value": str(raw.get("value") if raw.get("value") is not None else ""),
    }
    if raw.get("delta") is not None:
        out["delta"] = str(raw["delta"])
        out["deltaTone"] = _clean_tone(raw.get("deltaTone") or raw.get("delta_tone"), "default")
    if raw.get("hint") is not None:
        out["hint"] = str(raw["hint"])
    return out


def _norm_progress(_ctx: _NodeNormalizer, raw: dict[str, Any], _depth: int) -> dict[str, Any]:
    return {
        "type": "progress",
        "label": str(raw.get("label") or ""),
        "value": raw.get("value", 0),
        "max": raw.get("max", 100),
        "showValue": bool(raw.get("showValue", raw.get("show_value", True))),
        "tone": _clean_tone(raw.get("tone"), "accent"),
    }


def _norm_table(_ctx: _NodeNormalizer, raw: dict[str, Any], _depth: int) -> dict[str, Any]:
    raw_cols = raw.get("columns")
    if not isinstance(raw_cols, list) or not raw_cols:
        raise SpecValidationError("table node requires a non-empty 'columns' array.")
    columns = []
    for idx, col in enumerate(raw_cols[:20]):
        if isinstance(col, str):
            columns.append({"key": col, "label": col, "align": "left"})
        elif isinstance(col, dict):
            key = str(col.get("key") or col.get("label") or f"col_{idx}")
            align = str(col.get("align") or "left").lower()
            columns.append({
                "key": key,
                "label": str(col.get("label") or key),
                "align": align if align in ("left", "center", "right") else "left",
            })
    raw_rows = raw.get("rows")
    rows: list[dict[str, Any]] = []
    if isinstance(raw_rows, list):
        for row in raw_rows[:200]:
            if isinstance(row, dict):
                rows.append({str(k): v for k, v in row.items()})
            elif isinstance(row, list):
                rows.append({columns[i]["key"]: row[i] for i in range(min(len(columns), len(row)))})
    return {
        "type": "table",
        "columns": columns,
        "rows": rows,
        "sortable": bool(raw.get("sortable", True)),
        "searchable": bool(raw.get("searchable", len(rows) >= 6)),
        "compact": bool(raw.get("compact", False)),
    }


def _norm_chart(_ctx: _NodeNormalizer, raw: dict[str, Any], _depth: int) -> dict[str, Any]:
    chart_type = str(raw.get("chartType") or raw.get("chart_type") or "bar").strip().lower()
    if chart_type not in ALLOWED_CHART_TYPES:
        chart_type = "bar"
    raw_data = raw.get("data")
    if not isinstance(raw_data, list) or not raw_data:
        raise SpecValidationError("chart node requires a non-empty 'data' array.")
    data = []
    for idx, pt in enumerate(raw_data[:60]):
        if isinstance(pt, dict):
            item: dict[str, Any] = {
                "label": str(pt.get("label") or f"#{idx + 1}"),
                "value": pt.get("value", 0),
            }
            if pt.get("color"):
                item["color"] = str(pt["color"])
            if pt.get("detail") is not None:
                item["detail"] = str(pt["detail"])
            data.append(item)
    out: dict[str, Any] = {
        "type": "chart",
        "chartType": chart_type,
        "title": str(raw.get("title") or ""),
        "unit": str(raw.get("unit") or ""),
        "height": _clamp_int(raw.get("height"), 120, 420, 200),
        "data": data,
    }
    if raw.get("bind"):
        bind = str(raw["bind"]).strip()
        if _KEY_RE.match(bind):
            out["bind"] = bind
    return out


def _norm_diff(_ctx: _NodeNormalizer, raw: dict[str, Any], _depth: int) -> dict[str, Any]:
    return {
        "type": "diff",
        "title": str(raw.get("title") or ""),
        "before": str(raw.get("before") or ""),
        "after": str(raw.get("after") or ""),
        "beforeLabel": str(raw.get("beforeLabel") or raw.get("before_label") or "Original"),
        "afterLabel": str(raw.get("afterLabel") or raw.get("after_label") or "Revised"),
    }


def _norm_timeline(_ctx: _NodeNormalizer, raw: dict[str, Any], _depth: int) -> dict[str, Any]:
    raw_steps = raw.get("steps")
    if not isinstance(raw_steps, list) or not raw_steps:
        raise SpecValidationError("timeline node requires a non-empty 'steps' array.")
    steps = []
    for step in raw_steps[:30]:
        if isinstance(step, str):
            steps.append({"title": step, "subtitle": "", "detail": "", "status": "upcoming"})
        elif isinstance(step, dict):
            status = str(step.get("status") or "upcoming").strip().lower()
            if status not in ("done", "active", "upcoming"):
                status = "upcoming"
            steps.append({
                "title": str(step.get("title") or ""),
                "subtitle": str(step.get("subtitle") or ""),
                "detail": str(step.get("detail") or ""),
                "status": status,
            })
    out: dict[str, Any] = {"type": "timeline", "steps": steps}
    if raw.get("bind"):
        bind = str(raw["bind"]).strip()
        if _KEY_RE.match(bind):
            out["bind"] = bind
    return out


def _require_bind(raw: dict[str, Any], node_type: str) -> str:
    bind = str(raw.get("bind") or "").strip()
    if not _KEY_RE.match(bind):
        raise SpecValidationError(f"{node_type} node requires a valid 'bind' state key.")
    return bind


def _norm_slider(_ctx: _NodeNormalizer, raw: dict[str, Any], _depth: int) -> dict[str, Any]:
    lo = _clamp_float(raw.get("min"), -1e9, 1e9, 0.0)
    hi = _clamp_float(raw.get("max"), -1e9, 1e9, 100.0)
    if hi <= lo:
        hi = lo + 100.0
    step = _clamp_float(raw.get("step"), 1e-6, hi - lo, 1.0)
    return {
        "type": "slider",
        "bind": _require_bind(raw, "slider"),
        "label": str(raw.get("label") or ""),
        "min": lo,
        "max": hi,
        "step": step,
        "unit": str(raw.get("unit") or ""),
        "showValue": bool(raw.get("showValue", raw.get("show_value", True))),
    }


def _norm_stepper(_ctx: _NodeNormalizer, raw: dict[str, Any], _depth: int) -> dict[str, Any]:
    lo = _clamp_float(raw.get("min"), -1e9, 1e9, 0.0)
    hi = max(_clamp_float(raw.get("max"), -1e9, 1e9, 100.0), lo)
    step = _clamp_float(raw.get("step"), 1e-6, 1e9, 1.0)
    return {
        "type": "stepper",
        "bind": _require_bind(raw, "stepper"),
        "label": str(raw.get("label") or ""),
        "min": lo,
        "max": hi,
        "step": step,
        "unit": str(raw.get("unit") or ""),
    }


def _norm_input(_ctx: _NodeNormalizer, raw: dict[str, Any], _depth: int) -> dict[str, Any]:
    input_type = str(raw.get("inputType") or raw.get("input_type") or "text").strip().lower()
    if input_type not in ("text", "number"):
        input_type = "text"
    return {
        "type": "input",
        "bind": _require_bind(raw, "input"),
        "label": str(raw.get("label") or ""),
        "placeholder": str(raw.get("placeholder") or ""),
        "inputType": input_type,
    }


def _norm_select(_ctx: _NodeNormalizer, raw: dict[str, Any], _depth: int) -> dict[str, Any]:
    raw_opts = raw.get("options")
    if not isinstance(raw_opts, list) or not raw_opts:
        raise SpecValidationError("select node requires a non-empty 'options' array.")
    options = []
    for opt in raw_opts[:40]:
        if isinstance(opt, dict):
            val = opt.get("value", opt.get("label", ""))
            options.append({"label": str(opt.get("label") or val), "value": val})
        else:
            options.append({"label": str(opt), "value": opt})
    variant = str(raw.get("variant") or ("segmented" if len(options) <= 5 else "dropdown")).strip().lower()
    if variant not in ("dropdown", "segmented"):
        variant = "dropdown"
    return {
        "type": "select",
        "bind": _require_bind(raw, "select"),
        "label": str(raw.get("label") or ""),
        "options": options,
        "variant": variant,
    }


def _norm_toggle(_ctx: _NodeNormalizer, raw: dict[str, Any], _depth: int) -> dict[str, Any]:
    return {
        "type": "toggle",
        "bind": _require_bind(raw, "toggle"),
        "label": str(raw.get("label") or ""),
        "description": str(raw.get("description") or ""),
    }


def _norm_button(_ctx: _NodeNormalizer, raw: dict[str, Any], _depth: int) -> dict[str, Any]:
    variant = str(raw.get("variant") or "primary").strip().lower()
    if variant not in ALLOWED_BUTTON_VARIANTS:
        variant = "primary"
    return {
        "type": "button",
        "label": str(raw.get("label") or "Action"),
        "variant": variant,
        "actions": _normalize_actions(raw),
    }


def _norm_html(ctx: _NodeNormalizer, raw: dict[str, Any], _depth: int) -> dict[str, Any]:
    if not ctx.allow_html:
        raise SpecValidationError("html escape-hatch nodes are disabled in plugin config.")
    code = str(raw.get("code") or raw.get("html") or "").strip()
    if not code:
        raise SpecValidationError("html node requires a non-empty 'code' string.")
    ctx.html_frames += 1
    frame_id = f"{ctx.render_id}-f{ctx.html_frames}"
    title = str(raw.get("title") or "Interactive Widget")
    return {
        "type": "html",
        "title": title,
        "frameId": frame_id,
        "height": _clamp_int(raw.get("height"), 120, 1200, 320),
        "sandboxHtml": build_sandbox_html(code, frame_id, title),
    }


_NODE_HANDLERS = {
    "stack": _norm_stack,
    "grid": _norm_grid,
    "card": _norm_card,
    "tabs": _norm_tabs,
    "heading": _norm_heading,
    "text": _norm_text,
    "callout": _norm_callout,
    "badge": _norm_badge,
    "kv": _norm_kv,
    "metric": _norm_metric,
    "progress": _norm_progress,
    "table": _norm_table,
    "chart": _norm_chart,
    "diff": _norm_diff,
    "timeline": _norm_timeline,
    "slider": _norm_slider,
    "stepper": _norm_stepper,
    "input": _norm_input,
    "select": _norm_select,
    "toggle": _norm_toggle,
    "button": _norm_button,
    "html": _norm_html,
}


def validate_and_normalize_spec(
    raw: dict[str, Any],
    *,
    render_id: str,
    allow_html: bool = True,
) -> dict[str, Any]:
    """Validate and normalize a complete ``render_ui`` specification."""
    if not isinstance(raw, dict):
        raise SpecValidationError("UI spec must be a JSON object.")

    title = str(raw.get("title") or "").strip()
    subtitle = str(raw.get("subtitle") or "").strip()
    state = _normalize_state(raw.get("state"))
    normalizer = _NodeNormalizer(allow_html=allow_html, render_id=render_id)

    # Accept either `root` (single node), `body` / `children` (list of nodes), or top-level `html`.
    if raw.get("root") is not None:
        root = normalizer.normalize(raw["root"], 0)
    elif raw.get("children") is not None or raw.get("body") is not None:
        nodes = raw.get("children") if raw.get("children") is not None else raw.get("body")
        root = normalizer.normalize({"type": "stack", "direction": "vertical", "children": nodes}, 0)
    elif raw.get("html") is not None:
        root = normalizer.normalize({
            "type": "html",
            "code": raw["html"],
            "title": title or "Interactive Widget",
            "height": raw.get("height", 340),
        }, 0)
    else:
        raise SpecValidationError("UI spec must provide 'root', 'children', or 'html'.")

    spec: dict[str, Any] = {
        "schemaVersion": SPEC_VERSION,
        "id": render_id,
        "title": title,
        "subtitle": subtitle,
        "state": state,
        "root": root,
        "nodeCount": normalizer.count,
    }
    encoded = json.dumps(spec, ensure_ascii=False).encode("utf-8")
    if len(encoded) > MAX_SPEC_BYTES:
        raise SpecValidationError(f"serialized UI spec exceeds {MAX_SPEC_BYTES} bytes.")
    return spec


def summarize_spec_text(spec: dict[str, Any]) -> str:
    """Produce a concise plain-text fallback summary for CLI/TUI/messaging surfaces."""
    lines: list[str] = []
    if spec.get("title"):
        lines.append(f"**{spec['title']}**")
    if spec.get("subtitle"):
        lines.append(spec["subtitle"])

    def _walk(node: dict[str, Any]) -> None:
        kind = node.get("type")
        if kind == "heading" and node.get("text"):
            lines.append(f"### {node['text']}")
        elif kind == "text" and node.get("content"):
            lines.append(node["content"])
        elif kind == "callout":
            prefix = f"{node['title']}: " if node.get("title") else ""
            lines.append(f"> {prefix}{node.get('content', '')}")
        elif kind == "metric":
            delta = f" ({node['delta']})" if node.get("delta") else ""
            lines.append(f"- {node.get('label', 'Metric')}: {node.get('value', '')}{delta}")
        elif kind == "kv":
            for item in node.get("items", []):
                lines.append(f"- {item.get('label', '')}: {item.get('value', '')}")
        elif kind == "chart":
            pts = ", ".join(f"{p.get('label')}: {p.get('value')}{node.get('unit', '')}" for p in node.get("data", [])[:8])
            lines.append(f"- Chart ({node.get('title') or node.get('chartType')}): {pts}")
        elif kind == "table":
            cols = [c.get("label", "") for c in node.get("columns", [])]
            lines.append(f"- Table ({len(node.get('rows', []))} rows): {', '.join(cols)}")
        elif kind == "timeline":
            for step in node.get("steps", [])[:6]:
                lines.append(f"- [{step.get('status', 'upcoming')}] {step.get('title', '')}")
        elif kind == "html":
            lines.append(f"- [Interactive HTML widget: {node.get('title', 'Widget')}]")
        for child in node.get("children", []) if isinstance(node.get("children"), list) else []:
            _walk(child)
        for tab in node.get("tabs", []) if isinstance(node.get("tabs"), list) else []:
            for child in tab.get("children", []):
                _walk(child)

    root = spec.get("root")
    if isinstance(root, dict):
        _walk(root)
    return "\n".join(lines[:30])
