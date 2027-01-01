# DeckGen Studio

Hybrid local web application (**Python FastAPI** backend + **HTML/CSS/Vanilla ES Modules** frontend, zero build step) for designing high-resolution Magic: The Gathering proxy cards and laying out print-ready PDF sheets.

## Visual Preview

![DeckGen Studio Landing](gui/static/images/landing.png)

| Card Builder | Deck Generator |
| :---: | :---: |
| ![Card Builder](gui/static/images/cardbuilder.png) | ![Deck Generator](gui/static/images/deckgenerator.png) |

## Download (Windows Installer)

If you are on **Windows** and don't want to set up Python manually, you can download the standalone `.exe` installer directly:

- **[Download DeckGen Studio Installer (.exe) — Google Drive](https://drive.google.com/file/d/1Y6oPKFVr1lzEhhqakjbsAco6wffyV5Bx/view?usp=drive_link)**

## Quick Start (Run from Source)

DeckGen Studio needs **Python 3.10 or newer** (it is developed on **Python 3.14.9**). The Python that ships with macOS (3.9) is too old and fails at startup with `TypeError: unsupported operand type(s) for |`.

### 1. Create a Python 3.14.9 virtual environment

The easiest way on both platforms is [uv](https://docs.astral.sh/uv/), which downloads the exact Python version for you.

**macOS** (Terminal):

```bash
brew install uv                      # or: curl -LsSf https://astral.sh/uv/install.sh | sh
uv python install 3.14.9

cd path/to/deckgen
uv venv --seed --python 3.14.9 .venv  # --seed installs pip inside the venv
source .venv/bin/activate
python --version                     # Python 3.14.9
```

**Windows** (PowerShell):

```powershell
winget install --id=astral-sh.uv -e  # or: powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"
uv python install 3.14.9

cd path\to\deckgen
uv venv --seed --python 3.14.9 .venv  # --seed installs pip inside the venv
.venv\Scripts\Activate.ps1           # cmd.exe: .venv\Scripts\activate.bat
python --version                     # Python 3.14.9
```

If PowerShell blocks the activation script, run `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` once and try again.

#### Without uv (official installer from python.org)

Install Python 3.14.9 from [python.org/downloads](https://www.python.org/downloads/). On Windows, tick **"Add python.exe to PATH"** in the installer. Then:

```bash
# macOS
python3.14 -m venv .venv
source .venv/bin/activate
```

```powershell
# Windows
py -3.14 -m venv .venv
.venv\Scripts\Activate.ps1
```

If you already have an old `.venv` (for example, one created with Python 3.9), delete it first: `rm -rf .venv` on macOS or `Remove-Item -Recurse -Force .venv` on Windows.

### 2. Install dependencies and run

With the virtual environment activated:

```bash
pip install -r requirements.txt      # or: uv pip install -r requirements.txt
python run.py
```

Launcher options (`run.py`):
- `--port 8766` (automatically picks the next free port if busy)
- `--host 127.0.0.1`
- `--no-browser` (starts the server without opening a browser tab)

### Assets (frames, fonts, mana & set symbols)

The assets now live in this repository under `assets/`, so there is nothing to download separately: cloning the repo gives you everything the app needs. You no longer need the Google Drive download.

The assets folder is large (about 1.9 GB, roughly 5,800 files), so the first clone takes a while. If you don't need the project history, a shallow clone is much faster:

```bash
git clone --depth 1 https://github.com/crisdonoli/deckgen.git
```

If you previously extracted the Google Drive download into `assets/`, delete that folder before you pull, so git can check out the versions tracked in the repository.

Your directory tree should look like:

```text
.
├── assets
│   ├── resources
│   │   ├── frames              # frame layers (PNG/JPG/SVG), one folder per frame family
│   │   │   ├── m15
│   │   │   ├── 8th
│   │   │   ├── adventure
│   │   │   └── ...
│   │   ├── _shared
│   │   │   ├── fonts           # Beleren, MPlantin, Matrix, ...
│   │   │   ├── mana_symbols    # one SVG per symbol code ({W}, {2}, {+1}, ...)
│   │   │   └── set_symbols     # one SVG per set/rarity (e.g. 10e-c.svg)
│   │   ├── assets.db           # asset index (used by scripts/validate_assets_integrity.py)
│   │   └── manifest.json
│   ├── scryfall-map.json       # rules that map Scryfall card data to frame taxonomy
│   ├── taxonomy.json
│   └── fixtures                # sample Scryfall cards used by the test scripts
├── gui
│   ├── app.py
│   ├── config.py
│   ├── core
│   ├── data                    # art JSONs, frame_catalog/layouts/metadata, cache/
│   ├── __init__.py
│   ├── __main__.py
│   ├── routes
│   ├── services
│   ├── static
│   ├── templates
│   └── utils
├── scripts
├── README.md
├── requirements.txt
└── run.py
```

If `assets/resources` is missing (for example, a checkout without the `assets/` folder), the app still starts but logs a warning, `/assets` is not mounted and the frame catalog is empty.

### Frames

Frames are no longer picked from fixed template styles. When a card is imported from Scryfall, the **frame resolver** (`gui/core/frame_resolver.py`) reads its data (layout, colors, type line, frame era, frame effects, border, ...), infers a taxonomy using `assets/scryfall-map.json`, and selects the matching layers from `assets/resources/frames/`. Double-faced cards (transform, modal DFC, reversible) get one recipe per face.

- Frame files are discovered directly from disk. Optional per-file metadata comes from `gui/data/frame_metadata.json`; files without metadata get a role (`base_frame`, `crown`, `pt_box`, `stamp`, `border`, ...) inferred from their path.
- The Frame Components picker is ordered by `gui/data/frame_catalog.json`. Any new file you drop into `assets/resources/frames/<folder>/` appears automatically under **Local Folders (Added)**.
- Text and art positions per template live in `gui/data/frame_layouts.json` (defaults in `gui/core/card_layouts.py`).
- Each imported card is stored as a card project (`gui/data/cache/projects/<id>.json`) and referenced from the workspace `state.json`.
- Cards are exported server-side (`gui/core/recipe_renderer.py`) as PNG or PDF, matching the Card Builder preview. The selected DPI sets the real resolution: 600 DPI is 1500×2100 px, 1200 DPI is 3000×4200 px and 2400 DPI is 6000×8400 px. PDF exports are one 63.5×88.9 mm page per card, written to `cards/fronts/`. For double-faced cards (transform, modal DFC), the second face goes to `cards/backs/` with the same file name, and the Deck Generator pairs it with its front automatically. PNG exports go to `cards/png/`.
- SVG symbols are rasterized with the first available of `cairosvg`, `rsvg-convert`, `inkscape` or ImageMagick `convert`.

Projects saved with the older `Templates/<style>` layout are **not** migrated; re-import those cards.

## Key Features

- **Landing & Workspace Root**:
  - `Create Project` / `Load Project` linked to a Root Directory with split multi-file `state/` persistence (`project.json`, `cards.json`, `cards_art.json`, `cards_layout.json`) and automatic legacy `state.json` migration.
  - **Saved Projects** list tracking last-updated timestamps (only the active project is loaded into memory) + `Clear Project`.
- **Card Builder**:
  - Import MTGO `.txt` decklists (with live progress bar), single/bulk `.png` full-card files, blank cards, or search full Scryfall API (including tokens, emblems, extras, variations, and direct Scryfall URLs) plus local HD JSONs and **paginated MPCFill** art search.
  - **Folders** (`Main Deck`, `Tokens`, `Sideboard`, etc.) that organize cards in the UI and export into matching `cards/fronts/<Folder>/` and `cards/backs/<Folder>/` subdirectories (100% backward-compatible with uncategorized projects).
  - Independent **File / Export Name** vs. printed **Card Title** (ideal for multiple tokens sharing the same title), **`+ Cara 2`** to duplicate Face 1 into a customizable Back Face on any single-faced card, and **self-healing Scryfall asset cache** for portable projects.
  - `Loaded Cards` vs. `Ready to Export` workflow with **`All` / `Clear`**, **Skip Existing** export collision handling, **`Send to Deck Generator →`** direct handoff, and **Quick Edit** batch mode (with automatic border hiding on Extended frames).
  - Interactive preview (click/drag/resize/wheel), **Undo / Redo** (`Ctrl+Z` / `Ctrl+Y`), independent per-element text colors, automatic parenthesized **Original Name**, **Art Over Title / Frame (Pop-Out)**, duplicable translucent **Background Boxes**, **Template Crop Masks**, independent **Layer Manager** with drag & drop indicator, and **Frame Components** hover previews.
- **AI Art Generator (`/ai-art`)**:
  - Generate custom proxy art with the Gemini API (locally DPAPI-encrypted API key), 16 MTG edition art style presets with visual previews, custom prompts, global & per-card reference photos, Scryfall/Card Builder import, and automatic frame-fitting into `generated_art/`.
- **Deck Generator**:
  - Collapsible left **accordion sidebar** (`Cards & Source`, `Paper & Layout`, `Bleed & Gap`, `Cut Marks`, `Back Calibration`, `Individual Card Scale`), editable custom paper sizes (`W × H mm` + named presets), and **Bleed & Gap** visibility/color toggles.
  - **Millimeter scale rulers**, sheet boundary & margin centering guides, mirrored Front-right reference line on Backs, **shared Front/Back page slider**, and edge-extending **guillotine cut marks**.
  - **Built-in Backs selector** (`assets/backs/cards/fronts/*.pdf`, defaulting to `1.pdf`), per-slot custom backs, **Sheet Cards** manager (exclude/restore/add extra cards with automatic grid reflow), and low-RAM parallel **Both (Fronts & Backs)** + interleaved duplex PDF export.
- **Tutorial**: Built-in interactive User Guide tab covering the full workflow.

## Project Structure

- `run.py`: Cross-platform standalone launcher (Linux, macOS, Windows).
- `gui/app.py`: FastAPI server, static/assets mounting, and no-cache headers.
- `gui/core/workspace.py`: Root Directory management, atomic `state.json` persistence, and collision versioning (`-1`, `-2`).
- `gui/core/art_index.py`: $O(1)$ + inverted-token + fuzzy index over `gui/data/unified_art.json` and extra JSONs, plus Scryfall cache.
- `gui/core/asset_catalog.py`: Folder-based discovery of frames, fonts, mana and set symbols.
- `gui/core/frame_resolver.py`: Scryfall card → frame recipe (taxonomy inference and layer selection).
- `gui/core/recipe_renderer.py` (re-exported by `card_renderer.py`): Draws a recipe (frames, art, text, mana and set symbols) to PNG.
- `gui/core/svg_raster.py`: SVG → PNG rasterization with a cache in `~/.cache/deckgen/svg_cache`.
- `gui/core/card_layouts.py`: Default card layout and per-template layouts from `gui/data/frame_layouts.json`.
- `gui/core/asset_paths.py`: Asset filesystem paths and `/assets/...` URLs.
- `gui/services/card_project.py`: Scryfall card resolution and card project storage.
- `gui/core/sheets.py` & `gui/services/deck_service.py`: Sheet layout, individual card scaling, custom backs, and background PNG/JPG → PDF conversion.
- `gui/static/js/modules/`: Modular ES6 frontend (`workspace_client.js`, `crop_masks.js`, `layer_manager.js`).
- `scripts/`: Verification scripts (`frame_resolver_smoke.py`, `render_recipe_cli.py`, `test_e2e_archetypes.py`, `validate_assets_integrity.py`, `verify_browser_e2e.py`) and the art scrapers that produced the art JSONs.

## External Tools & Credits

- [Art of MtG](http://www.artofmtg.com/) — High-resolution Magic: The Gathering artwork archive.
- [Scryfall API](https://scryfall.com/docs/api) — Card metadata, printings, and fallback artwork lookup.

## Support

If you find this project useful, you can support its development here: [Buy Me a Coffee](https://buymeacoffee.com/cridonoso)

## Compile Win App
If new dependencies are included in `requirements.txt`:
```bash
.\venv\Scripts\python.exe -m pip install -r requirements.txt
```
In general, new files or folders are automatically detected. If not you can add it on `build.spec`. 

If you want to change the App Version, modify `MyAppVersion` in `/installer.iss`

Finally run: 

```bash
powershell -ExecutionPolicy Bypass -File packaging\build_windows.ps1
```

## License

This project is free and open-source software licensed under the **MIT License**.
