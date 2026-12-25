import datetime
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from typing import Any, Dict, Optional

import urllib.parse
from config import ASSETS_DIR, DEFAULT_FRAME_PROFILE

STATE_FILENAME = "state.json"
STATE_DIRNAME = "state"
STATE_PROJECT_FILE = "project.json"
STATE_CARDS_TEXT_FILE = "cards.json"
STATE_CARDS_ART_FILE = "cards_art.json"
STATE_CARDS_LAYOUT_FILE = "cards_layout.json"

_CARD_TEXT_FIELDS = (
    "id",
    "name",
    "original_name",
    "official_name",
    "mana_cost",
    "type_line",
    "oracle_text",
    "flavor_text",
    "power",
    "toughness",
    "loyalty",
    "set",
    "set_name",
    "collector_number",
    "rarity",
    "artist",
    "count",
    "face_names",
    "adventure",
    "dfc",
)
_CARD_TEXT_FIELDS_SET = set(_CARD_TEXT_FIELDS)

_FACE_TEXT_FIELDS = (
    "name",
    "original_name",
    "official_name",
    "mana_cost",
    "type_line",
    "oracle_text",
    "flavor_text",
    "power",
    "toughness",
    "loyalty",
    "set",
    "rarity",
    "artist",
    "adventure",
)
_FACE_TEXT_FIELDS_SET = set(_FACE_TEXT_FIELDS)

_CARD_ART_FIELDS = (
    "art_crop_url",
    "art_source_url",
    "custom_art_data",
    "custom_back",
    "image",
    "art_crop",
    "scryfall_uri",
)
_CARD_ART_FIELDS_SET = set(_CARD_ART_FIELDS)

_FACE_ART_FIELDS = (
    "art_crop_url",
    "art_source_url",
    "custom_art_data",
)
_FACE_ART_FIELDS_SET = set(_FACE_ART_FIELDS)


def to_project_rel_path(root_dir: Optional[str], ref: Optional[str]) -> str:
    """Normalize any path inside root_dir to a POSIX relative path from root_dir."""
    raw = str(ref or "").strip()
    if not raw or not root_dir:
        return raw
    if raw.startswith(("http://", "https://", "data:", "blob:", "/assets/", "/static/")):
        return raw
    if raw.startswith(("assets/", "static/")):
        return "/" + raw
    if raw.startswith(("/api/card-builder/art-file", "api/card-builder/art-file")):
        qs = urllib.parse.parse_qs(urllib.parse.urlsplit(raw).query)
        rel = (qs.get("rel") or [""])[0].replace("\\", "/").lstrip("/")
        if rel:
            if rel.startswith(("api/", "assets/", "static/")):
                return "/" + rel
            return rel
    if raw.startswith("/api/"):
        return raw
    if raw.startswith("api/"):
        return "/" + raw
    abs_root = os.path.abspath(root_dir)
    norm = raw.replace("\\", "/")
    if os.path.isabs(raw):
        abs_ref = os.path.abspath(raw)
        try:
            if os.path.commonpath([abs_root, abs_ref]) == abs_root:
                rel = os.path.relpath(abs_ref, abs_root).replace("\\", "/")
                return "" if rel == "." else rel
        except ValueError:
            pass
        return raw
    return norm.lstrip("/")


def resolve_project_path(root_dir: Optional[str], ref: Optional[str], allow_dir: bool = False) -> Optional[str]:
    """Resolve a project-relative path, /assets/... URL, /api/card-builder/art-file URL, or absolute path."""
    raw = str(ref or "").strip()
    if not raw:
        return None
    if raw.startswith("/assets/"):
        rel = urllib.parse.unquote(raw[len("/assets/"):]).lstrip("/")
        cand = os.path.abspath(os.path.join(ASSETS_DIR, rel))
        if (os.path.isdir(cand) if allow_dir else os.path.isfile(cand)):
            return cand
        return None
    if raw.startswith("/api/card-builder/art-file"):
        qs = urllib.parse.parse_qs(urllib.parse.urlsplit(raw).query)
        q_root = (qs.get("root_dir") or [root_dir or ""])[0]
        q_rel = (qs.get("rel") or [""])[0].replace("\\", "/").lstrip("/")
        if q_root and q_rel:
            abs_root = os.path.abspath(q_root)
            cand = os.path.abspath(os.path.join(abs_root, q_rel))
            try:
                if os.path.commonpath([abs_root, cand]) == abs_root:
                    if (os.path.isdir(cand) if allow_dir else os.path.isfile(cand)):
                        return cand
            except ValueError:
                pass
        return None
    if raw.startswith(("http://", "https://", "data:", "blob:", "/api/", "/static/")):
        return None
    if root_dir:
        abs_root = os.path.abspath(root_dir)
        norm = raw.replace("\\", "/").lstrip("/")
        if norm and not os.path.isabs(raw):
            cand = os.path.abspath(os.path.join(abs_root, norm))
            try:
                if os.path.commonpath([abs_root, cand]) == abs_root:
                    if (os.path.isdir(cand) if allow_dir else os.path.isfile(cand)):
                        return cand
            except ValueError:
                pass
    if os.path.isabs(raw):
        cand = os.path.abspath(raw)
        if (os.path.isdir(cand) if allow_dir else os.path.isfile(cand)):
            return cand
    return None



