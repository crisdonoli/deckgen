# -*- mode: python ; coding: utf-8 -*-
"""PyInstaller configuration for DeckGen Studio (Windows --onedir, --noconsole)."""

from pathlib import Path
from PyInstaller.utils.hooks import collect_all, collect_data_files, collect_submodules

ROOT = Path(SPECPATH).resolve()
GUI_DIR = ROOT / "gui"

# Collect packages with native DLLs or dynamic data files
datas = []
binaries = []
hiddenimports = []

for pkg in ("pypdfium2", "pypdfium2_raw", "pymupdf", "certifi"):
    try:
        pkg_datas, pkg_bins, pkg_hidden = collect_all(pkg)
        datas += pkg_datas
        binaries += pkg_bins
        hiddenimports += pkg_hidden
    except Exception:
        pass

# Explicit hidden imports for Uvicorn, FastAPI/Starlette, PyMuPDF, and app modules
hiddenimports += [
    "fitz",
    "pymupdf",
    "multipart",
    "python_multipart",
    "tkinter",
    "tkinter.filedialog",
    "uvicorn.logging",
    "uvicorn.loops",
    "uvicorn.loops.auto",
    "uvicorn.loops.asyncio",
    "uvicorn.protocols",
    "uvicorn.protocols.http",
    "uvicorn.protocols.http.auto",
    "uvicorn.protocols.http.h11_impl",
    "uvicorn.protocols.http.httptools_impl",
    "uvicorn.protocols.websockets",
    "uvicorn.protocols.websockets.auto",
    "uvicorn.protocols.websockets.websockets_impl",
    "uvicorn.lifespan",
    "uvicorn.lifespan.on",
    "uvicorn.lifespan.off",
    "email.mime.multipart",
    "email.mime.text",
    "config",
    "app",
]

for pkg in ("uvicorn", "anyio", "starlette", "httpx", "httpcore"):
    hiddenimports += collect_submodules(pkg)

# Include all Python modules inside gui/core, gui/routes, gui/services, gui/utils
for subpkg in ("core", "routes", "services", "utils"):
    sub_path = GUI_DIR / subpkg
    if sub_path.is_dir():
        for py_file in sorted(sub_path.glob("*.py")):
            if py_file.stem == "__init__":
                hiddenimports.append(subpkg)
            else:
                hiddenimports.append(f"{subpkg}.{py_file.stem}")

# Static web assets & templates
datas += [
    (str(GUI_DIR / "static"), "gui/static"),
    (str(GUI_DIR / "templates"), "gui/templates"),
]

# Read-only JSON databases in gui/data (explicitly excluding gui/data/cache/)
for json_file in sorted((GUI_DIR / "data").glob("*.json")):
    datas.append((str(json_file), "gui/data"))

# Application card assets (frames, fonts, mana/set symbols, default backs, scryfall maps)
assets_root = ROOT / "assets"
for fname in ("default-back.png", "scryfall-map.json", "taxonomy.json"):
    fpath = assets_root / fname
    if fpath.is_file():
        datas.append((str(fpath), "assets"))

backs_fronts = assets_root / "backs" / "cards" / "fronts"
if backs_fronts.is_dir():
    datas.append((str(backs_fronts), "assets/backs/cards/fronts"))

resources_root = assets_root / "resources"
for subdir in ("frames", "_shared"):
    spath = resources_root / subdir
    if spath.is_dir():
        datas.append((str(spath), f"assets/resources/{subdir}"))

icon_path = ROOT / "packaging" / "deckgen.ico"

a = Analysis(
    [str(ROOT / "run.py")],
    pathex=[str(ROOT), str(GUI_DIR)],
    binaries=binaries,
    datas=datas,
    hiddenimports=sorted(set(hiddenimports)),
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[
        "pytest",
        "unittest",
        "pydoc",
        "IPython",
        "matplotlib",
    ],
    noarchive=False,
    optimize=0,
)

pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="DeckGenStudio",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=False,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
    icon=str(icon_path) if icon_path.is_file() else None,
)

coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    upx_exclude=[],
    name="DeckGenStudio",
)
