import hashlib
import json
import os
import tempfile
from concurrent.futures import ThreadPoolExecutor, as_completed
from typing import Any, Callable, Dict, List, Optional, Tuple

from PIL import Image

from config import CARD_H_MM, CARD_W_MM, DPI, PAPER_SIZES, PREVIEW_CACHE_DIR, PREVIEW_DPI, get_default_back_path
from core.workspace import read_cards_text_light, read_deck_back_refs_light, resolve_project_path
from core.pdf_build import IMAGE_EXTS, build_pdf, convert_images_folder_to_pdfs, image_to_standard_pdf
from core.pdf_render import render_card_file_to_image
from core.sheets import (
    back_offset_px,
    draw_cut_lines_on_canvas,
    generate_base_sheets,
    generate_sheets,
    resolve_paper_dimensions,
    sheet_geometry,
)
from services.card_project import build_card_project, load_project_file
from utils.conversions import mm_to_px
from utils.text import safe_card_filename


def list_card_pdfs(source_dir: str) -> List[str]:
    """Card PDFs in source_dir (or source_dir/pdfs), in sheet order. Never converts images."""
    if not source_dir or not os.path.isdir(source_dir):
        return []
    direct_pdfs = sorted(
        os.path.join(source_dir, f)
        for f in os.listdir(source_dir)
        if f.lower().endswith(".pdf") and not f.lower().startswith("deckgen_") and os.path.isfile(os.path.join(source_dir, f))
    )
    if direct_pdfs:
        return direct_pdfs
    pdfs_subdir = os.path.join(source_dir, "pdfs")
    if os.path.isdir(pdfs_subdir):
        return sorted(
            os.path.join(pdfs_subdir, f)
            for f in os.listdir(pdfs_subdir)
            if f.lower().endswith(".pdf") and os.path.isfile(os.path.join(pdfs_subdir, f))
        )
    return []


def migrate_index_card_scales(card_scales: Dict[str, float], source_dir: str) -> Dict[str, float]:
    """Old projects keyed card_scales by sheet position ("3"); map them to that card's file name.

    Positions are resolved against the current front files (without DFC pairing, which
    didn't exist when positions were used). Unresolvable positions are kept as-is.
    """
    if not any(str(k).isdigit() for k in card_scales):
        return card_scales
    names = [os.path.basename(f) for f in list_card_pdfs(source_dir)]
    if not names:
        return card_scales
    out: Dict[str, float] = {}
    for k, v in card_scales.items():
        k = str(k)
        if k.isdigit() and int(k) < len(names):
            out.setdefault(names[int(k)], v)
        else:
            out[k] = v
    return out


def collect_card_sources(source_dir: str, progress_cb: Optional[Callable[[int, int, str], None]] = None) -> Tuple[List[str], bool]:
    """
    Collects card PDFs from source_dir (or source_dir/pdfs).
    If only PNG/JPG images are present and no PDFs exist, automatically converts them
    in background to standard PDFs inside <source_dir>/pdfs/!
    Returns (list_of_pdf_paths, did_background_conversion).
    """
    if not source_dir or not os.path.isdir(source_dir):
        return [], False

    existing = list_card_pdfs(source_dir)
    if existing:
        return existing, False
    pdfs_subdir = os.path.join(source_dir, "pdfs")

    # Check for PNG/JPG images -> automatic background conversion
    has_imgs = any(
        f.lower().endswith(IMAGE_EXTS) and os.path.isfile(os.path.join(source_dir, f))
        for f in os.listdir(source_dir)
    )
    if has_imgs:
        def _cb(done, total):
            if progress_cb:
                progress_cb(done, total, f"Convirtiendo imágenes a PDF ({done}/{total})...")
        converted = convert_images_folder_to_pdfs(source_dir, pdfs_subdir, dpi=DPI, progress_cb=_cb)
        return converted, True

    return [], False


def find_generic_back_file(source_dir: str) -> Optional[str]:
    if not source_dir or not os.path.isdir(source_dir):
        return None
    for cand_name in ("back.pdf", "back.png", "back.jpg", "card_back.pdf", "card_back.png"):
        p = os.path.join(source_dir, cand_name)
        if os.path.isfile(p):
            return p
    return None


