"""Local add-ons: your own extensions that stay on your computer (everything in this folder but this file is
gitignored, and so is static/addons/).

An add-on is a module app/addons/<name>.py. It may define:
    router                  a fastapi.APIRouter, mounted on the app
    on_match_deleted(mid)   called after a match is deleted, to remove the add-on's own files for it
Its browser side is static/addons/<name>/index.js, an ES module loaded by static/js/addons.js, which may export:
    statsPanel(el)          draw into a box at the top of the Stats view (called after each render)
    exportExtras(ctx)       extra options in a playlist's export dialog (see static/js/addons.js)

An add-on that fails to load is reported in the console and skipped, so the app still starts.
"""
import importlib
import pkgutil
import sys
import traceback

from .. import db

_loaded = None


def modules() -> list:
    global _loaded
    if _loaded is None:
        _loaded = []
        for info in pkgutil.iter_modules(__path__):
            try:
                _loaded.append(importlib.import_module(f"{__name__}.{info.name}"))
            except Exception:
                print(f"Add-on {info.name!r} didn't load and is skipped:", file=sys.stderr)
                traceback.print_exc()
    return _loaded


def routers() -> list:
    return [m.router for m in modules() if getattr(m, "router", None) is not None]


def match_deleted(mid: int):
    for m in modules():
        hook = getattr(m, "on_match_deleted", None)
        if hook:
            try:
                hook(mid)
            except Exception:
                traceback.print_exc()


def scripts() -> list[str]:
    """URLs of the add-ons' browser modules: /static/addons/<name>/index.js."""
    root = db.ROOT / "static" / "addons"
    try:
        return [f"/static/addons/{d.name}/index.js" for d in sorted(root.iterdir()) if (d / "index.js").is_file()]
    except OSError:
        return []
