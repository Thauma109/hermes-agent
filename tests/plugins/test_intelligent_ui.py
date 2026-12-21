"""Behaviour and contract tests for the intelligent-ui unified plugin."""

from __future__ import annotations

import asyncio
import importlib.util
import json
import sys
from pathlib import Path
from types import ModuleType

import pytest
from fastapi import HTTPException

REPO_ROOT = Path(__file__).resolve().parents[2]
PLUGIN_DIR = REPO_ROOT / "plugins" / "intelligent-ui"


def _load_module(name: str, path: Path) -> ModuleType:
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _load_plugin_pkg() -> dict[str, ModuleType]:
    """Load the hyphenated ``plugins/intelligent-ui`` package under a clean synthetic namespace."""
    pkg_name = "_intelligent_ui_pkg"
    if pkg_name not in sys.modules:
        pkg = ModuleType(pkg_name)
        pkg.__path__ = [str(PLUGIN_DIR)]
        sys.modules[pkg_name] = pkg

    out: dict[str, ModuleType] = {}
    for mod_key, filename, full_name in (
        ("schema", "schema.py", f"{pkg_name}.schema"),
        ("store", "store.py", f"{pkg_name}.store"),
        ("init", "__init__.py", pkg_name),
    ):
        spec = importlib.util.spec_from_file_location(full_name, PLUGIN_DIR / filename)
        assert spec is not None and spec.loader is not None
        mod = importlib.util.module_from_spec(spec)
        if mod_key == "init":
            mod.__path__ = [str(PLUGIN_DIR)]
        sys.modules[full_name] = mod
        spec.loader.exec_module(mod)
        out[mod_key] = mod
    return out


def test_hermes_plugin_validator_passes_cleanly():
    """The unified package (plugin.yaml + __init__.py + desktop/plugin.js) must pass Hermes admission lint."""
    from hermes_cli.plugin_validate import validate_plugin_dir
    from hermes_cli.plugin_validate_desktop import desktop_review_findings, desktop_surface_hits

    report = validate_plugin_dir(PLUGIN_DIR)
    failed = [(name, detail) for name, ok, detail in report.checks if not ok]
    assert report.ok, f"validate_plugin_dir failed: {failed}"
    assert desktop_surface_hits(PLUGIN_DIR) == []
    desktop_src = (PLUGIN_DIR / "desktop" / "plugin.js").read_text(encoding="utf-8")
    assert desktop_review_findings(desktop_src) == []


def test_schema_normalizes_primitives_and_expressions():
    pkg = _load_plugin_pkg()
    spec = pkg["schema"].validate_and_normalize_spec(
        {
            "title": "Bagel Scaler",
            "subtitle": "Live scaling",
            "state": {"bagels": 7, "showNotes": True},
            "children": [
                {"type": "stepper", "bind": "bagels", "label": "Bagels", "min": 1, "max": 24},
                {"type": "select", "bind": "unit", "label": "Unit", "options": ["g", "oz"]},
                {
                    "type": "chart",
                    "chart_type": "area",
                    "title": "Trend",
                    "data": [{"label": "A", "value": 10}, {"label": "B", "value": 20}],
                },
                {
                    "type": "button",
                    "label": "Ask follow-up",
                    "action": "Bake {{ bagels }} bagels",
                },
            ],
        },
        render_id="ui-test-1234",
    )
    assert spec["schemaVersion"] == 1
    assert spec["root"]["type"] == "stack"
    assert len(spec["root"]["children"]) == 4
    select_node = spec["root"]["children"][1]
    assert select_node["options"] == [{"label": "g", "value": "g"}, {"label": "oz", "value": "oz"}]
    assert select_node["variant"] == "segmented"
    btn_node = spec["root"]["children"][3]
    assert btn_node["actions"] == [{"type": "send", "prompt": "Bake {{ bagels }} bagels"}]

    fallback = pkg["schema"].summarize_spec_text(spec)
    assert "Bagel Scaler" in fallback
    assert "Trend" in fallback


def test_schema_rejects_unsafe_bounds_and_disabled_html():
    schema = _load_plugin_pkg()["schema"]
    with pytest.raises(schema.SpecValidationError, match="invalid state key"):
        schema.validate_and_normalize_spec(
            {"state": {"__bad-key__": 1}, "children": [{"type": "text", "content": "hi"}]},
            render_id="ui-test-badkey",
        )

    with pytest.raises(schema.SpecValidationError, match="disabled"):
        schema.validate_and_normalize_spec(
            {"html": "<div>hello</div>"},
            render_id="ui-test-nohtml",
            allow_html=False,
        )

    nested: dict = {"type": "text", "content": "leaf"}
    for _ in range(schema.MAX_DEPTH + 2):
        nested = {"type": "stack", "children": [nested]}
    with pytest.raises(schema.SpecValidationError, match="max depth"):
        schema.validate_and_normalize_spec({"root": nested}, render_id="ui-test-deep")