def dfc_back_pairs(root_dir: str) -> Dict[str, str]:
    """{front file stem: back file stem} for the double-faced cards in the project's Card Builder.

    Both faces must be in the project (the Card Builder adds them together, see
    extract_scryfall_card_payloads). Stems match the exported file names.
    """
    cards = read_cards_text_light(root_dir)
    if not cards:
        return {}
    names = {c.get("name") for c in cards if isinstance(c, dict)}
    pairs = {}
    for c in cards:
        dfc = (c.get("dfc") if isinstance(c, dict) else None) or {}
        faces = dfc.get("face_names") or []
        if dfc.get("face_index") == 0 and len(faces) >= 2 and faces[1] in names:
            pairs[safe_card_filename(faces[0])] = safe_card_filename(faces[1])
    return pairs


def card_copy_counts(root_dir: str) -> Dict[str, int]:
    """{exported file stem: copy count} from state/cards.json (or legacy state.json).

    Cards with count > 1 (e.g. x4 in a decklist) export a single PDF per unique card
    and are repeated N times on the Deck Generator sheets.
    """
    cards = read_cards_text_light(root_dir)
    if not cards:
        return {}

    counts: Dict[str, int] = {}
    for c in cards:
        if not isinstance(c, dict):
            continue
        try:
            qty = max(1, int(c.get("count") or 1))
        except (TypeError, ValueError):
            qty = 1

        stems = set()
        pid = str(c.get("project_id") or c.get("id") or "").strip()
        cname = str(c.get("name") or "").strip()
        if cname:
            stems.add(safe_card_filename(cname))

        face_names = c.get("face_names")
        if isinstance(face_names, list) and len(face_names) >= 2 and not c.get("dfc"):
            joined = " // ".join(str(fn).strip() for fn in face_names if str(fn or "").strip())
            if joined:
                stems.add(safe_card_filename(joined))
            first = str(face_names[0] or "").strip()
            if first:
                stems.add(safe_card_filename(first))

        if pid:
            stems.add(safe_card_filename(pid))
            # Only hit disk for the project JSON if state.json lacked a card name
            if not cname:
                proj = load_project_file(pid, root_dir=root_dir)
                if isinstance(proj, dict) and proj.get("name"):
                    stems.add(safe_card_filename(str(proj["name"])))

        for stem in stems:
            counts[stem] = counts.get(stem, 0) + qty
    return counts


