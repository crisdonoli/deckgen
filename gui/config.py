import os
import sys
from pathlib import Path

PORT = 8766
HOST = "127.0.0.1"
DPI = 300
PREVIEW_DPI = 100
CARD_W_MM = 63.5
CARD_H_MM = 88.9
MM_TO_INCH = 25.4
PAPER_SIZES = {
    "a3": (297.0, 420.0),
    "a4": (210.0, 297.0),
    "a4-3": (297.0, 420.0),
}

STANDARD_CARD_W_PX = 750
STANDARD_CARD_H_PX = 1050

MIN_EXPORT_DPI = 300
MAX_EXPORT_DPI = 2400
DEFAULT_EXPORT_DPI = 1200


def is_frozen() -> bool:
    """Return True when running inside a PyInstaller frozen bundle."""
    return bool(getattr(sys, "frozen", False))


def get_bundle_root() -> Path:
    """Base directory for bundled read-only resources (_MEIPASS when frozen, repo root otherwise)."""
    if is_frozen() and hasattr(sys, "_MEIPASS"):
        return Path(sys._MEIPASS)
    return Path(__file__).resolve().parent.parent


def get_exe_dir() -> Path:
    """Directory containing the executable (when frozen) or repo root (when running from source)."""
    if is_frozen():
        return Path(sys.executable).resolve().parent
    return Path(__file__).resolve().parent.parent


def resource_path(*parts: str) -> str:
    """Resolve a read-only resource path for both source and PyInstaller frozen execution."""
    return str(get_bundle_root().joinpath(*parts))


def get_user_data_dir() -> Path:
    """Writable per-user data directory (safe when installed in Program Files)."""
    if sys.platform == "win32":
        base = os.environ.get("LOCALAPPDATA") or os.environ.get("APPDATA")
        if base:
            return Path(base) / "DeckGen Studio"
        return Path.home() / "AppData" / "Local" / "DeckGen Studio"
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "DeckGen Studio"
    xdg = os.environ.get("XDG_DATA_HOME")
    if xdg:
        return Path(xdg) / "deckgen"
    return Path.home() / ".local" / "share" / "deckgen"


_BUNDLE_ROOT = get_bundle_root()
_EXE_DIR = get_exe_dir()
_PROJECT_ROOT = str(_BUNDLE_ROOT)
_GUI_DIR = str(_BUNDLE_ROOT / "gui")
GUI_DIR = _GUI_DIR
STATIC_DIR = str(Path(_GUI_DIR) / "static")
TEMPLATES_DIR = str(Path(_GUI_DIR) / "templates")

_EXE_ASSETS = _EXE_DIR / "assets"
_ROOT_ASSETS = _BUNDLE_ROOT / "assets"
_GUI_ASSETS = Path(_GUI_DIR) / "assets"

if (_EXE_ASSETS / "resources").is_dir():
    ASSETS_DIR = str(_EXE_ASSETS)
elif (_ROOT_ASSETS / "resources").is_dir():
    ASSETS_DIR = str(_ROOT_ASSETS)
elif _GUI_ASSETS.is_dir():
    ASSETS_DIR = str(_GUI_ASSETS)
else:
    ASSETS_DIR = str(_ROOT_ASSETS)

RESOURCES_DIR = str(Path(ASSETS_DIR) / "resources")
ASSETS_DB_PATH = str(Path(RESOURCES_DIR) / "assets.db")
FRAMES_DIR = str(Path(RESOURCES_DIR) / "frames")
SHARED_DIR = str(Path(RESOURCES_DIR) / "_shared")
SCRYFALL_MAP_PATH = str(Path(ASSETS_DIR) / "scryfall-map.json")
TAXONOMY_PATH = str(Path(ASSETS_DIR) / "taxonomy.json")

DEFAULT_FRAME_PROFILE = "M15Regular"

DATA_DIR = str(Path(_GUI_DIR) / "data")
FRAME_LAYOUTS_PATH = str(Path(DATA_DIR) / "frame_layouts.json")
UNIFIED_ART_PATH = str(Path(DATA_DIR) / "unified_art.json")

USER_DATA_DIR = str(get_user_data_dir())
if is_frozen():
    CACHE_ROOT = str(Path(USER_DATA_DIR) / "cache")
    WORKSPACES_DIR = str(Path(USER_DATA_DIR) / "projects")
    CARD_SCRYFALL_CACHE_DIR = str(Path(CACHE_ROOT) / "scryfall")
    LOGS_DIR = str(Path(USER_DATA_DIR) / "logs")
else:
    CACHE_ROOT = str(Path.home() / ".cache" / "deckgen")
    WORKSPACES_DIR = str(Path(DATA_DIR) / "cache" / "projects")
    CARD_SCRYFALL_CACHE_DIR = str(Path(DATA_DIR) / "cache" / "scryfall")
    LOGS_DIR = str(Path(CACHE_ROOT) / "logs")

RENDER_CACHE_DIR = str(Path(CACHE_ROOT) / "render_cache")
PREVIEW_CACHE_DIR = str(Path(CACHE_ROOT) / "preview_cache")
SCRYFALL_CACHE_DIR = str(Path(CACHE_ROOT) / "scryfall_cache")


BACKS_DIR = str(Path(ASSETS_DIR) / "backs" / "cards" / "fronts")
_BACK_FILE_EXTS = (".pdf", ".png", ".jpg", ".jpeg", ".webp")


def _natural_sort_key(text: str):
    import re
    return [int(tok) if tok.isdigit() else tok.lower() for tok in re.split(r"(\d+)", text)]


def list_builtin_backs() -> list[dict]:
    """List all built-in card backs inside assets/backs/cards/fronts/ sorted naturally."""
    backs_path = Path(BACKS_DIR)
    items: list[dict] = []
    if backs_path.is_dir():
        files = sorted(
            [p for p in backs_path.iterdir() if p.is_file() and p.suffix.lower() in _BACK_FILE_EXTS],
            key=lambda p: _natural_sort_key(p.name),
        )
        for p in files:
            url = f"/assets/backs/cards/fronts/{p.name}"
            thumb_url = f"/api/deck/builtin-back-thumb/{p.name}" if p.suffix.lower() == ".pdf" else url
            items.append({
                "name": p.stem,
                "filename": p.name,
                "path": str(p),
                "url": url,
                "thumb_url": thumb_url,
                "is_default": p.stem == "1",
            })
    return items


def get_default_back_path() -> str | None:
    """Return the path to assets/backs/cards/fronts/1.pdf (default built-in back), falling back to legacy defaults."""
    backs_path = Path(BACKS_DIR)
    for ext in _BACK_FILE_EXTS:
        cand = backs_path / f"1{ext}"
        if cand.is_file():
            return str(cand)
    builtin = list_builtin_backs()
    if builtin:
        return builtin[0]["path"]
    for candidate in (
        Path(ASSETS_DIR) / "backs" / "1.png",
        Path(ASSETS_DIR) / "default_back.png",
        Path(ASSETS_DIR) / "default-back.png",
        Path(FRAMES_DIR) / "cardbacks" / "cardback.png",
    ):
        if candidate.is_file():
            return str(candidate)
    return None
