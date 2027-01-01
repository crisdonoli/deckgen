import asyncio
import base64
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.parse
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, Dict

import httpx
from fastapi import APIRouter, Body, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse, JSONResponse, Response

from config import ASSETS_DIR, DATA_DIR, FRAMES_DIR, SHARED_DIR
from core.asset_catalog import build_folder_frame_catalog, scan_frames_from_folders, scan_shared_folder
from core.asset_paths import frame_file_path, frame_url, shared_file_path, shared_url
from core.card_layouts import load_frame_layouts
from core.card_renderer import clamp_export_dpi, render_recipe, render_recipe_image, save_recipe_png
from core.pdf_build import card_image_to_pdf, image_to_standard_pdf, image_to_standard_pdf_bytes
from core.frame_masks import build_frame_masks_catalog
from core.frame_resolver import build_recipe
from core.workspace import ensure_workspace_subdirs
from routes.art import resolve_proxy_image_path
from services.card_project import (
    USER_AGENT,
    ScryfallError,
    _record_scryfall_429,
    _throttle_scryfall,
    build_card_project,
    cache_path_for_key,
    load_project_file,
    normalize_basic_land_name,
    prefetch_cards_collection,
    recover_cached_asset,
    register_card_project,
    resolve_card,
    save_project_file,
)
from utils.text import safe_card_filename

router = APIRouter(prefix="/api/card-builder")

_SCRYFALL_SEARCH_URL = "https://api.scryfall.com/cards/search"
_SEARCH_TTL = 300.0
_SEARCH_CACHE_MAX = 100
_search_cache: Dict[tuple, tuple] = {}
_SYMBOLS_CACHE: Dict[str, Any] | None = None


_MATERIAL_LABELS = {
    "white_marble": "White (Marble)",
    "blue_water": "Blue (Water)",
    "black_swamp": "Black (Swamp)",
    "red_volcanic": "Red (Volcanic)",
    "green_bark": "Green (Bark)",
    "gold_metallic": "Multicolor (Gold)",
    "artifact_steel_modern": "Artifact (Steel)",
    "artifact_brown_retro": "Artifact (Retro)",
    "colorless_stone": "Colorless (Stone)",
    "land_neutral": "Land (Neutral)",
    "vehicle_bronze_riveted": "Vehicle (Bronze)",
    "nyx_starfield": "Nyx (Starfield)",
    "transparent_fullart": "Full-Art",
    "showcase_custom": "Showcase",
}

_FRAME_ERA_LABELS = {
    "2015": "M15",
    "2003": "8th Edition",
    "1997": "Retro 1997",
    "1993": "Classic 1993",
    "future": "Future Sight",
}

_LAYOUT_LABELS = {
    "modal_dfc": "Modal DFC",
    "transform": "Transform",
    "saga": "Saga",
    "adventure": "Adventure",
    "class": "Class",
    "battle": "Battle",
    "split": "Split",
    "token": "Token",
}

_STRUCTURAL_LABELS = {
    "planeswalker": "Planeswalker",
    "saga": "Saga",
    "class": "Class",
    "battle": "Battle",
}

_CROWN_LABELS = {
    "standard": "Legendary Crown",
    "floating": "Floating Crown",
    "companion": "Companion Crown",
    "nyx": "Nyx Crown",
}

_BORDER_LABELS = {
    "black": "Black Border",
    "white": "White Border",
    "silver": "Silver Border",
    "gold": "Gold Border",
    "borderless": "Borderless",
}


def _taxonomy_label(role, frame_era, layout, structural, box_variant, crown_style, showcase_style, material, border_color, orig_path):
    parts = []
    p = str(orig_path or "").lower()
    if role == "border":
        if border_color and border_color in _BORDER_LABELS:
            parts.append(_BORDER_LABELS[border_color])
        elif "white" in p:
            parts.append("Borde Blanco")
        elif "silver" in p:
            parts.append("Borde Plateado")
        elif "gold" in p:
            parts.append("Borde Dorado")
        else:
            parts.append("Borde Negro")
    elif role == "stamp":
        if material and material in _MATERIAL_LABELS:
            parts.append(f"Sello {_MATERIAL_LABELS[material]}")
        elif "holostamp" in p or "stamp.png" in p:
            parts.append("Sello Holo Ovalado")
        else:
            parts.append("Sello Holo")
    elif role == "crown":
        if material and material in _MATERIAL_LABELS:
            parts.append(_MATERIAL_LABELS[material])
        if crown_style and crown_style in _CROWN_LABELS:
            parts.append(_CROWN_LABELS[crown_style])
        else:
            parts.append("Corona Legendaria")
    elif role == "pt_box":
        if material and material in _MATERIAL_LABELS:
            parts.append(_MATERIAL_LABELS[material])
        else:
            parts.append("Caja F/R")
    else:
        if material and material in _MATERIAL_LABELS:
            parts.append(_MATERIAL_LABELS[material])

    if structural and structural in _STRUCTURAL_LABELS:
        tag = _STRUCTURAL_LABELS[structural]
        if box_variant == "tall":
            tag += " Alto"
        parts.append(tag)
    elif layout and layout in _LAYOUT_LABELS:
        parts.append(_LAYOUT_LABELS[layout])
    elif "extended" in p:
        parts.append("Arte Extendido")
    elif "fullart" in p or "borderless" in p:
        parts.append("Sin Borde")
    elif showcase_style and showcase_style not in ("none", ""):
        parts.append(str(showcase_style).replace("_", " ").title())
    elif frame_era and frame_era in _FRAME_ERA_LABELS:
        parts.append(_FRAME_ERA_LABELS[frame_era])

    if not parts:
        return "Estándar"
    # Deduplicate preserving order
    seen = set()
    uniq = []
    for item in parts:
        if item not in seen:
            seen.add(item)
            uniq.append(item)
    return " · ".join(uniq)


def _infer_carousel_template(orig_path: str, frame_era, layout, structural, box_variant) -> str:
    p = str(orig_path or "").lower()
    if structural == "planeswalker" or "/planeswalker/" in p:
        return "PlaneswalkerTall" if (box_variant == "tall" or "/tall/" in p) else "PlaneswalkerRegular"
    if layout == "modal_dfc" or "/modal/" in p:
        return "ModalShort" if "/modal/short/" in p else "ModalRegular"
    if layout == "transform" or "/transform/" in p:
        return "TransformRegular"
    if layout == "saga" or "/saga/" in p:
        return "SagaRegular"
    if "/extended/" in p:
        return "M15Extended"
    if "/fullart/" in p or "/borderless/" in p:
        return "M15Borderless"
    if frame_era == "2003" or "/8th/" in p:
        return "Eighth"
    if frame_era == "1997" or "/7th/" in p:
        return "Seventh"
    if frame_era == "future" or "/future/" in p:
        return "Future"
    return "M15Regular"


