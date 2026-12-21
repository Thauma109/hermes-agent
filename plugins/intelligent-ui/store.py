"""Profile-scoped disk store for Intelligent UI render artifacts.

Persists validated specs as ``<hermes_home>/plugin-data/intelligent-ui/renders/<id>.iui.json``
so both ``TOOL_MEDIA_RENDERER_AREA`` (``MEDIA:<path>``) and ``TRANSCRIPT_DIRECTIVE_AREA``
(``::iui{id="<id>"}`` via ``dashboard/plugin_api.py``) can reload interactive cards across
restarts and remote backends.

Never caches ``get_hermes_home()`` at import time so multi-profile gateway processes stay
strictly isolated per tenant.
"""

from __future__ import annotations

import json
import secrets
import time
from pathlib import Path
from typing import Any

from hermes_constants import get_hermes_home

from .schema import is_valid_render_id

PLUGIN_DATA_DIR_NAME = "intelligent-ui"
RENDER_SUFFIX = ".iui.json"
DEFAULT_MAX_RENDERS = 200


def renders_dir() -> Path:
    """Resolve the active profile's renders directory on demand."""
    directory = get_hermes_home() / "plugin-data" / PLUGIN_DATA_DIR_NAME / "renders"
    directory.mkdir(parents=True, exist_ok=True)
    return directory


def generate_render_id() -> str:
    """Generate a compact URL/directive-safe render identifier."""
    return f"ui-{int(time.time()):x}-{secrets.token_hex(4)}"


def render_path(render_id: str) -> Path:
    if not is_valid_render_id(render_id):
        raise ValueError(f"Invalid render_id: {render_id!r}")
    return renders_dir() / f"{render_id}{RENDER_SUFFIX}"


def save_render(spec: dict[str, Any], *, max_stored: int = DEFAULT_MAX_RENDERS) -> Path:
    """Atomically persist a validated UI spec and prune oldest entries past ``max_stored``."""
    render_id = str(spec.get("id") or "")
    target = render_path(render_id)
    record = {**spec, "createdAt": int(time.time())}
    payload = json.dumps(record, ensure_ascii=False, separators=(",", ":"))
    tmp = target.with_suffix(target.suffix + f".{secrets.token_hex(4)}.tmp")
    tmp.write_text(payload, encoding="utf-8")
    tmp.replace(target)
    _prune_old_renders(target.parent, max_stored=max_stored)
    return target


def load_render(render_id: str) -> dict[str, Any] | None:
    """Load a persisted render spec by id; returns None if missing or invalid."""
    if not is_valid_render_id(render_id):
        return None
    target = renders_dir() / f"{render_id}{RENDER_SUFFIX}"
    if not target.is_file():
        return None
    try:
        data = json.loads(target.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def list_renders(limit: int = 30) -> list[dict[str, Any]]:
    """Return metadata for the most recent stored renders (newest first)."""
    directory = renders_dir()
    files = sorted(
        (p for p in directory.glob(f"*{RENDER_SUFFIX}") if p.is_file()),
        key=lambda p: p.stat().st_mtime,
        reverse=True,
    )
    items: list[dict[str, Any]] = []
    for path in files[: max(1, min(limit, 100))]:
        try:
            data = json.loads(path.read_text(encoding="utf-8-sig"))
        except (OSError, ValueError):
            continue
        if not isinstance(data, dict):
            continue
        items.append({
            "id": data.get("id", path.name[: -len(RENDER_SUFFIX)]),
            "title": data.get("title", ""),
            "subtitle": data.get("subtitle", ""),
            "createdAt": data.get("createdAt", int(path.stat().st_mtime)),
            "nodeCount": data.get("nodeCount", 0),
        })
    return items


def _prune_old_renders(directory: Path, *, max_stored: int) -> None:
    cap = max(10, int(max_stored))
    files = [p for p in directory.glob(f"*{RENDER_SUFFIX}") if p.is_file()]
    if len(files) <= cap:
        return
    files.sort(key=lambda p: p.stat().st_mtime, reverse=True)
    for stale in files[cap:]:
        try:
            stale.unlink()
        except OSError:
            pass