def build_deck_sheets(
    source_dir: str,
    face: str = "fronts",
    paper: str = "a4",
    landscape: bool = False,
    cut: str = "corners",
    cut_faces: str = "both",
    color: str = "#ff0000",
    thickness: float = 0.5,
    mark_len: float = 3.0,
    card_spacing: float = 0.0,
    duplex_flip: bool = True,
    preview: bool = False,
    page: int = 0,
    export_dpi: int = DPI,
    card_scales: Optional[Dict[str, float]] = None,
    generic_back_path: Optional[str] = None,
    custom_backs: Optional[Dict[str, str]] = None,
    dfc_pairs: Optional[Dict[str, str]] = None,
    dfc_as_backs: bool = False,
    paired_backs_dir: Optional[str] = None,
    back_offset_mm: Optional[Tuple[float, float]] = None,
    bleed_mm: float = 0.0,
    card_counts: Optional[Dict[str, int]] = None,
    root_dir: Optional[str] = None,
    progress_cb: Optional[Callable[[int, int, str], None]] = None,
    paper_w_mm: Optional[float] = None,
    paper_h_mm: Optional[float] = None,
    shared_render_cache: Optional[Dict[Optional[str], Image.Image]] = None,
    excluded_cards: Optional[List[str]] = None,
    extra_cards: Optional[List[str]] = None,
    force_generic_back: bool = False,
    gap_visible: bool = True,
    gap_color: str = "#000000",
    bleed_visible: bool = True,
    bleed_color: str = "#000000",
) -> Tuple[List[Image.Image], Dict[str, Any]]:
    base_w_mm, base_h_mm = resolve_paper_dimensions(paper, paper_w_mm, paper_h_mm)
    paper_size_mm = (base_w_mm, base_h_mm)
    if face not in ("fronts", "backs"):
        raise ValueError(f"Invalid face: {face}")
    if cut not in ("none", "full", "corners"):
        raise ValueError(f"Invalid cut mode: {cut}")
    if cut_faces not in ("both", "fronts", "backs"):
        cut_faces = "both"
    effective_cut = cut if (cut_faces == "both" or cut_faces == face) else "none"

    dpi = PREVIEW_DPI if preview else max(150, min(1200, int(export_dpi)))
    cols, rows, paper_px, card_px, margin_x, margin_y, gap_px = sheet_geometry(
        paper, landscape, dpi, card_spacing, paper_size_mm=paper_size_mm
    )
    sheet_capacity = cols * rows

    raw_folder_pdfs, did_bg_convert = collect_card_sources(source_dir, progress_cb=progress_cb)
    excluded_set = {os.path.basename(str(x).strip()).lower() for x in (excluded_cards or []) if str(x or "").strip()}
    front_pdfs = [f for f in raw_folder_pdfs if os.path.basename(f).lower() not in excluded_set]
    custom_map = custom_backs or {}

    # Double-faced cards printed back-to-back: the back face file leaves the fronts and
    # becomes the back of its front face (unless that front has its own custom back).
    # dfc_pairs ({front stem: back stem}) also labels DFC slots in the preview when this is off.
    dfc_pairs = dfc_pairs or {}
    dfc_back_for: Dict[str, str] = {}
    if dfc_as_backs:
        by_stem = {os.path.splitext(os.path.basename(f))[0]: f for f in front_pdfs}
        for front_stem, back_stem in dfc_pairs.items():
            if front_stem in by_stem and back_stem in by_stem:
                dfc_back_for[front_stem] = by_stem[back_stem]
        dfc_back_files = set(dfc_back_for.values())
        front_pdfs = [f for f in front_pdfs if f not in dfc_back_files]
    if not paired_backs_dir and root_dir:
        cand_backs = os.path.join(root_dir, "cards", "backs")
        if os.path.isdir(cand_backs):
            paired_backs_dir = cand_backs
    # Card Builder exports the back face of a double-faced card to cards/backs/<front stem>.pdf,
    # so a same-named file there is that front's back (after custom backs, before the generic one).
    def _paired_back(stem: str) -> Optional[str]:
        if not paired_backs_dir or not os.path.isdir(paired_backs_dir):
            return None
        for ext in (".pdf",) + IMAGE_EXTS:
            cand = os.path.join(paired_backs_dir, stem + ext)
            if os.path.isfile(cand):
                return cand
        return None

    paired_back_for: Dict[str, str] = {}
    for f in front_pdfs:
        stem = os.path.splitext(os.path.basename(f))[0]
        found = _paired_back(stem)
        if found and os.path.normcase(os.path.abspath(found)) != os.path.normcase(os.path.abspath(f)):
            paired_back_for[stem] = found

    slot_sources: List[Dict[str, Any]] = []
    if card_counts:
        expanded_fronts: List[str] = []
        for f in front_pdfs:
            base = os.path.basename(f)
            stem = os.path.splitext(base)[0]
            try:
                copies = max(1, int(card_counts.get(stem, 1)))
            except (TypeError, ValueError):
                copies = 1
            expanded_fronts.extend([f] * copies)
            for _ in range(copies):
                slot_sources.append({"kind": "folder", "key": base, "extra_index": None})
        front_pdfs = expanded_fronts
    else:
        for f in front_pdfs:
            slot_sources.append({"kind": "folder", "key": os.path.basename(f), "extra_index": None})

    # Append extra cards added from outside source_dir (automatically packed into the grid)
    valid_extra_count = 0
    for extra_idx, raw_extra in enumerate(extra_cards or []):
        raw_str = str(raw_extra or "").strip()
        if not raw_str:
            continue
        resolved_extra = resolve_project_path(root_dir, raw_str) or (raw_str if os.path.isfile(raw_str) else None)
        if not resolved_extra or not os.path.isfile(resolved_extra):
            continue
        ext_low = os.path.splitext(resolved_extra)[1].lower()
        if ext_low != ".pdf" and ext_low not in IMAGE_EXTS:
            continue
        front_pdfs.append(resolved_extra)
        slot_sources.append({"kind": "extra", "key": raw_str, "extra_index": extra_idx})
        valid_extra_count += 1
        extra_stem = os.path.splitext(os.path.basename(resolved_extra))[0]
        if extra_stem not in paired_back_for:
            found_eb = _paired_back(extra_stem)
            if found_eb and os.path.normcase(os.path.abspath(found_eb)) != os.path.normcase(os.path.abspath(resolved_extra)):
                paired_back_for[extra_stem] = found_eb

    back_refs = read_deck_back_refs_light(root_dir)
    state_cb_default_back = back_refs["cb_default_back"]
    state_cb_card_backs: Dict[str, str] = {}
    for raw_key, cb_val in (back_refs.get("cb_card_backs") or {}).items():
        c_stem = safe_card_filename(str(raw_key))
        if c_stem:
            state_cb_card_backs[c_stem] = cb_val
    state_dg_generic_back = back_refs["dg_generic_back"]
    state_dg_custom_backs: Dict[str, str] = dict(back_refs.get("dg_custom_backs") or {})

    merged_custom_map = {**state_dg_custom_backs, **custom_map}
    g_back = (
        resolve_project_path(root_dir, generic_back_path)
        or resolve_project_path(root_dir, state_dg_generic_back)
        or resolve_project_path(root_dir, state_cb_default_back)
        or find_generic_back_file(source_dir)
        or get_default_back_path()
    )

    slot_back_kinds: List[str] = []
    if face == "fronts":
        files_list = front_pdfs if front_pdfs else ([None] * sheet_capacity if preview else [])
        if not files_list:
            raise ValueError("No card PDFs or images found in the selected folder.")
    else:
        if front_pdfs:
            files_list = []
            for f in front_pdfs:
                base = os.path.basename(f)
                stem = os.path.splitext(base)[0]
                explicit_cb = merged_custom_map.get(base) or merged_custom_map.get(stem)
                if explicit_cb == "__default__":
                    files_list.append(g_back)
                    slot_back_kinds.append("default")
                    continue
                resolved_cb = resolve_project_path(root_dir, explicit_cb) if explicit_cb else None
                if resolved_cb:
                    files_list.append(resolved_cb)
                    slot_back_kinds.append("custom")
                    continue
                if force_generic_back:
                    dfc_only = dfc_back_for.get(stem)
                    if dfc_only and os.path.isfile(dfc_only):
                        files_list.append(dfc_only)
                        slot_back_kinds.append("transform")
                    else:
                        files_list.append(g_back)
                        slot_back_kinds.append("default")
                    continue
                cb_card_back = resolve_project_path(root_dir, state_cb_card_backs.get(stem))
                if cb_card_back:
                    files_list.append(cb_card_back)
                    slot_back_kinds.append("custom")
                    continue
                dfc_cand = dfc_back_for.get(stem) or paired_back_for.get(stem)
                if dfc_cand and os.path.isfile(dfc_cand):
                    files_list.append(dfc_cand)
                    slot_back_kinds.append("transform" if stem in dfc_back_for else "paired")
                    continue
                files_list.append(g_back)
                slot_back_kinds.append("default")
        elif g_back:
            files_list = [g_back] * sheet_capacity
            slot_back_kinds = ["default"] * sheet_capacity
        else:
            files_list = [None] * sheet_capacity if preview else []
            if not files_list:
                raise ValueError("No back files or front cards found.")

    # card_scales is keyed by the front card's file name; a back shares its front's scale.
    # Slots without a front file (blank/generic-only back sheets) fall back to their position.
    slot_keys = [os.path.basename(f) for f in front_pdfs]
    slot_keys += [str(i) for i in range(len(slot_keys), len(files_list))]
    scales_by_key = card_scales or {}
    index_scales = {str(i): float(scales_by_key[k]) for i, k in enumerate(slot_keys) if k in scales_by_key}

    total_cards = len(files_list)
    total_pages = max(1, (total_cards + sheet_capacity - 1) // sheet_capacity)
    safe_page = max(0, min(page, total_pages - 1))
    start_idx = safe_page * sheet_capacity if preview else 0
    slice_files = files_list[start_idx : start_idx + sheet_capacity] if preview else files_list

    with tempfile.TemporaryDirectory() as tmp_dir:
        rendered_cache: Dict[Optional[str], Image.Image] = shared_render_cache if shared_render_cache is not None else {}
        if any(p is None for p in slice_files) and None not in rendered_cache:
            blank_w = mm_to_px(CARD_W_MM, dpi)
            blank_h = mm_to_px(CARD_H_MM, dpi)
            rendered_cache[None] = Image.new("RGB", (blank_w, blank_h), (255, 255, 255))

        unique_files = [p for p in dict.fromkeys(slice_files) if p is not None and p not in rendered_cache]
        if unique_files:
            max_workers = 4 if dpi >= 600 else 8
            workers = min(len(unique_files), max_workers, os.cpu_count() or 1)
            with ThreadPoolExecutor(max_workers=workers) as executor:
                futures = {
                    executor.submit(render_card_file_to_image, fp, dpi, tmp_dir): fp
                    for fp in unique_files
                }
                done_count = 0
                for fut in as_completed(futures):
                    fp = futures[fut]
                    rendered_cache[fp] = fut.result()
                    done_count += 1
                    if progress_cb:
                        progress_cb(done_count, len(unique_files), f"Renderizando cartas ({done_count}/{len(unique_files)})...")

        images = [rendered_cache[fp] for fp in slice_files]
        if progress_cb:
            progress_cb(max(1, len(unique_files)), max(1, len(unique_files)), f"Componiendo {total_pages} hoja(s) de impresión...")
        sheets = generate_sheets(
            images,
            paper,
            landscape,
            dpi,
            effective_cut,
            color,
            thickness,
            mark_len,
            card_spacing=card_spacing,
            is_back=(face == "backs"),
            duplex_flip=duplex_flip,
            card_scales=index_scales,
            global_start_index=start_idx,
            back_offset_mm=back_offset_mm,
            bleed_mm=bleed_mm,
            paper_size_mm=paper_size_mm,
            gap_visible=gap_visible,
            gap_color=gap_color,
            bleed_visible=bleed_visible,
            bleed_color=bleed_color,
        )

    front_of = {back: front for front, back in dfc_pairs.items()}

    def _slot_dfc(abs_idx: int) -> Optional[Dict[str, Any]]:
        """Which face of a double-faced card a slot shows, for the preview badge."""
        if face == "fronts":
            fp = files_list[abs_idx]
            stem = os.path.splitext(os.path.basename(fp))[0] if fp else ""
            if stem in dfc_pairs:
                return {"role": "front", "other": dfc_pairs[stem], "back_on_reverse": stem in dfc_back_for}
            if stem in front_of:
                return {"role": "back", "other": front_of[stem], "back_on_reverse": False}
            if stem in paired_back_for:
                return {"role": "front", "other": stem, "back_on_reverse": True}
            return None
        if abs_idx < len(front_pdfs):
            stem = os.path.splitext(os.path.basename(front_pdfs[abs_idx]))[0]
            if stem in dfc_back_for and files_list[abs_idx] == dfc_back_for[stem]:
                return {"role": "back", "other": stem, "back_on_reverse": True}
            if stem in paired_back_for and files_list[abs_idx] == paired_back_for[stem]:
                return {"role": "back", "other": stem, "back_on_reverse": True}
        return None

    # Compute normalized slot rectangles for interactive individual card scaling in preview
    slots_meta = []
    pitch_x = card_px[0] + gap_px
    pitch_y = card_px[1] + gap_px
    pw, ph = paper_px
    off_x, off_y = back_offset_px(back_offset_mm, dpi)
    for idx in range(len(slice_files)):
        r = idx // cols
        c = idx % cols
        xf = margin_x + c * pitch_x
        yf = margin_y + r * pitch_y
        x = (pw - xf - card_px[0]) if (face == "backs" and duplex_flip) else xf
        if face == "backs":
            x += off_x
            yf += off_y
        abs_idx = start_idx + idx
        front_base = os.path.basename(front_pdfs[abs_idx]) if abs_idx < len(front_pdfs) else slot_keys[abs_idx]
        front_stem = os.path.splitext(front_base)[0]
        src_info = slot_sources[abs_idx] if abs_idx < len(slot_sources) else {"kind": "blank", "key": None, "extra_index": None}
        slots_meta.append({
            "index": abs_idx,
            "scale_key": slot_keys[abs_idx],
            "back_key": front_base,
            "back_kind": slot_back_kinds[abs_idx] if (face == "backs" and abs_idx < len(slot_back_kinds)) else None,
            "has_dfc_back": bool(front_stem in dfc_back_for or front_stem in paired_back_for),
            "dfc": _slot_dfc(abs_idx),
            "source_kind": src_info["kind"],
            "card_key": src_info["key"],
            "extra_index": src_info["extra_index"],
            "name": os.path.basename(slice_files[idx]) if slice_files[idx] else f"Slot {abs_idx + 1}",
            "x_pct": round(x / pw, 5),
            "y_pct": round(yf / ph, 5),
            "w_pct": round(card_px[0] / pw, 5),
            "h_pct": round(card_px[1] / ph, 5),
            "scale": index_scales.get(str(abs_idx), 1.0),
        })

    meta = {
        "page": safe_page,
        "total_pages": total_pages,
        "total_cards": len(front_pdfs),
        "folder_cards_total": len(raw_folder_pdfs),
        "excluded_count": len(raw_folder_pdfs) - sum(1 for f in raw_folder_pdfs if os.path.basename(f).lower() not in excluded_set),
        "extra_count": valid_extra_count,
        "cols": cols,
        "rows": rows,
        "paper_w_mm": base_w_mm,
        "paper_h_mm": base_h_mm,
        "margin_x_pct": round(margin_x / pw, 5),
        "margin_y_pct": round(margin_y / ph, 5),
        "grid_w_pct": round((cols * card_px[0] + max(0, cols - 1) * gap_px) / pw, 5),
        "grid_h_pct": round((rows * card_px[1] + max(0, rows - 1) * gap_px) / ph, 5),
        "did_background_convert": did_bg_convert,
        "slots": slots_meta,
    }
    return sheets, meta