def _carousel_priority(role: str, orig_path: str) -> int:
    p = str(orig_path or "").lower()
    if role == "base_frame":
        if p.startswith("img/frames/m15/new/") and p.count("/") == 4:
            return 0
        if p.startswith("img/frames/m15/new/extended/"):
            return 1
        if p.startswith("img/frames/m15/new/fullart/"):
            return 2
        if p.startswith("img/frames/m15/new/nyx/"):
            return 3
        if p.startswith("img/frames/modal/regular/"):
            return 4
        if p.startswith("img/frames/planeswalker/"):
            return 5
        if p.startswith("img/frames/8th/") and p.count("/") == 3:
            return 6
        return 10
    if role == "crown":
        if "m15/crowns/new/" in p:
            return 0
        if "m15/crowns/" in p:
            return 1
        return 5
    if role == "pt_box":
        if "m15/new/" in p or "m15/regular/" in p:
            return 0
        if "8th/pt/" in p:
            return 1
        return 5
    if role == "stamp":
        if "holostamps/stamp.png" in p:
            return 0
        if "holostamps/m15holostamp" in p:
            return 1
        if "m15/ub/regular/stamp/" in p:
            return 2
        return 5
    if role == "border":
        if "m15/new/border.png" in p:
            return 0
        if "m15/" in p:
            return 1
        return 5
    return 10


def _build_symbols_payload() -> Dict[str, Any]:
    global _SYMBOLS_CACHE
    if _SYMBOLS_CACHE is not None:
        return _SYMBOLS_CACHE

    mana_map: Dict[str, str] = {}
    set_map: Dict[str, str] = {}
    frames_by_role: Dict[str, list] = {
        "background": [],
        "nickname_box": [],
        "name_box": [],
        "crown": [],
        "border": [],
        "pt_box": [],
    }
    defaults_by_material: Dict[str, Dict[str, str]] = {
        "crown": {},
        "pt_box": {},
        "border": {},
        "stamp": {},
        "nickname_box": {},
    }

    mana_files = scan_shared_folder("mana_symbol")
    for code, rel in mana_files.items():
        mana_map[code] = shared_url(rel)
    if "untap" in mana_map and "q" not in mana_map:
        mana_map["q"] = mana_map["untap"]
    if "inf" in mana_map and "∞" not in mana_map:
        mana_map["∞"] = mana_map["inf"]
    if "half" in mana_map:
        mana_map.setdefault("1/2", mana_map["half"])
        mana_map.setdefault("½", mana_map["half"])

    set_files = scan_shared_folder("set_symbol")
    for code, rel in set_files.items():
        set_map[code] = shared_url(rel)
        if code.endswith("-c"):
            set_map.setdefault(code[:-2], shared_url(rel))

    role_to_slot = {
        "base_frame": "background",
        "stamp": "name_box",
        "crown": "crown",
        "border": "border",
        "pt_box": "pt_box",
    }
    rows = scan_frames_from_folders()

    bucket_items: Dict[str, list] = {k: [] for k in frames_by_role}
    tax_sets: Dict[str, set] = {
        "frame_era": set(),
        "layout": set(),
        "material": set(),
        "showcase_style": set(),
        "structural": set(),
    }
    for row in rows:
        non_off = row.get("non_official_category") or "official_mtg"
        if non_off not in ("official_mtg", "custom_mtg_community"):
            continue
        role = row.get("asset_role")
        if role not in role_to_slot:
            continue
        fid = row.get("id")
        orig_path = row.get("original_path") or ""
        fname = row.get("file") or ""
        frame_era = row.get("frame")
        layout = row.get("layout")
        structural = row.get("structural_type_override")
        box_variant = row.get("box_variant")
        crown_style = row.get("crown_style")
        showcase_style = row.get("showcase_style")
        material = row.get("frame_texture_material")
        border_color = row.get("border_color")
        p_low = str(orig_path or "").lower()
        if not fname or fid == "4d82f3272976dc05" or "cornercutout" in p_low or "acorn.png" in p_low or "alchemy.png" in p_low:
            continue
        if role == "border" and "/margins/" in p_low:
            continue
        slot = role_to_slot.get(role)
        if not slot:
            continue
        url = frame_url(str(fname))
        label = _taxonomy_label(
            role, frame_era, layout, structural, box_variant, crown_style, showcase_style, material, border_color, orig_path
        )
        prio = _carousel_priority(role, orig_path) + (100 if non_off != "official_mtg" else 0)
        if role == "base_frame":
            if frame_era:
                tax_sets["frame_era"].add(frame_era)
            if layout:
                tax_sets["layout"].add(layout)
            if material:
                tax_sets["material"].add(material)
            if showcase_style and showcase_style not in ("none", ""):
                tax_sets["showcase_style"].add(showcase_style)
            if structural and structural not in ("standard", ""):
                tax_sets["structural"].add(structural)
        bucket_items[slot].append((
            prio,
            label,
            {
                "id": fid,
                "filename": fname,
                "rel_path": url,
                "url": url,
                "label": label,
                "asset_role": role,
                "frame_era": frame_era or "",
                "layout": layout or "",
                "structural": structural or "",
                "box_variant": box_variant or "",
                "crown_style": crown_style or "",
                "showcase_style": showcase_style or "",
                "material": material or "",
                "border_color": border_color or "",
                "non_official_category": non_off,
                "template": _infer_carousel_template(orig_path, frame_era, layout, structural, box_variant) if role == "base_frame" else None,
            },
        ))

        if role == "crown" and material and "m15/crowns/new/" in p_low:
            defaults_by_material["crown"].setdefault(material, url)
        elif role == "crown" and material:
            defaults_by_material["crown"].setdefault(material, url)
        elif role == "pt_box" and material and ("m15/regular/" in p_low or "m15/new/" in p_low):
            defaults_by_material["pt_box"].setdefault(material, url)
        elif role == "pt_box" and material:
            defaults_by_material["pt_box"].setdefault(material, url)
        elif role == "border" and "m15/new/border.png" in p_low:
            defaults_by_material["border"]["default"] = url
        elif role == "border" and "black" in p_low:
            defaults_by_material["border"].setdefault("default", url)
        elif role == "stamp" and "holostamps/stamp.png" in p_low:
            defaults_by_material["stamp"]["default"] = url
        elif role == "stamp" and "m15/ub/regular/stamp/" in p_low and material:
            defaults_by_material["stamp"].setdefault(material, url)

    for slot, entries in bucket_items.items():
        entries.sort(key=lambda x: (x[0], x[1]))
        frames_by_role[slot] = [item for _, _, item in entries]

    nickname_specs = [
        ("W", "white_marble", "White Nickname Bar"),
        ("U", "blue_water", "Blue Nickname Bar"),
        ("B", "black_swamp", "Black Nickname Bar"),
        ("R", "red_volcanic", "Red Nickname Bar"),
        ("G", "green_bark", "Green Nickname Bar"),
        ("M", "gold_metallic", "Multicolored Nickname Bar"),
        ("A", "artifact_steel_modern", "Artifact Nickname Bar"),
        ("L", "land_neutral", "Land Nickname Bar"),
        ("C", "colorless_stone", "Colorless Nickname Bar"),
    ]
    for code, mat, lbl in nickname_specs:
        rel_fn = f"m15/nickname/addons/m15NicknameTitle{code}.png"
        if frame_file_path(rel_fn).is_file():
            n_url = frame_url(rel_fn)
            defaults_by_material["nickname_box"][mat] = n_url
            frames_by_role["nickname_box"].append({
                "id": f"m15NicknameTitle{code}",
                "filename": rel_fn,
                "rel_path": n_url,
                "url": n_url,
                "label": lbl,
                "name": lbl,
                "asset_role": "nickname_box",
                "frame_era": "2015",
                "layout": "normal",
                "structural": "",
                "box_variant": "",
                "crown_style": "",
                "showcase_style": "nickname",
                "material": mat,
                "border_color": "",
                "non_official_category": "official_mtg",
                "template": None,
            })

    layouts_data = load_frame_layouts() or {}
    templates = layouts_data.get("templates") or {}
    taxonomy_options = {
        "frame_era": [
            {"value": v, "label": _FRAME_ERA_LABELS.get(v, v)}
            for v in sorted(tax_sets["frame_era"])
        ],
        "layout": [
            {"value": v, "label": _LAYOUT_LABELS.get(v, v.replace("_", " ").title())}
            for v in sorted(tax_sets["layout"])
        ],
        "material": [
            {"value": v, "label": _MATERIAL_LABELS.get(v, v.replace("_", " ").title())}
            for v in sorted(tax_sets["material"])
        ],
        "showcase_style": [
            {"value": v, "label": v.replace("_", " ").title()}
            for v in sorted(tax_sets["showcase_style"])
        ],
        "structural": [
            {"value": v, "label": _STRUCTURAL_LABELS.get(v, v.replace("_", " ").title())}
            for v in sorted(tax_sets["structural"])
        ],
    }

    frame_catalog = build_folder_frame_catalog()
    frame_masks = build_frame_masks_catalog()

    _SYMBOLS_CACHE = {
        "mana": mana_map,
        "sets": set_map,
        "templates": templates,
        "frames_by_role": frames_by_role,
        "defaults_by_material": defaults_by_material,
        "taxonomy_options": taxonomy_options,
        "frame_catalog": frame_catalog,
        "frame_masks": frame_masks,
    }
    return _SYMBOLS_CACHE