def test_html_escape_hatch_wraps_fragment_and_full_doc():
    schema = _load_plugin_pkg()["schema"]
    frag = schema.build_sandbox_html("<button data-hermes-send='hi'>Go</button>", "ui-1-f1", "Demo")
    assert "<!doctype html>" in frag.lower()
    assert "window.hermes" in frag
    assert "ui-1-f1" in frag
    assert "data-hermes-send" in frag

    full_doc = schema.build_sandbox_html(
        "<!doctype html><html><head><title>X</title></head><body><p>Hi</p></body></html>",
        "ui-2-f1",
        "X",
    )
    assert full_doc.count("<head>") == 1
    assert "window.hermes" in full_doc


def test_end_to_end_register_render_profile_isolation_and_api(tmp_path, monkeypatch):
    """Exercise register(ctx), render_ui persistence, multi-profile HERMES_HOME isolation, and REST API."""
    profile_a = tmp_path / "profile-a"
    profile_b = tmp_path / "profile-b"
    profile_a.mkdir()
    profile_b.mkdir()
    monkeypatch.setenv("HERMES_HOME", str(profile_a))

    registered_tools: dict = {}
    registered_skills: dict = {}

    class _FakeCtx:
        _cfg = {"max_stored_renders": 12, "allow_html_escape_hatch": True}

        def get_config(self, key, default=None):
            return self._cfg.get(key, default)

        def register_tool(self, name, toolset, schema, handler, **kwargs):
            registered_tools[name] = {"toolset": toolset, "schema": schema, "handler": handler, **kwargs}

        def register_skill(self, name, path, description="", frontmatter=None):
            registered_skills[name] = {"path": Path(path), "description": description, "frontmatter": frontmatter}

    pkg = _load_plugin_pkg()
    pkg["init"].register(_FakeCtx())

    assert "render_ui" in registered_tools
    assert "intelligent-ui" in registered_skills
    assert registered_skills["intelligent-ui"]["path"].is_file()

    handler = registered_tools["render_ui"]["handler"]
    raw_result = handler(
        {
            "title": "Profile A Calculator",
            "state": {"x": 10},
            "children": [
                {"type": "slider", "bind": "x", "label": "Value", "min": 0, "max": 100},
                {"type": "metric", "label": "Doubled", "value": "{{ x * 2 }}"},
            ],
        }
    )
    payload = json.loads(raw_result)
    assert payload["ok"] is True
    render_id = payload["render_id"]
    saved_path = Path(payload["path"])
    assert saved_path.is_file()
    assert str(profile_a) in str(saved_path)
    assert payload["media_tag"] == f"MEDIA:{saved_path}"
    assert payload["directive"] == f'::iui{{id="{render_id}"}}'

    api_mod = _load_module("intelligent_ui_plugin_api_test", PLUGIN_DIR / "dashboard" / "plugin_api.py")
    listed = asyncio.run(api_mod.get_renders(limit=10))
    assert any(item["id"] == render_id for item in listed["renders"])

    fetched = asyncio.run(api_mod.get_render(render_id))
    assert fetched["title"] == "Profile A Calculator"
    assert fetched["root"]["type"] == "stack"

    with pytest.raises(HTTPException) as bad_exc:
        asyncio.run(api_mod.get_render("../etc/passwd"))
    assert bad_exc.value.status_code == 400

    # Switching HERMES_HOME to profile B must isolate stored renders completely.
    monkeypatch.setenv("HERMES_HOME", str(profile_b))
    listed_b = asyncio.run(api_mod.get_renders(limit=10))
    assert listed_b["renders"] == []
    with pytest.raises(HTTPException) as missing_exc:
        asyncio.run(api_mod.get_render(render_id))
    assert missing_exc.value.status_code == 404


def test_real_plugin_manager_discovery_loads_tool_and_skill(tmp_path, monkeypatch):
    """Load plugins/intelligent-ui through the real PluginManager against a temp HERMES_HOME."""
    from hermes_cli.plugins import PluginManager

    home = tmp_path / "hermes-home"
    home.mkdir()
    (home / "config.yaml").write_text("plugins:\n  enabled:\n    - intelligent-ui\n", encoding="utf-8")
    monkeypatch.setenv("HERMES_HOME", str(home))

    manager = PluginManager()
    manager.discover_and_load(force=True)
    try:
        loaded = next((p for p in manager._plugins.values() if p.manifest.name == "intelligent-ui"), None)
        assert loaded is not None, f"intelligent-ui not discovered; found {list(manager._plugins)}"
        assert loaded.enabled is True
        assert "render_ui" in loaded.tools_registered
        assert "intelligent-ui:intelligent-ui" in manager._plugin_skills
    finally:
        manager.unload()
