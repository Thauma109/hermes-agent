"""Intelligent UI REST backend mounted at ``/api/plugins/intelligent-ui/``.

Serves persisted ``.iui.json`` specs for the Desktop ``::iui{id="..."}`` transcript
directive and the Intelligent UI gallery/history drawer. Reads ``get_hermes_home()``
per request so multi-profile gateway processes stay strictly tenant-isolated.
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException, Query

from hermes_constants import get_hermes_home

router = APIRouter()

_RENDER_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{3,47}$")
_RENDER_SUFFIX = ".iui.json"


def _renders_dir() -> Path:
    return get_hermes_home() / "plugin-data" / "intelligent-ui" / "renders"


@router.get("/renders")
async def get_renders(limit: int = Query(default=30, ge=1, le=100)) -> dict[str, Any]:
    """List recent Intelligent UI renders for the active profile."""
    directory = _renders_dir()
    if not directory.is_dir():
        return {"renders": []}
    files = sorted(
        (p for p in directory.glob(f"*{_RENDER_SUFFIX}") if p.is_file()),
        key=lambda p: p.stat().st_mtime,
        reverse=True,
    )
    items: list[dict[str, Any]] = []
    for path in files[:limit]:
        try:
            data = json.loads(path.read_text(encoding="utf-8-sig"))
        except (OSError, ValueError):
            continue
        if not isinstance(data, dict):
            continue
        items.append({
            "id": data.get("id", path.name[: -len(_RENDER_SUFFIX)]),
            "title": data.get("title", ""),
            "subtitle": data.get("subtitle", ""),
            "createdAt": data.get("createdAt", int(path.stat().st_mtime)),
            "nodeCount": data.get("nodeCount", 0),
        })
    return {"renders": items}


@router.get("/renders/{render_id}")
async def get_render(render_id: str) -> dict[str, Any]:
    """Fetch one persisted Intelligent UI spec by id."""
    if not _RENDER_ID_RE.match(render_id):
        raise HTTPException(status_code=400, detail="Invalid render_id")
    directory = _renders_dir().resolve()
    target = (directory / f"{render_id}{_RENDER_SUFFIX}").resolve()
    if not target.is_relative_to(directory) or not target.is_file():
        raise HTTPException(status_code=404, detail="Render not found")
    try:
        data = json.loads(target.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError) as exc:
        raise HTTPException(status_code=500, detail=f"Corrupt render payload: {exc}") from exc
    if not isinstance(data, dict):
        raise HTTPException(status_code=500, detail="Invalid render payload")
    return data