@router.get("/symbols")
async def api_cb_symbols():
    return _build_symbols_payload()


@router.post("/open-component-folder")
async def api_cb_open_component_folder(payload: Dict[str, Any] = Body(...)):
    raw = str(payload.get("url") or payload.get("path") or "").strip()
    if not raw:
        raise HTTPException(status_code=400, detail="Component path is required.")
    unquoted = urllib.parse.unquote(raw)
    if unquoted.startswith("/assets/resources/frames/"):
        rel = unquoted[len("/assets/resources/frames/"):]
        target = frame_file_path(rel).resolve()
        root = Path(FRAMES_DIR).resolve()
    elif unquoted.startswith("/assets/resources/_shared/"):
        rel = unquoted[len("/assets/resources/_shared/"):]
        target = shared_file_path(rel).resolve()
        root = Path(SHARED_DIR).resolve()
    else:
        target = frame_file_path(unquoted).resolve()
        root = Path(FRAMES_DIR).resolve()

    if root != target and root not in target.parents:
        raise HTTPException(status_code=403, detail="Invalid component path.")
    folder = target.parent if target.is_file() else (target if target.is_dir() else target.parent)
    if not folder.is_dir():
        raise HTTPException(status_code=404, detail="Folder not found on disk.")

    try:
        if sys.platform.startswith("linux"):
            subprocess.Popen(["xdg-open", str(folder)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        elif sys.platform == "darwin":
            cmd = ["open", "-R", str(target)] if target.is_file() else ["open", str(folder)]
            subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        elif os.name == "nt":
            if target.is_file():
                subprocess.Popen(["explorer", "/select,", str(target)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            else:
                subprocess.Popen(["explorer", str(folder)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Could not open folder: {exc}")

    return {"ok": True, "folder": str(folder), "file": str(target)}


def _search_card(card: dict) -> dict:
    face = (card.get("card_faces") or [{}])[0]
    images = card.get("image_uris") or face.get("image_uris") or {}
    item = {
        "id": card.get("id"),
        "name": card.get("name"),
        "set": card.get("set"),
        "set_name": card.get("set_name"),
        "collector_number": card.get("collector_number"),
        "rarity": card.get("rarity"),
        "mana_cost": card.get("mana_cost") or face.get("mana_cost") or "",
        "type_line": card.get("type_line") or face.get("type_line") or "",
        "layout": card.get("layout"),
        "image": images.get("normal") or "",
        "art_crop": images.get("art_crop") or "",
        "scryfall_uri": card.get("scryfall_uri"),
        "oracle_text": card.get("oracle_text") or face.get("oracle_text") or "",
        "artist": card.get("artist") or face.get("artist") or "",
    }
    item["art_crop_url"] = item["art_crop"]
    return item


def _search_cache_get(key):
    entry = _search_cache.get(key)
    if entry and time.monotonic() - entry[0] < _SEARCH_TTL:
        return entry[1]
    return None


def _search_cache_put(key, payload):
    if len(_search_cache) >= _SEARCH_CACHE_MAX:
        _search_cache.pop(next(iter(_search_cache)))
    _search_cache[key] = (time.monotonic(), payload)


def _search_payload(query, page, cards, has_more, total_cards) -> dict:
    return {
        "query": query,
        "page": page,
        "has_more": has_more,
        "total_cards": total_cards,
        "results": cards,
        "cards": cards,
    }


@router.post("/search")
async def api_cb_search(payload: Dict[str, Any] = Body(...)):
    query = (payload.get("query") or "").strip()
    set_code = (payload.get("set_code") or payload.get("set") or "").strip().lower()
    collector_number = (payload.get("collector_number") or payload.get("cn") or "").strip()
    rarity = (payload.get("rarity") or "").strip().lower()
    card_type = (payload.get("card_type") or payload.get("layout") or "").strip().lower()
    tokens = bool(payload.get("tokens"))
    exact_match = bool(payload.get("exact_match"))

    if not any([query, set_code, collector_number, rarity, card_type]):
        return JSONResponse(status_code=400, content={"error": "empty_query"})

    # Support pasting a direct Scryfall card URL into the search box (including tokens/emblems/extras)
    sf_url_match = re.search(r"scryfall\.com/card/([a-z0-9]+)/([^/?#]+)", query, re.IGNORECASE)
    if sf_url_match:
        set_code = sf_url_match.group(1).lower()
        collector_number = sf_url_match.group(2)
        query = ""

    page = int(payload.get("page") or 1)
    page_size = int(payload.get("page_size") or 40)
    explicit_unique = payload.get("unique")
    if explicit_unique in ("cards", "prints"):
        unique = explicit_unique
    elif set_code or collector_number:
        unique = "prints"
    else:
        unique = "cards"

    has_operators = ":" in query
    basic_name = None if (tokens or card_type or set_code or collector_number or has_operators or not query) else normalize_basic_land_name(query)

    parts = []
    if query:
        if basic_name:
            parts.append(f'!"{basic_name}" t:basic')
        elif exact_match and not has_operators:
            safe_q = query.replace('"', '')
            parts.append(f'!"{safe_q}"')
        elif any([set_code, collector_number, rarity, card_type, tokens]):
            parts.append(f"({query})")
        else:
            parts.append(query)

    if set_code:
        parts.append(f"set:{set_code}")
    if collector_number:
        parts.append(f"cn:{collector_number}")
    if rarity:
        parts.append(f"r:{rarity}")
    if card_type:
        if card_type == "token":
            parts.append("(t:token OR layout:token OR layout:double_faced_token)")
        elif card_type == "emblem":
            parts.append("(t:emblem OR layout:emblem)")
        else:
            parts.append(f"t:{card_type}")
    elif tokens:
        parts.append("(t:token OR t:emblem OR layout:token OR layout:double_faced_token OR layout:emblem)")

    scryfall_query = " ".join(parts).strip()

    key = (scryfall_query.lower(), page, unique, page_size, tokens)
    cached = _search_cache_get(key)
    if cached is not None:
        return cached

    headers = {"User-Agent": USER_AGENT, "Accept": "application/json"}
    params = {
        "q": scryfall_query,
        "page": page,
        "unique": unique,
        "order": "name",
        "include_extras": "true",
        "include_variations": "true",
    }
    loop = asyncio.get_running_loop()
    try:
        async with httpx.AsyncClient(headers=headers, timeout=20.0, transport=httpx.AsyncHTTPTransport(local_address="0.0.0.0", retries=2)) as client:
            resp = None
            for attempt in range(4):
                await loop.run_in_executor(None, _throttle_scryfall)
                resp = await client.get(_SCRYFALL_SEARCH_URL, params=params)
                if resp.status_code == 429 and attempt < 3:
                    await loop.run_in_executor(None, _record_scryfall_429, resp.headers.get("Retry-After"), attempt)
                    continue
                break
            if resp.status_code == 404 and exact_match and not basic_name and query and not has_operators:
                await loop.run_in_executor(None, _throttle_scryfall)
                fallback_params = {**params, "q": " ".join([query] + parts[1:]).strip()}
                resp = await client.get(_SCRYFALL_SEARCH_URL, params=fallback_params)
    except httpx.HTTPError:
        return JSONResponse(status_code=502, content={"error": "scryfall_unavailable"})

    if resp.status_code == 429:
        retry_after = resp.headers.get("Retry-After") or ""
        return JSONResponse(
            status_code=429,
            content={"error": "rate_limited", "retry_after": int(retry_after) if retry_after.isdigit() else 60},
        )
    if resp.status_code == 404:
        empty = _search_payload(query or scryfall_query, page, [], False, 0)
        _search_cache_put(key, empty)
        return empty
    if resp.status_code >= 400:
        return JSONResponse(status_code=502, content={"error": "scryfall_unavailable"})

    body = resp.json()
    raw_items = body.get("data") or []
    if basic_name:
        raw_items = [c for c in raw_items if "basic" in str(c.get("type_line") or "").lower()]
    elif query:
        q_low = (basic_name or query).strip().lower()
        raw_items.sort(key=lambda c: 0 if str(c.get("name") or "").strip().lower() == q_low else 1)

    cards = [_search_card(c) for c in raw_items][:page_size]
    result = _search_payload(query or scryfall_query, page, cards, bool(body.get("has_more")), int(body.get("total_cards") or 0))
    _search_cache_put(key, result)
    return result


def _project_recipe(card: dict, face_index, showcase_style_override) -> dict:
    source = dict(card)
    if showcase_style_override:
        source["showcase_style_override"] = showcase_style_override
    recipe = build_recipe(source)
    if face_index is not None:
        recipe["recipes"] = [r for r in recipe.get("recipes") or [] if r.get("face_index") == face_index]
    return recipe


@router.post("/prefetch-decklist")
async def api_cb_prefetch_decklist(payload: Dict[str, Any] = Body(...)):
    entries = payload.get("entries") if isinstance(payload.get("entries"), list) else []
    loop = asyncio.get_running_loop()
    stats = await loop.run_in_executor(None, prefetch_cards_collection, entries)
    return {"status": "ok", **stats}


@router.post("/import-scryfall")
async def api_cb_import_scryfall(payload: Dict[str, Any] = Body(...)):
    loop = asyncio.get_running_loop()
    try:
        card = await loop.run_in_executor(
            None,
            lambda: resolve_card(
                card=payload.get("card"),
                scryfall_id=(payload.get("scryfall_id") or "").strip() or None,
                url=(payload.get("url") or "").strip() or None,
                name=(payload.get("name") or "").strip() or None,
                set_code=(payload.get("set") or "").strip() or None,
            ),
        )
    except ScryfallError as exc:
        raise HTTPException(status_code=exc.status, detail=exc.message)

    face_index = payload.get("face_index")
    face_index = int(face_index) if face_index is not None else None
    showcase_style_override = (payload.get("showcase_style_override") or None)
    loop = asyncio.get_running_loop()
    project = await loop.run_in_executor(
        None,
        lambda: build_card_project(
            card,
            face_index=face_index,
            showcase_style_override=showcase_style_override,
        ),
    )

    root_dir = (payload.get("root_dir") or "").strip()
    if root_dir and os.path.isdir(root_dir):
        register_card_project(root_dir, project)
    return project


@router.post("/duplicate-project")
async def api_cb_duplicate_project(payload: Dict[str, Any] = Body(...)):
    """Create a completely independent copy of an existing card project with a new project_id."""
    import copy as _copy
    import datetime as _dt
    import uuid as _uuid

    source_id = str(payload.get("project_id") or "").strip()
    root_dir = (payload.get("root_dir") or "").strip() or None
    new_name = str(payload.get("new_name") or "").strip()
    if not source_id:
        raise HTTPException(status_code=400, detail="project_id requerido.")
    src = load_project_file(source_id, root_dir=root_dir)
    if src is None:
        raise HTTPException(status_code=404, detail="Proyecto origen no encontrado.")

    cloned = _copy.deepcopy(src)
    cloned["project_id"] = _uuid.uuid4().hex
    cloned["created_at"] = _dt.datetime.now(_dt.timezone.utc).isoformat()
    if new_name:
        cloned["name"] = new_name
        faces = cloned.get("faces") or []
        if faces and isinstance(faces[0], dict):
            tl = faces[0].setdefault("text_layers", {})
            if isinstance(tl.get("title"), dict):
                tl["title"]["text"] = new_name
        rec_faces = (cloned.get("recipe") or {}).get("recipes") or []
        if rec_faces and isinstance(rec_faces[0], dict):
            rtl = rec_faces[0].setdefault("text_layers", {})
            if isinstance(rtl.get("title"), dict):
                rtl["title"]["text"] = new_name
    save_project_file(cloned, root_dir=root_dir)
    return {"status": "ok", "project": cloned}


@router.post("/create-blank")
async def api_cb_create_blank(payload: Dict[str, Any] = Body(default={})):
    """Create a brand-new blank card project with the default regular M15 template and no art/text/cost."""
    root_dir = (payload.get("root_dir") or "").strip() or None
    raw_name = str(payload.get("name") or "").strip()

    blank_card = {
        "name": "",
        "mana_cost": "",
        "type_line": "",
        "oracle_text": "",
        "flavor_text": "",
        "artist": "",
        "set": "",
        "collector_number": "",
        "rarity": "common",
        "layout": "normal",
        "frame": "2015",
        "border_color": "black",
        "colors": [],
        "color_identity": [],
        "image_uris": {},
    }
    loop = asyncio.get_running_loop()
    project = await loop.run_in_executor(None, lambda: build_card_project(blank_card))
    if not raw_name or raw_name.lower() in ("untitled", "unknown", "new card", "card"):
        raw_name = f"Card_{str(project.get('project_id') or '')[:6]}"
    project["name"] = raw_name
    for face in project.get("faces") or []:
        if isinstance(face, dict):
            face["art_layer"] = {**(face.get("art_layer") or {}), "url": "", "source": None, "local_path": None}
            tl = face.get("text_layers") or {}
            for k in ("title", "mana_cost", "type_line", "oracle_text", "flavor_text"):
                if isinstance(tl.get(k), dict):
                    tl[k]["text"] = ""
            if isinstance(tl.get("pt"), dict):
                tl["pt"]["power"] = None
                tl["pt"]["toughness"] = None
            if isinstance(tl.get("collector_info"), dict):
                tl["collector_info"]["artist"] = ""
                tl["collector_info"]["text"] = ""
                tl["collector_info"]["set"] = ""
    for rec in (project.get("recipe") or {}).get("recipes") or []:
        if isinstance(rec, dict):
            rec["art_layer"] = {**(rec.get("art_layer") or {}), "source": None, "local_path": None}
            rtl = rec.get("text_layers") or {}
            for k in ("title", "mana_cost", "type_line", "oracle_text", "flavor_text"):
                if isinstance(rtl.get(k), dict):
                    rtl[k]["text"] = ""
    save_project_file(project, root_dir=root_dir)
    return {"status": "ok", "project": project}


@router.get("/project/{project_id}")
async def api_cb_project(project_id: str, root_dir: str = ""):
    project = load_project_file(project_id, root_dir=(root_dir or "").strip() or None)
    if project is None:
        raise HTTPException(status_code=404, detail="Proyecto no encontrado.")
    return project


@router.put("/project/{project_id}")
async def api_cb_save_project(project_id: str, payload: Dict[str, Any] = Body(...)):
    clean_id = os.path.basename((project_id or "").strip())
    if not clean_id or clean_id != project_id or clean_id in (".", ".."):
        raise HTTPException(status_code=400, detail="ID de proyecto inválido.")
    project = payload.get("project") if isinstance(payload.get("project"), dict) else None
    if project is None:
        raise HTTPException(status_code=400, detail="Payload 'project' requerido.")
    root_dir = (payload.get("root_dir") or "").strip() or None
    to_save = dict(project)
    to_save["project_id"] = clean_id
    save_project_file(to_save, root_dir=root_dir)
    return {"status": "ok", "project_id": clean_id}


@router.post("/project/{project_id}/add-back-face")
async def api_cb_add_back_face(project_id: str, payload: Dict[str, Any] = Body(default={})):
    """Add a customizable blank second face (Cara 2 / back face) to a single-faced card project."""
    clean_id = os.path.basename((project_id or "").strip())
    if not clean_id or clean_id != project_id or clean_id in (".", ".."):
        raise HTTPException(status_code=400, detail="ID de proyecto inválido.")
    root_dir = (payload.get("root_dir") or "").strip() or None
    project = load_project_file(clean_id, root_dir=root_dir)
    if project is None:
        raise HTTPException(status_code=404, detail="Proyecto no encontrado.")

    faces = project.get("faces") or []
    if len(faces) >= 2:
        return {"status": "ok", "already_exists": True, "project": project}
    if not faces or not isinstance(faces[0], dict):
        raise HTTPException(status_code=500, detail="No se encontró la cara 1 para duplicar.")

    import copy

    back_face = copy.deepcopy(faces[0])
    back_face["face_index"] = 1
    front_title = ((back_face.get("text_layers") or {}).get("title") or {}).get("text") or project.get("name") or ""
    back_face["face_ref"] = f"{front_title} (Back)" if front_title else "Back"

    faces.append(back_face)
    project["faces"] = faces
    project["is_double_faced"] = True

    recipe = project.get("recipe") or {"recipes": []}
    recs = list(recipe.get("recipes") or [])
    if recs and isinstance(recs[0], dict):
        back_rec = copy.deepcopy(recs[0])
        back_rec["face_index"] = 1
        recs.append(back_rec)
        recipe["recipes"] = recs
        project["recipe"] = recipe

    save_project_file(project, root_dir=root_dir)
    return {"status": "ok", "already_exists": False, "project": project}


@router.post("/projects/batch")
async def api_cb_projects_batch(payload: Dict[str, Any] = Body(...)):
    ids = payload.get("project_ids") if isinstance(payload.get("project_ids"), list) else []
    root_dir = (payload.get("root_dir") or "").strip() or None
    projects: Dict[str, Any] = {}
    for raw_id in ids:
        pid = str(raw_id or "").strip()
        if not pid:
            continue
        proj = load_project_file(pid, root_dir=root_dir)
        if proj is not None:
            projects[pid] = proj
    return {"status": "ok", "projects": projects}


@router.post("/projects/save-batch")
async def api_cb_projects_save_batch(payload: Dict[str, Any] = Body(...)):
    raw_projects = payload.get("projects")
    if not isinstance(raw_projects, dict):
        raise HTTPException(status_code=400, detail="Payload 'projects' debe ser un objeto.")
    root_dir = (payload.get("root_dir") or "").strip() or None
    saved_ids = []
    for raw_id, proj in raw_projects.items():
        clean_id = os.path.basename(str(raw_id or "").strip())
        if not clean_id or clean_id != str(raw_id or "").strip() or clean_id in (".", ".."):
            continue
        if not isinstance(proj, dict):
            continue
        to_save = dict(proj)
        to_save["project_id"] = clean_id
        save_project_file(to_save, root_dir=root_dir)
        saved_ids.append(clean_id)
    return {"status": "ok", "saved_count": len(saved_ids), "saved_ids": saved_ids}


@router.get("/asset/{key}")
async def api_cb_asset(key: str):
    path = cache_path_for_key(key)
    if not path or not os.path.isfile(path):
        loop = asyncio.get_running_loop()
        path = await loop.run_in_executor(None, recover_cached_asset, key)
    if not path or not os.path.isfile(path):
        raise HTTPException(status_code=404, detail="Asset no encontrado.")
    return FileResponse(path, headers={"Cache-Control": "public, max-age=31536000, immutable"})


_ART_UPLOAD_EXTS = {".png", ".jpg", ".jpeg", ".webp"}
_ART_CONTENT_TYPE_EXT = {"image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp"}


@router.post("/upload-art")
async def api_cb_upload_art(file: UploadFile = File(...), root_dir: str = Form(...)):
    root_dir = (root_dir or "").strip()
    if not root_dir or not os.path.isdir(root_dir):
        raise HTTPException(status_code=400, detail="Invalid active project.")
    data = await file.read()
    if not data:
        raise HTTPException(status_code=400, detail="Empty file.")
    ext = os.path.splitext(os.path.basename(file.filename or ""))[1].lower()
    if ext not in _ART_UPLOAD_EXTS:
        ext = _ART_CONTENT_TYPE_EXT.get((file.content_type or "").lower(), "")
    if not ext:
        raise HTTPException(status_code=400, detail="Unsupported image type.")
    name = safe_card_filename(os.path.splitext(os.path.basename(file.filename or "art"))[0]) + ext
    art_dir = os.path.join(root_dir, ".art-modified")
    os.makedirs(art_dir, exist_ok=True)
    with open(os.path.join(art_dir, name), "wb") as handle:
        handle.write(data)
    return {"rel_path": f".art-modified/{name}"}


@router.get("/art-file")
async def api_cb_art_file(root_dir: str, rel: str):
    root = os.path.abspath(root_dir or "")
    rel_clean = (rel or "").replace("\\", "/").lstrip("/")
    target = os.path.abspath(os.path.join(root, rel_clean))
    try:
        inside = os.path.commonpath([root, target]) == root
    except ValueError:
        inside = False
    if not inside:
        raise HTTPException(status_code=403, detail="Path outside project.")
    if not os.path.isfile(target):
        raise HTTPException(status_code=404, detail="Art not found.")
    return FileResponse(target, headers={"Cache-Control": "no-store"})


_ASSET_URL_PREFIX = "/api/card-builder/asset/"
_ART_PROXY_PATH = "/api/art/proxy"


def _decode_data_url(data_url: str) -> bytes:
    header, _, encoded = data_url.partition(",")
    if not header.startswith("data:image/") or not encoded:
        raise HTTPException(status_code=400, detail="dataURL inválida.")
    try:
        return base64.b64decode(encoded, validate=True)
    except ValueError:
        raise HTTPException(status_code=400, detail="dataURL inválida.")


def _resolve_art_ref(ref, root_dir=None):
    """Turn the art URL the Card Builder shows into something the renderer can load:
    image bytes (data URL), a cached local file, a project-relative path, or a remote http(s) URL."""
    raw = str(ref or "").strip()
    if not raw:
        return None
    if raw.startswith("data:"):
        return _decode_data_url(raw)
    if raw.startswith(("api/", "static/", "assets/")):
        raw = "/" + raw
    parsed = urllib.parse.urlsplit(raw)
    if parsed.scheme in ("http", "https") and parsed.netloc:
        return raw
    if parsed.path.startswith(_ASSET_URL_PREFIX):
        key = urllib.parse.unquote(parsed.path[len(_ASSET_URL_PREFIX):])
        path = cache_path_for_key(key)
        if not path or not os.path.isfile(path):
            path = recover_cached_asset(key, root_dir=root_dir)
        return path if path and os.path.isfile(path) else None
    if parsed.path == _ART_PROXY_PATH:
        qs = urllib.parse.parse_qs(parsed.query)
        target = (qs.get("url") or [""])[0]
        if urllib.parse.urlsplit(target).scheme not in ("http", "https"):
            return None
        crop_art = (qs.get("crop_art") or ["0"])[0].lower() in ("1", "true", "yes")
        trim_bleed = (qs.get("trim_bleed") or ["0"])[0].lower() in ("1", "true", "yes")
        if crop_art or trim_bleed:
            cached = resolve_proxy_image_path(target, crop_art=crop_art, trim_bleed=trim_bleed)
            if cached:
                return cached
        return target
    if parsed.path == "/api/card-builder/art-file":
        qs = urllib.parse.parse_qs(parsed.query)
        q_root = (qs.get("root_dir") or [root_dir or ""])[0]
        q_rel = (qs.get("rel") or [""])[0].replace("\\", "/").lstrip("/")
        if q_root and q_rel:
            root_abs = os.path.abspath(q_root)
            cand = os.path.abspath(os.path.join(root_abs, q_rel))
            try:
                if os.path.commonpath([root_abs, cand]) == root_abs and os.path.isfile(cand):
                    return cand
            except ValueError:
                pass
        return None
    if not parsed.scheme and root_dir:
        root_abs = os.path.abspath(root_dir)
        norm = raw.replace("\\", "/")
        if norm.startswith(("/api/", "/static/", "/assets/")):
            return None
        # Allow either an absolute path inside root_dir or a root-relative path (with or without leading '/')
        candidates = []
        if os.path.isabs(raw):
            candidates.append(os.path.abspath(raw))
        rel_clean = norm.lstrip("/")
        if rel_clean:
            candidates.append(os.path.abspath(os.path.join(root_abs, rel_clean)))
        for cand in candidates:
            try:
                if os.path.commonpath([root_abs, cand]) == root_abs and os.path.isfile(cand):
                    return cand
            except ValueError:
                continue
    return None


def _prepare_frame_spec(frame_spec, root_dir=None):
    """Validate the client's frame spec and resolve its art URL server-side."""
    if not isinstance(frame_spec, dict) or not isinstance(frame_spec.get("layers"), list):
        return None
    spec = dict(frame_spec)
    layers = []
    for layer in spec["layers"]:
        if not isinstance(layer, dict):
            continue
        if layer.get("key") == "art":
            layer = {**layer, "source": _resolve_art_ref(layer.get("url"), root_dir)}
        elif isinstance(layer.get("ops"), list):
            layer = {**layer, "ops": [_prepare_canvas_op(op) for op in layer["ops"] if isinstance(op, dict)]}
        layers.append(layer)
    spec["layers"] = layers
    text_ops = spec.get("text_ops")
    if isinstance(text_ops, list):
        spec["text_ops"] = [_prepare_canvas_op(op) for op in text_ops if isinstance(op, dict)]
    else:
        spec.pop("text_ops", None)
    return spec


def _prepare_canvas_op(op: dict) -> dict:
    """Images the replay cannot resolve by URL alone (card-project cache assets such as the
    set symbol) get a server-side local_path; a client-sent local_path is never trusted."""
    op = {k: v for k, v in op.items() if k != "local_path"}
    if op.get("op") == "drawImage":
        path = urllib.parse.urlsplit(str(op.get("src") or "")).path
        if path.startswith(_ASSET_URL_PREFIX):
            local = cache_path_for_key(urllib.parse.unquote(path[len(_ASSET_URL_PREFIX):]))
            if local and os.path.isfile(local):
                op["local_path"] = local
    return op


_NATIVE_EXPORT_DPI = 600  # the 1500x2100 render on a 2.5x3.5 in card


def _export_scale(payload: dict) -> tuple:
    """(dpi, render scale) for the requested export DPI; default is 1200 DPI."""
    raw = payload.get("export_dpi")
    dpi = clamp_export_dpi(raw) if raw not in (None, "") else clamp_export_dpi(1200)
    return dpi, dpi / float(_NATIVE_EXPORT_DPI)


def _with_frame_spec(recipe: dict, frame_spec, root_dir=None) -> dict:
    """Attach the Card Builder's frame layers to the face the renderer will draw (the first one)."""
    spec = _prepare_frame_spec(frame_spec, root_dir)
    if spec is None or not recipe.get("recipes"):
        return recipe
    recipe = dict(recipe)
    recipe["recipes"] = [{**recipe["recipes"][0], "frame_spec": spec}, *recipe["recipes"][1:]]
    return recipe


def _face_recipe(recipe: dict, face_index: int, frame_spec, root_dir=None) -> dict:
    """The recipe reduced to one face (render_recipe draws the first), with its frame spec."""
    recipes = recipe.get("recipes") or []
    chosen = [r for r in recipes if (r.get("face_index") or 0) == face_index] or recipes[:1]
    return _with_frame_spec({**recipe, "recipes": chosen}, frame_spec, root_dir)


def _face_specs(raw) -> Dict[int, Any]:
    """frame_specs[project_id] is either one spec (face 0, older clients) or {face_index: spec}."""
    if not isinstance(raw, dict):
        return {}
    if isinstance(raw.get("layers"), list):
        return {0: raw}
    out = {}
    for key, spec in raw.items():
        try:
            out[int(key)] = spec
        except (TypeError, ValueError):
            continue
    return out


def _safe_folder_segment(raw: Any) -> str:
    """Sanitize a Card Builder folder name into a single safe subdirectory name, or '' if none."""
    text = str(raw or "").strip()
    if not text:
        return ""
    cleaned = re.sub(r'[<>:"/\\|?*\x00-\x1f]+', "_", text)
    cleaned = re.sub(r"\s+", " ", cleaned).strip(" .")
    if not cleaned or cleaned in (".", ".."):
        return ""
    return cleaned


@router.post("/folders/ensure")
async def api_cb_ensure_folder(payload: Dict[str, Any] = Body(...)):
    """Create (or rename) project card subfolders under cards/fronts and cards/backs."""
    root_dir = (payload.get("root_dir") or "").strip()
    if not root_dir or not os.path.isdir(root_dir):
        raise HTTPException(status_code=400, detail="Invalid active project.")
    folder = _safe_folder_segment(payload.get("folder"))
    old_folder = _safe_folder_segment(payload.get("old_folder"))
    if not folder:
        raise HTTPException(status_code=400, detail="Invalid folder name.")
    paths = ensure_workspace_subdirs(root_dir)
    for base_dir in (paths["fronts"], paths["backs"], os.path.join(paths["cards"], "png")):
        if old_folder and old_folder != folder:
            old_p = os.path.join(base_dir, old_folder)
            new_p = os.path.join(base_dir, folder)
            if os.path.isdir(old_p) and not os.path.exists(new_p):
                os.rename(old_p, new_p)
                continue
        if base_dir in (paths["fronts"], paths["backs"]):
            os.makedirs(os.path.join(base_dir, folder), exist_ok=True)
    return {"status": "ok", "folder": folder}


@router.post("/export-batch")
async def api_cb_export_batch(payload: Dict[str, Any] = Body(...)):
    """Render each project to PNG or PDF with collision detection (overwrite, rename, auto_tag)."""
    root_dir = (payload.get("root_dir") or "").strip()
    project_ids = payload.get("project_ids") or []
    target_dir = (payload.get("target_dir") or "").strip()
    frame_specs = payload.get("frame_specs") if isinstance(payload.get("frame_specs"), dict) else {}
    export_format = str(payload.get("export_format") or "png").lower()
    collision_mode = str(payload.get("collision_mode") or "overwrite").lower()
    custom_names = payload.get("custom_names") if isinstance(payload.get("custom_names"), dict) else {}
    folder_by_id = payload.get("folder_by_id") if isinstance(payload.get("folder_by_id"), dict) else {}
    skip_ids = {str(x) for x in (payload.get("skip_ids") or []) if x}

    if export_format not in ("png", "pdf"):
        raise HTTPException(status_code=400, detail="Unsupported export format: %s" % export_format)
    if not root_dir or not os.path.isdir(root_dir):
        raise HTTPException(status_code=400, detail="Invalid active project.")
    if not project_ids:
        raise HTTPException(status_code=400, detail="No projects selected for export.")

    dpi, scale = _export_scale(payload)
    paths = ensure_workspace_subdirs(root_dir)
    if target_dir:
        front_dir = back_dir = target_dir
        back_suffix = "_back"
    elif export_format == "pdf":
        front_dir, back_dir, back_suffix = paths["fronts"], paths["backs"], ""
    else:
        front_dir = back_dir = os.path.join(paths["cards"], "png")
        back_suffix = "_back"
    os.makedirs(front_dir, exist_ok=True)
    os.makedirs(back_dir, exist_ok=True)

    loaded_items = []
    for project_id in project_ids:
        project = load_project_file(project_id, root_dir=root_dir)
        if project is None or not project.get("recipe"):
            raise HTTPException(status_code=404, detail="Proyecto no encontrado.")
        custom_raw = str(custom_names.get(project_id) or "").strip()
        raw_name = custom_raw or str(project.get("name") or "").strip()
        if not raw_name or raw_name.lower() in ("untitled", "unknown", "card", "new card"):
            stem = safe_card_filename(f"{raw_name or 'card'}_{str(project_id)[:6]}")
        else:
            stem = safe_card_filename(raw_name)
        folder_seg = "" if target_dir else _safe_folder_segment(folder_by_id.get(project_id) or "")
        face_indexes = sorted({(r.get("face_index") or 0) for r in project["recipe"].get("recipes") or []}) or [0]
        double_faced = len(face_indexes) >= 2
        loaded_items.append((project_id, project, stem, folder_seg, face_indexes, double_faced))

    def _dirs_for_folder(folder_seg: str):
        if folder_seg:
            return os.path.join(front_dir, folder_seg), os.path.join(back_dir, folder_seg)
        return front_dir, back_dir

    def _paths_for_stem(cand_stem: str, folder_seg: str, double_faced: bool) -> list[str]:
        f_dir, b_dir = _dirs_for_folder(folder_seg)
        res = [os.path.join(f_dir, f"{cand_stem}.{export_format}")]
        if double_faced:
            res.append(os.path.join(b_dir, f"{cand_stem}{back_suffix}.{export_format}"))
        return res

    def _next_auto_stem(base_stem: str, folder_seg: str, double_faced: bool, used: set[tuple[str, str]]) -> str:
        idx = 1
        while True:
            cand = f"{base_stem}_{idx}"
            if (folder_seg, cand) not in used and not any(os.path.exists(fp) for fp in _paths_for_stem(cand, folder_seg, double_faced)):
                return cand
            idx += 1

    if collision_mode == "check":
        collisions = []
        seen_stems: set[tuple[str, str]] = set()
        for project_id, project, stem, folder_seg, _face_indexes, double_faced in loaded_items:
            target_paths = _paths_for_stem(stem, folder_seg, double_faced)
            disk_hit = next((fp for fp in target_paths if os.path.exists(fp)), None)
            batch_hit = (folder_seg, stem) in seen_stems
            if disk_hit or batch_hit:
                suggested = _next_auto_stem(stem, folder_seg, double_faced, seen_stems)
                collisions.append({
                    "project_id": project_id,
                    "name": project.get("name") or stem,
                    "stem": stem,
                    "folder": folder_seg,
                    "existing_path": disk_hit or target_paths[0],
                    "disk_collision": bool(disk_hit),
                    "suggested_name": suggested,
                })
                seen_stems.add((folder_seg, suggested))
            else:
                seen_stems.add((folder_seg, stem))
        if collisions:
            return {"status": "collision", "collisions": collisions}

    render_jobs = []
    skipped_count = 0
    used_stems: set[tuple[str, str]] = set()
    for project_id, project, stem, folder_seg, face_indexes, double_faced in loaded_items:
        if str(project_id) in skip_ids:
            skipped_count += 1
            continue
        final_stem = stem
        target_paths = _paths_for_stem(final_stem, folder_seg, double_faced)
        has_conflict = (folder_seg, final_stem) in used_stems or any(os.path.exists(fp) for fp in target_paths)
        if collision_mode == "skip" and has_conflict:
            skipped_count += 1
            continue
        if collision_mode == "auto_tag" and has_conflict:
            final_stem = _next_auto_stem(final_stem, folder_seg, double_faced, used_stems)
        used_stems.add((folder_seg, final_stem))

        f_dir, b_dir = _dirs_for_folder(folder_seg)
        os.makedirs(f_dir, exist_ok=True)
        if double_faced:
            os.makedirs(b_dir, exist_ok=True)
        specs = _face_specs(frame_specs.get(project_id))
        for face_index in face_indexes[:2] if double_faced else face_indexes[:1]:
            is_back = double_faced and face_index == face_indexes[1]
            out_dir, suffix = (b_dir, back_suffix) if is_back else (f_dir, "")
            out_path = os.path.join(out_dir, f"{final_stem}{suffix}.{export_format}")
            render_jobs.append((project["recipe"], face_index, specs.get(face_index), out_path, is_back))

    def _run_job(job):
        base_recipe, face_idx, f_spec, out_p, is_b = job
        recipe = _face_recipe(base_recipe, face_idx, f_spec, root_dir)
        if export_format == "pdf":
            img = render_recipe_image(recipe, scale=scale)["image"]
            card_image_to_pdf(img, out_p)
        else:
            save_recipe_png(recipe, out_p, scale=scale)
        return out_p, is_b

    files, backs = [], []
    if render_jobs:
        loop = asyncio.get_running_loop()

        def _execute_batch():
            workers = min(len(render_jobs), max(1, min(6, os.cpu_count() or 2)))
            if workers <= 1:
                return [_run_job(j) for j in render_jobs]
            with ThreadPoolExecutor(max_workers=workers) as pool:
                return list(pool.map(_run_job, render_jobs))

        results = await loop.run_in_executor(None, _execute_batch)
        for out_path, is_back in results:
            (backs if is_back else files).append(out_path)

    return {
        "status": "ok",
        "format": export_format,
        "dpi": dpi,
        "dest_dir": front_dir,
        "backs_dir": back_dir,
        "exported_count": len(files),
        "skipped_count": skipped_count,
        "back_count": len(backs),
        "files": files,
        "back_files": backs,
    }


def _resolve_back_source(source, root_dir):
    """Map a card back reference to local bytes/path or an http(s) URL the caller can fetch."""
    raw = str(source or "").strip()
    if raw.startswith("/assets/"):
        path = os.path.join(ASSETS_DIR, urllib.parse.unquote(raw[len("/assets/"):]).lstrip("/"))
        return path if os.path.isfile(path) else None
    return _resolve_art_ref(raw, root_dir)


@router.post("/export-backs")
async def api_cb_export_backs(payload: Dict[str, Any] = Body(...)):
    """Write one standard 63.5x88.9mm PDF per card back into cards/backs/<name>.pdf.

    The Deck Generator pairs each back with the same-named front (cards/fronts/<name>.pdf).
    Transform cards are skipped client-side: their second face already goes to cards/backs
    through export-batch, which this endpoint does not touch.
    """
    root_dir = (payload.get("root_dir") or "").strip()
    entries = payload.get("entries") or []
    if not root_dir or not os.path.isdir(root_dir):
        raise HTTPException(status_code=400, detail="Invalid active project.")
    dpi = clamp_export_dpi(payload.get("export_dpi") or payload.get("dpi") or 1200)
    skip_existing = bool(payload.get("skip_existing"))
    backs_dir = ensure_workspace_subdirs(root_dir)["backs"]
    os.makedirs(backs_dir, exist_ok=True)

    def _export_all_backs():
        files = []
        skipped = 0
        # Cache rendered PDF bytes per unique back source so 80 cards sharing default-back.png
        # resize & encode once instead of 80 times.
        pdf_cache: Dict[Any, bytes] = {}
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            raw_name = str(entry.get("name") or "").strip()
            if not raw_name:
                continue
            name = safe_card_filename(raw_name)
            if not name:
                continue
            folder_seg = _safe_folder_segment(entry.get("folder") or "")
            entry_back_dir = os.path.join(backs_dir, folder_seg) if folder_seg else backs_dir
            os.makedirs(entry_back_dir, exist_ok=True)
            dest = os.path.join(entry_back_dir, f"{name}.pdf")
            if skip_existing and os.path.isfile(dest):
                skipped += 1
                continue
            raw_src = entry.get("source")
            cache_key = str(raw_src or "").strip()
            pdf_bytes = pdf_cache.get(cache_key) if cache_key else None
            if pdf_bytes is None:
                resolved = _resolve_back_source(raw_src, root_dir)
                if not resolved:
                    continue
                if isinstance(resolved, str) and urllib.parse.urlsplit(resolved).scheme in ("http", "https"):
                    resolved = httpx.get(resolved, timeout=30, follow_redirects=True, headers={"User-Agent": USER_AGENT}).content
                if isinstance(resolved, str) and resolved.lower().endswith(".pdf") and os.path.isfile(resolved):
                    with open(resolved, "rb") as rf:
                        pdf_bytes = rf.read()
                else:
                    pdf_bytes = image_to_standard_pdf_bytes(resolved, dpi=dpi)
                if cache_key and not cache_key.startswith("data:"):
                    pdf_cache[cache_key] = pdf_bytes
            with open(dest, "wb") as f:
                f.write(pdf_bytes)
            files.append(dest)
        return files, skipped

    loop = asyncio.get_running_loop()
    files, skipped_count = await loop.run_in_executor(None, _export_all_backs)
    return {"status": "ok", "exported_count": len(files), "skipped_count": skipped_count, "files": files}


@router.post("/export")
async def api_cb_export(payload: Dict[str, Any] = Body(...)):
    root_dir = (payload.get("root_dir") or "").strip() or None
    project = load_project_file(payload.get("project_id") or "", root_dir=root_dir)
    if project is None:
        raise HTTPException(status_code=404, detail="Proyecto no encontrado.")

    face_index = payload.get("face_index")
    face_index = 0 if face_index is None else int(face_index)
    recipe = dict(project.get("recipe") or {})
    all_recipes = recipe.get("recipes") or []
    faces = [r for r in all_recipes if (r.get("face_index") or 0) == face_index]
    if faces:
        target_face = dict(faces[0])
        if isinstance(payload.get("text_layers"), dict):
            merged_tl = dict(target_face.get("text_layers") or {})
            for k, v in payload["text_layers"].items():
                if isinstance(v, dict):
                    merged_tl[k] = {**(merged_tl.get(k) or {}), **v}
            target_face["text_layers"] = merged_tl
        spec = _prepare_frame_spec(payload.get("frame_spec"), root_dir)
        if spec is not None:
            target_face["frame_spec"] = spec
        recipe["recipes"] = [target_face]

    art_override = None
    data_url = payload.get("art_override_dataurl")
    if data_url:
        art_override = _decode_data_url(data_url)

    fd, out_path = tempfile.mkstemp(suffix=".png")
    os.close(fd)
    try:
        save_recipe_png(recipe, out_path, art_override=art_override, scale=_export_scale(payload)[1])
        with open(out_path, "rb") as handle:
            png_bytes = handle.read()
    except Exception as exc:
        return JSONResponse(status_code=500, content={"error": str(exc)})
    finally:
        if os.path.exists(out_path):
            os.remove(out_path)

    return Response(
        content=png_bytes,
        media_type="image/png",
        headers={"Content-Disposition": 'attachment; filename="card.png"'},
    )