def to_project_rel_path(root_dir: Optional[str], ref: Optional[str]) -> str:
    """Normalize any path inside root_dir to a POSIX relative path from root_dir."""
    raw = str(ref or "").strip()
    if not raw or not root_dir:
        return raw
    if raw.startswith(("http://", "https://", "data:", "blob:", "/assets/", "/static/")):
        return raw
    if raw.startswith("/api/card-builder/art-file"):
        qs = urllib.parse.parse_qs(urllib.parse.urlsplit(raw).query)
        rel = (qs.get("rel") or [""])[0].replace("\\", "/").lstrip("/")
        if rel:
            return rel
    abs_root = os.path.abspath(root_dir)
    norm = raw.replace("\\", "/")
    if os.path.isabs(raw):
        abs_ref = os.path.abspath(raw)
        try:
            if os.path.commonpath([abs_root, abs_ref]) == abs_root:
                rel = os.path.relpath(abs_ref, abs_root).replace("\\", "/")
                return "" if rel == "." else rel
        except ValueError:
            pass
        return raw
    return norm.lstrip("/")


def resolve_project_path(root_dir: Optional[str], ref: Optional[str], allow_dir: bool = False) -> Optional[str]:
    """Resolve a project-relative path, /assets/... URL, /api/card-builder/art-file URL, or absolute path."""
    raw = str(ref or "").strip()
    if not raw:
        return None
    if raw.startswith("/assets/"):
        rel = urllib.parse.unquote(raw[len("/assets/"):]).lstrip("/")
        cand = os.path.abspath(os.path.join(ASSETS_DIR, rel))
        if (os.path.isdir(cand) if allow_dir else os.path.isfile(cand)):
            return cand
        return None
    if raw.startswith("/api/card-builder/art-file"):
        qs = urllib.parse.parse_qs(urllib.parse.urlsplit(raw).query)
        q_root = (qs.get("root_dir") or [root_dir or ""])[0]
        q_rel = (qs.get("rel") or [""])[0].replace("\\", "/").lstrip("/")
        if q_root and q_rel:
            abs_root = os.path.abspath(q_root)
            cand = os.path.abspath(os.path.join(abs_root, q_rel))
            try:
                if os.path.commonpath([abs_root, cand]) == abs_root:
                    if (os.path.isdir(cand) if allow_dir else os.path.isfile(cand)):
                        return cand
            except ValueError:
                pass
        return None
    if raw.startswith(("http://", "https://", "data:", "blob:", "/api/", "/static/")):
        return None
    if root_dir:
        abs_root = os.path.abspath(root_dir)
        norm = raw.replace("\\", "/").lstrip("/")
        if norm and not os.path.isabs(raw):
            cand = os.path.abspath(os.path.join(abs_root, norm))
            try:
                if os.path.commonpath([abs_root, cand]) == abs_root:
                    if (os.path.isdir(cand) if allow_dir else os.path.isfile(cand)):
                        return cand
            except ValueError:
                pass
    if os.path.isabs(raw):
        cand = os.path.abspath(raw)
        if (os.path.isdir(cand) if allow_dir else os.path.isfile(cand)):
            return cand
    return None


DEFAULT_DECK_GEN_CONFIG = {
    "source_folder": "",
    "paper": "a4",
    "paper_w_mm": 210.0,
    "paper_h_mm": 297.0,
    "paper_overrides": {},
    "custom_papers": {},
    "landscape": False,
    "cut": "corners",
    "cut_faces": "both",
    "card_spacing": 0.0,
    "color": "#ff0000",
    "thickness": 0.5,
    "mark_len": 3.0,
    "duplex_flip": True,
    "view_mode": "both",
    "export_dpi": 300,
    "card_scales": {},
    "custom_backs": {},
    "generic_back": "",
    "force_generic_back": False,
    "dfc_backs": False,
    # Duplex registration fix per paper key ("a4", "a3-landscape"…): {"x": mm, "y": mm}.
    "back_offsets": {},
    "bleed_mm": 0.0,  # border around the card block, only where it faces the white sheet
    "bleed_visible": True,
    "bleed_color": "#000000",
    "gap_visible": True,
    "gap_color": "#000000",
    "excluded_cards": [],
    "extra_cards": [],
}


def default_project_state(root_dir: str, project_name: Optional[str] = None) -> Dict[str, Any]:
    now = datetime.datetime.now(datetime.timezone.utc).isoformat()
    abs_root = os.path.abspath(root_dir)
    name = (project_name or os.path.basename(abs_root) or "DeckGen Project").strip()
    return {
        "version": 2,
        "project_name": name,
        "root_dir": abs_root,
        "created_at": now,
        "updated_at": now,
        "card_builder": {
            "cards": [],
            "folders": [],
            "ready_ids": [],
            "active_card_id": None,
            "global_frame_style": DEFAULT_FRAME_PROFILE,
            "export_dpi": 1200,
            "export_format": "pdf",
        },
        "deck_generator": dict(DEFAULT_DECK_GEN_CONFIG),
    }


def ensure_workspace_subdirs(root_dir: str) -> Dict[str, str]:
    abs_root = os.path.abspath(root_dir)
    paths = {
        "root": abs_root,
        "cards": os.path.join(abs_root, "cards"),
        "fronts": os.path.join(abs_root, "cards", "fronts"),
        "backs": os.path.join(abs_root, "cards", "backs"),
        "json": os.path.join(abs_root, "cards", "json"),
        "sheets": os.path.join(abs_root, "sheets"),
        "generated_art": os.path.join(abs_root, "generated_art"),
        "state": os.path.join(abs_root, STATE_DIRNAME),
        "cache": os.path.join(abs_root, ".deckgen_cache"),
    }
    for p in paths.values():
        os.makedirs(p, exist_ok=True)
    return paths


def atomic_write_json(path: str, payload: Dict[str, Any]) -> None:
    parent = os.path.dirname(os.path.abspath(path))
    os.makedirs(parent, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(dir=parent, suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False, indent=2)
        os.replace(tmp_path, path)
    except Exception:
        if os.path.exists(tmp_path):
            os.unlink(tmp_path)
        raise


def create_project(root_dir: str, project_name: Optional[str] = None) -> Dict[str, Any]:
    if not root_dir or not str(root_dir).strip():
        raise ValueError("Root directory path is required.")
    abs_root = os.path.abspath(os.path.expanduser(root_dir.strip()))
    ensure_workspace_subdirs(abs_root)
    state = default_project_state(abs_root, project_name)
    _write_split_state(abs_root, state)
    return state


def normalize_loaded_state(raw: Dict[str, Any], fallback_root: Optional[str] = None) -> Dict[str, Any]:
    root = raw.get("root_dir") or fallback_root or os.getcwd()
    base = default_project_state(root, raw.get("project_name"))
    if isinstance(raw.get("created_at"), str):
        base["created_at"] = raw["created_at"]
    base["updated_at"] = datetime.datetime.now(datetime.timezone.utc).isoformat()

    cb = raw.get("card_builder") or {}
    if isinstance(cb, dict):
        if isinstance(cb.get("cards"), list):
            base["card_builder"]["cards"] = cb["cards"]
        elif isinstance(raw.get("cards"), list):
            base["card_builder"]["cards"] = raw["cards"]
        if isinstance(cb.get("folders"), list):
            seen_f = set()
            clean_folders = []
            for fn in cb["folders"]:
                s = str(fn or "").strip()
                if s and s.lower() not in seen_f:
                    seen_f.add(s.lower())
                    clean_folders.append(s)
            base["card_builder"]["folders"] = clean_folders
        if isinstance(cb.get("ready_ids"), list):
            base["card_builder"]["ready_ids"] = cb["ready_ids"]
        base["card_builder"]["active_card_id"] = cb.get("active_card_id")
        if cb.get("global_frame_style"):
            base["card_builder"]["global_frame_style"] = cb["global_frame_style"]
        if cb.get("export_dpi"):
            base["card_builder"]["export_dpi"] = cb["export_dpi"]
        if cb.get("export_format") in ("pdf", "png"):
            base["card_builder"]["export_format"] = cb["export_format"]
        if cb.get("default_back"):
            base["card_builder"]["default_back"] = cb["default_back"]

    dg = raw.get("deck_generator") or {}
    if isinstance(dg, dict):
        for k, v in DEFAULT_DECK_GEN_CONFIG.items():
            if k in dg and dg[k] is not None:
                base["deck_generator"][k] = dg[k]
        abs_root = base["root_dir"]
        if base["deck_generator"].get("source_folder"):
            base["deck_generator"]["source_folder"] = to_project_rel_path(abs_root, base["deck_generator"]["source_folder"])
        if base["deck_generator"].get("generic_back"):
            base["deck_generator"]["generic_back"] = to_project_rel_path(abs_root, base["deck_generator"]["generic_back"])
        if isinstance(base["deck_generator"].get("custom_backs"), dict):
            base["deck_generator"]["custom_backs"] = {
                str(k): ("__default__" if v == "__default__" else to_project_rel_path(abs_root, v))
                for k, v in base["deck_generator"]["custom_backs"].items()
                if v
            }
        raw_excluded = base["deck_generator"].get("excluded_cards")
        base["deck_generator"]["excluded_cards"] = (
            [str(x).strip() for x in raw_excluded if str(x or "").strip()]
            if isinstance(raw_excluded, list) else []
        )
        raw_extra = base["deck_generator"].get("extra_cards")
        base["deck_generator"]["extra_cards"] = (
            [to_project_rel_path(abs_root, str(x).strip()) for x in raw_extra if str(x or "").strip()]
            if isinstance(raw_extra, list) else []
        )
        scales = base["deck_generator"].get("card_scales")
        if isinstance(scales, dict) and scales:
            from services.deck_service import migrate_index_card_scales
            raw_source = base["deck_generator"].get("source_folder") or ""
            source = resolve_project_path(abs_root, raw_source, allow_dir=True) or os.path.join(abs_root, "cards", "fronts")
            base["deck_generator"]["card_scales"] = migrate_index_card_scales(scales, source)

    # Normalize card_builder relative paths inside root_dir
    abs_root = base["root_dir"]
    if base["card_builder"].get("default_back"):
        base["card_builder"]["default_back"] = to_project_rel_path(abs_root, base["card_builder"]["default_back"])
    for card in base["card_builder"].get("cards") or []:
        if isinstance(card, dict):
            if card.get("custom_back"):
                card["custom_back"] = to_project_rel_path(abs_root, card["custom_back"])
            if card.get("art_crop_url"):
                card["art_crop_url"] = to_project_rel_path(abs_root, card["art_crop_url"])

    return base


def _state_dir_paths(abs_root: str) -> Dict[str, str]:
    sdir = os.path.join(abs_root, STATE_DIRNAME)
    return {
        "dir": sdir,
        "project": os.path.join(sdir, STATE_PROJECT_FILE),
        "cards_text": os.path.join(sdir, STATE_CARDS_TEXT_FILE),
        "cards_art": os.path.join(sdir, STATE_CARDS_ART_FILE),
        "cards_layout": os.path.join(sdir, STATE_CARDS_LAYOUT_FILE),
    }


def has_project_state(root_dir: Optional[str]) -> bool:
    if not root_dir:
        return False
    abs_root = os.path.abspath(os.path.expanduser(str(root_dir).strip()))
    sp = _state_dir_paths(abs_root)
    return os.path.isfile(sp["project"]) or os.path.isfile(os.path.join(abs_root, STATE_FILENAME))


def _split_state_to_parts(state: Dict[str, Any]):
    cb = state.get("card_builder") or {}
    cards = cb.get("cards") if isinstance(cb.get("cards"), list) else []

    cards_text = []
    cards_art: Dict[str, Any] = {}
    cards_layout: Dict[str, Any] = {}
    card_order = []

    for idx, card in enumerate(cards):
        if not isinstance(card, dict):
            continue
        cid = str(card.get("id") or card.get("project_id") or f"card_{idx}")
        card_order.append(cid)

        # 1. Lightweight text & gameplay attributes (AI-friendly)
        t_entry: Dict[str, Any] = {"id": cid}
        for k in _CARD_TEXT_FIELDS:
            if k == "id":
                continue
            if k in card and card[k] is not None:
                if k in ("official_name", "original_name") and card[k] == "":
                    continue
                t_entry[k] = card[k]

        # 2. Independent art paths / URLs / backs
        a_entry: Dict[str, Any] = {}
        if card.get("name"):
            a_entry["name"] = card["name"]
        for k in _CARD_ART_FIELDS:
            val = card.get(k)
            if val not in (None, ""):
                a_entry[k] = val

        # 3. Visual/layout/frame attributes (everything else)
        l_entry: Dict[str, Any] = {}
        for k, v in card.items():
            if k in _CARD_TEXT_FIELDS_SET or k in _CARD_ART_FIELDS_SET or k == "faces_ui":
                continue
            l_entry[k] = v

        # 4. Per-face split (avoid duplicating face 0 text/art on single-faced cards)
        faces_ui = card.get("faces_ui")
        if isinstance(faces_ui, dict) and faces_ui:
            multi_face = len(faces_ui) >= 2
            l_faces: Dict[str, Any] = {}
            t_faces: Dict[str, Any] = {}
            a_faces: Dict[str, Any] = {}
            for f_key, f_snap in faces_ui.items():
                if not isinstance(f_snap, dict):
                    continue
                fk = str(f_key)
                ft: Dict[str, Any] = {}
                fa: Dict[str, Any] = {}
                fl: Dict[str, Any] = {}
                for k, v in f_snap.items():
                    if k in _FACE_TEXT_FIELDS_SET:
                        if v is not None:
                            ft[k] = v
                    elif k in _FACE_ART_FIELDS_SET:
                        if v not in (None, ""):
                            fa[k] = v
                    else:
                        fl[k] = v
                l_faces[fk] = fl
                text_differs = any(ft.get(k) != card.get(k) for k in _FACE_TEXT_FIELDS if k in ft)
                if multi_face or fk != "0" or text_differs:
                    if ft:
                        t_faces[fk] = ft
                art_differs = any(fa.get(k) != card.get(k) for k in _FACE_ART_FIELDS if k in fa)
                if multi_face or fk != "0" or art_differs:
                    if fa:
                        a_faces[fk] = fa
            if l_faces:
                l_entry["faces_ui"] = l_faces
            if t_faces:
                t_entry["faces"] = t_faces
            if a_faces:
                a_entry["faces"] = a_faces

        cards_text.append(t_entry)
        if a_entry:
            cards_art[cid] = a_entry
        if l_entry:
            cards_layout[cid] = l_entry

    cb_meta = {k: v for k, v in cb.items() if k != "cards"}
    cb_meta["card_order"] = card_order
    project_doc = {
        "version": 3,
        "project_name": state.get("project_name"),
        "root_dir": state.get("root_dir"),
        "created_at": state.get("created_at"),
        "updated_at": state.get("updated_at"),
        "card_builder": cb_meta,
        "deck_generator": state.get("deck_generator") or dict(DEFAULT_DECK_GEN_CONFIG),
    }
    return project_doc, cards_text, cards_art, cards_layout


def _merge_split_state(
    project_doc: Dict[str, Any],
    cards_text: Any,
    cards_art: Any,
    cards_layout: Any,
) -> Dict[str, Any]:
    art_map = cards_art if isinstance(cards_art, dict) else {}
    layout_map = cards_layout if isinstance(cards_layout, dict) else {}
    text_list = cards_text if isinstance(cards_text, list) else []

    cards = []
    for idx, t_entry in enumerate(text_list):
        if not isinstance(t_entry, dict):
            continue
        cid = str(t_entry.get("id") or f"card_{idx}")
        a_entry = art_map.get(cid) if isinstance(art_map.get(cid), dict) else {}
        l_entry = layout_map.get(cid) if isinstance(layout_map.get(cid), dict) else {}

        card: Dict[str, Any] = {}
        # Base: visual/layout fields
        for k, v in l_entry.items():
            if k != "faces_ui":
                card[k] = v
        # Overlay: art fields (skip helper 'name' & nested 'faces')
        for k, v in a_entry.items():
            if k not in ("name", "faces"):
                card[k] = v
        # Overlay: text & gameplay fields (highest priority for AI edits)
        for k, v in t_entry.items():
            if k != "faces":
                card[k] = v
        card["id"] = cid

        # Rebuild faces_ui if any face data exists
        l_faces = l_entry.get("faces_ui") if isinstance(l_entry.get("faces_ui"), dict) else {}
        t_faces = t_entry.get("faces") if isinstance(t_entry.get("faces"), dict) else {}
        a_faces = a_entry.get("faces") if isinstance(a_entry.get("faces"), dict) else {}
        all_face_keys = sorted(set(l_faces.keys()) | set(t_faces.keys()) | set(a_faces.keys()))
        if all_face_keys:
            faces_ui: Dict[str, Any] = {}
            for fk in all_face_keys:
                merged_face: Dict[str, Any] = {}
                if isinstance(l_faces.get(fk), dict):
                    merged_face.update(l_faces[fk])
                # Art for this face (inherit top-level art on face 0 when not overridden)
                if isinstance(a_faces.get(fk), dict):
                    merged_face.update(a_faces[fk])
                elif fk == "0":
                    for ak in _FACE_ART_FIELDS:
                        if ak in card:
                            merged_face[ak] = card[ak]
                # Text for this face (inherit top-level text on face 0 when not overridden)
                if isinstance(t_faces.get(fk), dict):
                    merged_face.update(t_faces[fk])
                elif fk == "0":
                    for tk in _FACE_TEXT_FIELDS:
                        if tk in card:
                            merged_face[tk] = card[tk]
                faces_ui[fk] = merged_face
            card["faces_ui"] = faces_ui

        cards.append(card)

    cb_meta = dict(project_doc.get("card_builder") or {})
    cb_meta.pop("card_order", None)
    cb_meta["cards"] = cards

    return {
        "version": project_doc.get("version") or 3,
        "project_name": project_doc.get("project_name"),
        "root_dir": project_doc.get("root_dir"),
        "created_at": project_doc.get("created_at"),
        "updated_at": project_doc.get("updated_at"),
        "card_builder": cb_meta,
        "deck_generator": project_doc.get("deck_generator") or dict(DEFAULT_DECK_GEN_CONFIG),
    }


def _write_split_state(abs_root: str, state: Dict[str, Any]) -> None:
    sp = _state_dir_paths(abs_root)
    os.makedirs(sp["dir"], exist_ok=True)
    project_doc, cards_text, cards_art, cards_layout = _split_state_to_parts(state)
    atomic_write_json(sp["project"], project_doc)
    atomic_write_json(sp["cards_text"], cards_text)
    atomic_write_json(sp["cards_art"], cards_art)
    atomic_write_json(sp["cards_layout"], cards_layout)


def _read_json_safe(path: str, default: Any) -> Any:
    if not os.path.isfile(path):
        return default
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def read_cards_text_light(root_dir: Optional[str]) -> list:
    """Fast read of card text/gameplay metadata (~KB instead of 100+ MB full state)."""
    if not root_dir:
        return []
    abs_root = os.path.abspath(os.path.expanduser(str(root_dir).strip()))
    sp = _state_dir_paths(abs_root)
    try:
        if os.path.isfile(sp["cards_text"]):
            data = _read_json_safe(sp["cards_text"], [])
            return data if isinstance(data, list) else []
        legacy = os.path.join(abs_root, STATE_FILENAME)
        if os.path.isfile(legacy):
            raw = _read_json_safe(legacy, {})
            cards = (raw.get("card_builder") or {}).get("cards") or []
            return cards if isinstance(cards, list) else []
    except (OSError, ValueError):
        return []
    return []


def read_deck_back_refs_light(root_dir: Optional[str]) -> Dict[str, Any]:
    """Read back-face configuration from state/project.json + state/cards_art.json without loading layout."""
    out: Dict[str, Any] = {
        "cb_default_back": None,
        "cb_card_backs": {},
        "dg_generic_back": None,
        "dg_custom_backs": {},
    }
    if not root_dir:
        return out
    abs_root = os.path.abspath(os.path.expanduser(str(root_dir).strip()))
    sp = _state_dir_paths(abs_root)
    try:
        if os.path.isfile(sp["project"]):
            proj = _read_json_safe(sp["project"], {})
            cb_sec = proj.get("card_builder") or {}
            out["cb_default_back"] = cb_sec.get("default_back")
            dg_sec = proj.get("deck_generator") or {}
            out["dg_generic_back"] = dg_sec.get("generic_back")
            if isinstance(dg_sec.get("custom_backs"), dict):
                out["dg_custom_backs"] = dict(dg_sec["custom_backs"])
            art_map = _read_json_safe(sp["cards_art"], {})
            if isinstance(art_map, dict):
                for cid, entry in art_map.items():
                    if isinstance(entry, dict) and entry.get("custom_back"):
                        out["cb_card_backs"][str(entry.get("name") or cid)] = str(entry["custom_back"])
            return out

        legacy = os.path.join(abs_root, STATE_FILENAME)
        if os.path.isfile(legacy):
            raw = _read_json_safe(legacy, {})
            cb_sec = raw.get("card_builder") or {}
            out["cb_default_back"] = cb_sec.get("default_back")
            for c_item in cb_sec.get("cards") or []:
                if isinstance(c_item, dict) and c_item.get("custom_back"):
                    key = str(c_item.get("name") or c_item.get("project_id") or c_item.get("id") or "")
                    if key:
                        out["cb_card_backs"][key] = str(c_item["custom_back"])
            dg_sec = raw.get("deck_generator") or {}
            out["dg_generic_back"] = dg_sec.get("generic_back")
            if isinstance(dg_sec.get("custom_backs"), dict):
                out["dg_custom_backs"] = dict(dg_sec["custom_backs"])
    except (OSError, ValueError):
        pass
    return out


def load_project_from_dir(root_dir: str) -> Dict[str, Any]:
    if not root_dir or not str(root_dir).strip():
        raise ValueError("Root directory path is required.")
    abs_root = os.path.abspath(os.path.expanduser(root_dir.strip()))
    if not os.path.isdir(abs_root):
        raise FileNotFoundError(f"Directory not found: {abs_root}")
    # If the user picked the inner "state/" directory directly, step up to the project root.
    if (
        os.path.basename(abs_root).lower() == STATE_DIRNAME
        and os.path.isfile(os.path.join(abs_root, STATE_PROJECT_FILE))
        and not os.path.isdir(os.path.join(abs_root, STATE_DIRNAME))
    ):
        abs_root = os.path.dirname(abs_root)
    ensure_workspace_subdirs(abs_root)
    try:
        from services.card_project import remember_project_root
        remember_project_root(abs_root)
    except Exception:
        pass
    sp = _state_dir_paths(abs_root)
    legacy_path = os.path.join(abs_root, STATE_FILENAME)

    if os.path.isfile(sp["project"]):
        project_doc = _read_json_safe(sp["project"], {})
        old_root = project_doc.get("root_dir")
        cards_text = _read_json_safe(sp["cards_text"], [])
        cards_art = _read_json_safe(sp["cards_art"], {})
        cards_layout = _read_json_safe(sp["cards_layout"], {})
        raw = _merge_split_state(project_doc, cards_text, cards_art, cards_layout)
        raw["root_dir"] = abs_root
        state = normalize_loaded_state(raw, fallback_root=abs_root)
        if old_root != abs_root:
            _write_split_state(abs_root, state)
        return state

    if os.path.isfile(legacy_path):
        with open(legacy_path, "r", encoding="utf-8") as f:
            raw = json.load(f)
        # Migrate legacy state.json -> state/ folder and keep a backup of the legacy file.
        raw["root_dir"] = abs_root
        state = normalize_loaded_state(raw, fallback_root=abs_root)
        _write_split_state(abs_root, state)
        backup_path = os.path.join(abs_root, f"{STATE_FILENAME}.legacy.bak")
        try:
            if not os.path.exists(backup_path):
                os.replace(legacy_path, backup_path)
        except OSError:
            pass
        return state

    state = default_project_state(abs_root)
    _write_split_state(abs_root, state)
    return state


def save_project_state(root_dir: str, state: Dict[str, Any]) -> Dict[str, Any]:
    abs_root = os.path.abspath(os.path.expanduser(root_dir.strip()))
    ensure_workspace_subdirs(abs_root)
    normalized = normalize_loaded_state(state, fallback_root=abs_root)
    normalized["root_dir"] = abs_root
    _write_split_state(abs_root, normalized)
    return normalized


def next_versioned_dir(parent_dir: str, base_name: str) -> str:
    idx = 1
    while True:
        cand = os.path.join(parent_dir, f"{base_name}-{idx}")
        if not os.path.exists(cand):
            return cand
        idx += 1


def check_dir_collision(parent_dir: str, base_name: str) -> Dict[str, Any]:
    target = os.path.join(os.path.abspath(parent_dir), base_name)
    exists = os.path.isdir(target)
    has_files = False
    if exists:
        try:
            with os.scandir(target) as it:
                has_files = any(not e.name.startswith(".") for e in it)
        except OSError:
            has_files = False
    return {
        "target": target,
        "exists": exists,
        "has_files": has_files,
        "collision": exists and has_files,
        "next_version": next_versioned_dir(os.path.abspath(parent_dir), base_name),
    }


def resolve_collision_target(parent_dir: str, base_name: str, collision_mode: str = "version") -> str:
    abs_parent = os.path.abspath(parent_dir)
    os.makedirs(abs_parent, exist_ok=True)
    target = os.path.join(abs_parent, base_name)
    if collision_mode == "overwrite":
        if os.path.isdir(target):
            for entry in os.scandir(target):
                if entry.is_file() or entry.is_symlink():
                    os.unlink(entry.path)
                elif entry.is_dir():
                    shutil.rmtree(entry.path)
        os.makedirs(target, exist_ok=True)
        return target
    if collision_mode == "version":
        has_non_dot = False
        if os.path.isdir(target):
            with os.scandir(target) as it:
                has_non_dot = any(not e.name.startswith(".") for e in it)
        if has_non_dot:
            target = next_versioned_dir(abs_parent, base_name)
        os.makedirs(target, exist_ok=True)
        return target
    os.makedirs(target, exist_ok=True)
    return target


def pick_native_directory(initial_dir: Optional[str] = None) -> Dict[str, Any]:
    """Attempt native OS folder picker. On Linux, prefer zenity/kdialog (true OS picker); avoid Tk's small X11 dialog."""
    start_dir = initial_dir or os.path.expanduser("~")
    if sys.platform.startswith("linux"):
        if not (os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY")):
            return {"supported": False, "path": None, "reason": "No GUI display detected"}
        zenity = shutil.which("zenity")
        if zenity:
            try:
                proc = subprocess.run(
                    [zenity, "--file-selection", "--directory", "--title=Select Project Folder", f"--filename={start_dir.rstrip('/')}/"],
                    capture_output=True, text=True, timeout=120,
                )
                chosen = proc.stdout.strip()
                return {"supported": True, "path": chosen or None}
            except Exception:
                pass
        kdialog = shutil.which("kdialog")
        if kdialog:
            try:
                proc = subprocess.run(
                    [kdialog, "--getexistingdirectory", start_dir, "--title", "Select Project Folder"],
                    capture_output=True, text=True, timeout=120,
                )
                chosen = proc.stdout.strip()
                return {"supported": True, "path": chosen or None}
            except Exception:
                pass
        # Do not fall back to tkinter on Linux: Tk's X11 askdirectory is tiny and returns the parent folder when a subfolder is highlighted.
        return {"supported": False, "path": None, "reason": "No native GTK/Qt dialog available; use web folder browser"}

    kwargs: Dict[str, Any] = {
        "capture_output": True,
        "text": True,
        "timeout": 120,
    }
    if sys.platform == "win32":
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)

    if getattr(sys, "frozen", False):
        cmd = [sys.executable, "--pick-dir", start_dir]
    else:
        script = (
            "import tkinter as tk\n"
            "from tkinter import filedialog\n"
            "root = tk.Tk()\n"
            "root.withdraw()\n"
            "root.attributes('-topmost', True)\n"
            f"p = filedialog.askdirectory(initialdir={repr(start_dir)})\n"
            "root.destroy()\n"
            "print(p or '')\n"
        )
        cmd = [sys.executable, "-c", script]

    try:
        proc = subprocess.run(cmd, **kwargs)
        if proc.returncode != 0:
            return {"supported": False, "path": None, "reason": proc.stderr.strip()}
        chosen = proc.stdout.strip()
        return {"supported": True, "path": chosen or None}
    except Exception as exc:
        return {"supported": False, "path": None, "reason": str(exc)}
