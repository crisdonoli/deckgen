import asyncio
import base64
import io
import os
import re
import shutil
import time
import urllib.parse
from typing import Any, Dict, List, Optional, Tuple

from fastapi import APIRouter, Body, File, Form, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse, Response

from config import BACKS_DIR, DPI, PAPER_SIZES, PREVIEW_CACHE_DIR, RENDER_CACHE_DIR, list_builtin_backs
from core.pdf_build import IMAGE_EXTS, build_pdf, image_to_standard_pdf
from core.sheets import resolve_paper_dimensions
from core.workspace import check_dir_collision, ensure_workspace_subdirs, load_project_from_dir, resolve_collision_target, resolve_project_path, to_project_rel_path
from services.card_project import ScryfallError, register_card_project, resolve_card
from services.deck_service import build_card_project, build_deck_sheets, card_copy_counts, dfc_back_pairs

router = APIRouter(prefix="/api/deck")

_PROGRESS_STATE: Dict[str, Any] = {
    "percent": 0,
    "message": "Listo",
    "done": True,
    "started_at": None,
    "current": 0,
    "total": 0,
}


def _reset_progress(message: str = "Iniciando generación de hojas...", percent: int = 3) -> None:
    _PROGRESS_STATE.update({
        "percent": percent,
        "message": message,
        "done": False,
        "started_at": time.monotonic(),
        "current": 0,
        "total": 0,
    })


def _set_progress(done: int, total: int, message: str) -> None:
    # Map card rendering/conversion steps into 5%..80% so sheet assembly (82%) and PDF save (90%..100%) advance smoothly
    frac = done / max(1, total)
    pct = 5 + int(round(frac * 75))
    _PROGRESS_STATE["percent"] = min(82, max(5, pct))
    _PROGRESS_STATE["message"] = message
    _PROGRESS_STATE["done"] = False
    _PROGRESS_STATE["current"] = done
    _PROGRESS_STATE["total"] = total


def _make_ranged_progress(start_pct: int, end_pct: int, label_prefix: str = ""):
    span = max(1, end_pct - start_pct)

    def _cb(done: int, total: int, message: str) -> None:
        frac = done / max(1, total)
        pct = start_pct + int(round(frac * span))
        _PROGRESS_STATE["percent"] = min(end_pct, max(start_pct, pct))
        _PROGRESS_STATE["message"] = f"{label_prefix}{message}" if label_prefix else message
        _PROGRESS_STATE["done"] = False
        _PROGRESS_STATE["current"] = done
        _PROGRESS_STATE["total"] = total

    return _cb


def _fmt_mm(val: float) -> str:
    rounded = round(float(val), 1)
    return str(int(rounded)) if abs(rounded - round(rounded)) < 0.05 else f"{rounded:.1f}"


def _extract_paper_params(payload: Dict[str, Any]) -> Tuple[str, float, float, str]:
    paper = str(payload.get("paper") or "a4").strip() or "a4"
    raw_w = payload.get("paper_w_mm")
    raw_h = payload.get("paper_h_mm")
    pw_arg = float(raw_w) if raw_w not in (None, "") else None
    ph_arg = float(raw_h) if raw_h not in (None, "") else None
    w_mm, h_mm = resolve_paper_dimensions(paper, pw_arg, ph_arg)

    if paper in PAPER_SIZES:
        def_w, def_h = PAPER_SIZES[paper]
        if abs(w_mm - def_w) < 0.05 and abs(h_mm - def_h) < 0.05:
            return paper, w_mm, h_mm, paper
        base_slug = paper
    else:
        raw_label = str(payload.get("paper_label") or paper)
        if raw_label.startswith("custom:"):
            raw_label = raw_label[len("custom:"):]
        base_slug = re.sub(r"[^a-zA-Z0-9_-]+", "_", raw_label).strip("_").lower() or "custom"
    slug = f"{base_slug}_{_fmt_mm(w_mm)}x{_fmt_mm(h_mm)}mm"
    return paper, w_mm, h_mm, slug


@router.get("/progress")
async def api_deck_progress():
    started = _PROGRESS_STATE.get("started_at")
    pct = int(_PROGRESS_STATE.get("percent") or 0)
    done = bool(_PROGRESS_STATE.get("done"))
    elapsed_s = max(0.0, time.monotonic() - started) if started else 0.0
    eta_s = None
    if done:
        eta_s = 0.0
    elif started and pct >= 6 and elapsed_s >= 0.4:
        eta_s = max(0.0, elapsed_s * (100.0 - pct) / float(pct))
    return {
        "percent": pct,
        "message": _PROGRESS_STATE.get("message") or "",
        "done": done,
        "elapsed_s": round(elapsed_s, 1),
        "eta_s": round(eta_s, 1) if eta_s is not None else None,
        "current": int(_PROGRESS_STATE.get("current") or 0),
        "total": int(_PROGRESS_STATE.get("total") or 0),
    }


@router.get("/cards")
async def api_deck_cards(root_dir: str = Query(...)):
    if not root_dir or not os.path.isdir(root_dir):
        return {"cards": []}
    state = load_project_from_dir(root_dir)
    return {"cards": state["card_builder"].get("cards") or []}


@router.post("/import-cards")
async def api_deck_import_cards(payload: Dict[str, Any] = Body(...)):
    root_dir = (payload.get("root_dir") or "").strip()
    if not root_dir or not os.path.isdir(root_dir):
        raise HTTPException(status_code=400, detail="Debe haber un proyecto activo (root_dir).")
    entries = payload.get("cards") or []
    if not entries:
        raise HTTPException(status_code=400, detail="No hay cartas para importar.")

    loop = asyncio.get_running_loop()
    imported, errors = [], []
    for entry in entries:
        try:
            card = await loop.run_in_executor(
                None,
                lambda e=entry: resolve_card(card=e) if isinstance(e, dict) else resolve_card(name=str(e)),
            )
            project = await loop.run_in_executor(None, lambda c=card: build_card_project(c))
        except ScryfallError as exc:
            errors.append({"entry": entry.get("name") if isinstance(entry, dict) else entry, "error": exc.message})
            continue
        imported.append(await loop.run_in_executor(None, lambda p=project: register_card_project(root_dir, p)))

    return {"status": "ok", "cards": imported, "errors": errors}


def _paired_backs_dir_for_source(root_dir: str, source_dir: str) -> Optional[str]:
    if not root_dir:
        return None
    fronts_root = os.path.abspath(os.path.join(root_dir, "cards", "fronts"))
    backs_root = os.path.abspath(os.path.join(root_dir, "cards", "backs"))
    if source_dir:
        abs_src = os.path.abspath(source_dir)
        try:
            rel = os.path.relpath(abs_src, fronts_root)
            if rel and rel != "." and not rel.startswith(".."):
                sub_backs = os.path.join(backs_root, rel)
                if os.path.isdir(sub_backs):
                    return sub_backs
        except ValueError:
            pass
    return backs_root


@router.post("/preview")
async def api_deck_preview(payload: Dict[str, Any] = Body(...)):
    raw_source = (payload.get("source_folder") or "").strip()
    root_dir = (payload.get("root_dir") or "").strip()
    source_dir = resolve_project_path(root_dir, raw_source, allow_dir=True) or raw_source
    if not source_dir and root_dir:
        cand = os.path.join(root_dir, "cards", "fronts")
        if os.path.isdir(cand):
            source_dir = cand

    face = payload.get("face", "fronts")
    try:
        paper, paper_w_mm, paper_h_mm, _ = _extract_paper_params(payload)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    landscape = bool(payload.get("landscape", False))
    cut = payload.get("cut", "corners")
    cut_faces = payload.get("cut_faces", "both")
    color = payload.get("color", "#ff0000")
    thickness = float(payload.get("thickness", 0.5))
    mark_len = float(payload.get("mark_len", 3.0))
    card_spacing = float(payload.get("card_spacing", 0.0))
    duplex_flip = bool(payload.get("duplex_flip", True))
    page = int(payload.get("page", 0))
    card_scales = payload.get("card_scales") or {}
    generic_back = payload.get("generic_back") or None
    custom_backs = payload.get("custom_backs") or {}
    dfc_pairs = dfc_back_pairs(root_dir)
    card_counts = card_copy_counts(root_dir)
    dfc_as_backs = bool(payload.get("dfc_backs"))
    back_offset_mm = (payload.get("back_offset_x", 0.0), payload.get("back_offset_y", 0.0))
    bleed_mm = float(payload.get("bleed_mm", 0.0) or 0.0)
    excluded_cards = payload.get("excluded_cards") or []
    extra_cards = payload.get("extra_cards") or []
    force_generic_back = bool(payload.get("force_generic_back", False))
    gap_visible = bool(payload.get("gap_visible", True))
    gap_color = str(payload.get("gap_color") or "#000000")
    bleed_visible = bool(payload.get("bleed_visible", True))
    bleed_color = str(payload.get("bleed_color") or "#000000")

    loop = asyncio.get_running_loop()
    try:
        sheets, meta = await loop.run_in_executor(
            None,
            lambda: build_deck_sheets(
                source_dir=source_dir,
                face=face,
                paper=paper,
                landscape=landscape,
                cut=cut,
                cut_faces=cut_faces,
                color=color,
                thickness=thickness,
                mark_len=mark_len,
                card_spacing=card_spacing,
                duplex_flip=duplex_flip,
                preview=True,
                page=page,
                card_scales=card_scales,
                generic_back_path=generic_back,
                custom_backs=custom_backs,
                dfc_pairs=dfc_pairs,
                dfc_as_backs=dfc_as_backs,
                paired_backs_dir=_paired_backs_dir_for_source(root_dir, source_dir),
                back_offset_mm=back_offset_mm,
                bleed_mm=bleed_mm,
                card_counts=card_counts,
                root_dir=root_dir,
                paper_w_mm=paper_w_mm,
                paper_h_mm=paper_h_mm,
                excluded_cards=excluded_cards,
                extra_cards=extra_cards,
                force_generic_back=force_generic_back,
                gap_visible=gap_visible,
                gap_color=gap_color,
                bleed_visible=bleed_visible,
                bleed_color=bleed_color,
            ),
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    buf = io.BytesIO()
    sheets[0].save(buf, format="PNG", compress_level=1)
    b64 = base64.b64encode(buf.getvalue()).decode("ascii")
    return {
        "image_data_url": f"data:image/png;base64,{b64}",
        "meta": meta,
    }


def _bad_request(detail: str) -> HTTPException:
    print(f"[deck/generate] 400 Bad Request: {detail}", flush=True)
    return HTTPException(status_code=400, detail=detail)


@router.post("/generate")
async def api_deck_generate(payload: Dict[str, Any] = Body(...)):
    root_dir = (payload.get("root_dir") or "").strip()
    raw_source = (payload.get("source_folder") or "").strip()
    if not root_dir or not os.path.isdir(root_dir):
        raise _bad_request(f"Debe haber un proyecto activo (root_dir): {root_dir!r}")

    paths = ensure_workspace_subdirs(root_dir)
    source_dir = resolve_project_path(root_dir, raw_source, allow_dir=True) or raw_source
    if not source_dir or (not os.path.isdir(source_dir) and raw_source.replace("\\", "/").lower().endswith("cards/fronts")):
        source_dir = paths["fronts"]
    if not os.path.isdir(source_dir):
        raise _bad_request(f"Carpeta de origen no encontrada: {source_dir}")

    face = str(payload.get("face") or "fronts").strip().lower()
    if face not in ("fronts", "backs", "both"):
        raise _bad_request(f"Invalid face to export: {face}")
    try:
        paper, paper_w_mm, paper_h_mm, paper_slug = _extract_paper_params(payload)
    except ValueError as exc:
        raise _bad_request(str(exc))
    landscape = bool(payload.get("landscape", False))
    cut = payload.get("cut", "corners")
    cut_faces = payload.get("cut_faces", "both")
    color = payload.get("color", "#ff0000")
    thickness = float(payload.get("thickness", 0.5))
    mark_len = float(payload.get("mark_len", 3.0))
    card_spacing = float(payload.get("card_spacing", 0.0))
    duplex_flip = bool(payload.get("duplex_flip", True))
    export_dpi = int(payload.get("export_dpi", DPI))
    card_scales = payload.get("card_scales") or {}
    generic_back = payload.get("generic_back") or None
    custom_backs = payload.get("custom_backs") or {}
    dfc_pairs = dfc_back_pairs(root_dir)
    card_counts = card_copy_counts(root_dir)
    dfc_as_backs = bool(payload.get("dfc_backs"))
    back_offset_mm = (payload.get("back_offset_x", 0.0), payload.get("back_offset_y", 0.0))
    bleed_mm = float(payload.get("bleed_mm", 0.0) or 0.0)
    combined_duplex = bool(payload.get("combined_duplex", False))
    excluded_cards = payload.get("excluded_cards") or []
    extra_cards = payload.get("extra_cards") or []
    force_generic_back = bool(payload.get("force_generic_back", False))
    gap_visible = bool(payload.get("gap_visible", True))
    gap_color = str(payload.get("gap_color") or "#000000")
    bleed_visible = bool(payload.get("bleed_visible", True))
    bleed_color = str(payload.get("bleed_color") or "#000000")
    collision_mode = payload.get("collision_mode")  # None | "check" | "overwrite" | "version"

    export_base_name = f"{face}_{paper_slug}"
    if collision_mode in (None, "check"):
        col_info = check_dir_collision(paths["sheets"], export_base_name)
        if col_info["collision"]:
            return {"status": "collision", "collision": col_info}

    dest_dir = resolve_collision_target(paths["sheets"], export_base_name, collision_mode or "version")
    _reset_progress("Iniciando generación de hojas...", percent=3)

    paired_backs_dir = _paired_backs_dir_for_source(root_dir, source_dir)
    common_kwargs = dict(
        source_dir=source_dir,
        paper=paper,
        paper_w_mm=paper_w_mm,
        paper_h_mm=paper_h_mm,
        landscape=landscape,
        cut=cut,
        cut_faces=cut_faces,
        color=color,
        thickness=thickness,
        mark_len=mark_len,
        card_spacing=card_spacing,
        duplex_flip=duplex_flip,
        preview=False,
        export_dpi=export_dpi,
        card_scales=card_scales,
        generic_back_path=generic_back,
        custom_backs=custom_backs,
        dfc_pairs=dfc_pairs,
        dfc_as_backs=dfc_as_backs,
        paired_backs_dir=paired_backs_dir,
        back_offset_mm=back_offset_mm,
        bleed_mm=bleed_mm,
        card_counts=card_counts,
        root_dir=root_dir,
        excluded_cards=excluded_cards,
        extra_cards=extra_cards,
        force_generic_back=force_generic_back,
        gap_visible=gap_visible,
        gap_color=gap_color,
        bleed_visible=bleed_visible,
        bleed_color=bleed_color,
    )

    loop = asyncio.get_running_loop()
    pdf_paths: List[str] = []
    fronts_pdf_path: Optional[str] = None
    backs_pdf_path: Optional[str] = None
    duplex_pdf_path: Optional[str] = None
    try:
        if face == "both":
            shared_cache: Dict[Optional[str], Any] = {}
            front_sheets, front_meta = await loop.run_in_executor(
                None,
                lambda: build_deck_sheets(
                    face="fronts",
                    progress_cb=_make_ranged_progress(4, 42, "[Fronts] "),
                    shared_render_cache=shared_cache,
                    **common_kwargs,
                ),
            )
            front_page_count = len(front_sheets)
            _PROGRESS_STATE.update({"percent": 45, "message": f"Guardando PDF de Fronts ({front_page_count} hoja(s))...", "done": False})
            fronts_name = f"deckgen_fronts_{paper_slug}.pdf"
            fronts_pdf_path = await loop.run_in_executor(
                None, lambda: build_pdf(front_sheets, dest_dir, filename=fronts_name, dpi=export_dpi)
            )
            pdf_paths.append(fronts_pdf_path)
            # Free front sheet images before rendering backs to avoid MemoryError at high DPI
            front_sheets.clear()
            del front_sheets

            back_sheets, back_meta = await loop.run_in_executor(
                None,
                lambda: build_deck_sheets(
                    face="backs",
                    progress_cb=_make_ranged_progress(48, 86, "[Backs] "),
                    shared_render_cache=shared_cache,
                    **common_kwargs,
                ),
            )
            shared_cache.clear()
            back_page_count = len(back_sheets)
            _PROGRESS_STATE.update({"percent": 90, "message": f"Guardando PDF de Backs ({back_page_count} hoja(s))...", "done": False})
            backs_name = f"deckgen_backs_{paper_slug}.pdf"
            backs_pdf_path = await loop.run_in_executor(
                None, lambda: build_pdf(back_sheets, dest_dir, filename=backs_name, dpi=export_dpi)
            )
            pdf_paths.append(backs_pdf_path)
            back_sheets.clear()
            del back_sheets

            if combined_duplex:
                _PROGRESS_STATE.update({"percent": 95, "message": "Guardando PDF dúplex intercalado (Front/Back)...", "done": False})
                duplex_name = f"deckgen_duplex_{paper_slug}.pdf"
                duplex_out = os.path.join(dest_dir, duplex_name)

                def _interleave_pdfs():
                    import fitz
                    f_doc = fitz.open(fronts_pdf_path)
                    b_doc = fitz.open(backs_pdf_path)
                    out_doc = fitz.open()
                    try:
                        max_len = max(len(f_doc), len(b_doc))
                        for idx in range(max_len):
                            if idx < len(f_doc):
                                out_doc.insert_pdf(f_doc, from_page=idx, to_page=idx)
                            if idx < len(b_doc):
                                out_doc.insert_pdf(b_doc, from_page=idx, to_page=idx)
                        out_doc.save(duplex_out)
                    finally:
                        out_doc.close()
                        f_doc.close()
                        b_doc.close()
                    return duplex_out

                duplex_pdf_path = await loop.run_in_executor(None, _interleave_pdfs)
                pdf_paths.append(duplex_pdf_path)

            meta = {
                **front_meta,
                "backs_total_pages": back_meta.get("total_pages"),
                "exported_faces": ["fronts", "backs"],
            }
            pdf_path = duplex_pdf_path or fronts_pdf_path
        else:
            sheets, meta = await loop.run_in_executor(
                None,
                lambda: build_deck_sheets(
                    face=face,
                    progress_cb=_set_progress,
                    **common_kwargs,
                ),
            )
            _PROGRESS_STATE.update({"percent": 90, "message": f"Guardando PDF final ({len(sheets)} hoja(s))...", "done": False})
            pdf_name = f"deckgen_{face}_{paper_slug}.pdf"
            pdf_path = await loop.run_in_executor(
                None, lambda: build_pdf(sheets, dest_dir, filename=pdf_name, dpi=export_dpi)
            )
            pdf_paths.append(pdf_path)
            if face == "fronts":
                fronts_pdf_path = pdf_path
            else:
                backs_pdf_path = pdf_path

        _PROGRESS_STATE.update({"percent": 100, "message": "Completado", "done": True})
    except Exception as exc:
        import traceback
        traceback.print_exc()
        err_msg = f"{type(exc).__name__}: {exc}" if str(exc) else type(exc).__name__
        _PROGRESS_STATE.update({"percent": 0, "message": f"Error: {err_msg}", "done": True})
        raise _bad_request(err_msg)

    return {
        "status": "ok",
        "face": face,
        "pdf_path": pdf_path,
        "pdf_paths": pdf_paths,
        "fronts_pdf_path": fronts_pdf_path,
        "backs_pdf_path": backs_pdf_path,
        "duplex_pdf_path": duplex_pdf_path,
        "dest_dir": dest_dir,
        "download_url": f"/api/deck/download?path={urllib.parse.quote(pdf_path)}" if pdf_path else None,
        "meta": meta,
    }


@router.get("/download")
async def api_deck_download(path: str = Query(...)):
    abs_path = os.path.abspath(path)
    if not os.path.isfile(abs_path):
        raise HTTPException(status_code=404, detail="Archivo no encontrado.")
    return FileResponse(abs_path, filename=os.path.basename(abs_path), media_type="application/pdf")


@router.post("/verify-alignment")
async def api_deck_verify_alignment(payload: Dict[str, Any] = Body(...)):
    """Compares Front sheet grid matrix against duplex-flipped Back sheet grid matrix.
    Returns exact matrix subtraction metrics (Front - flip(Back)) and a visual diff image."""
    import numpy as np
    from PIL import Image, ImageOps
    from core.sheets import back_offset_px, generate_sheets, sheet_geometry

    try:
        paper, paper_w_mm, paper_h_mm, _ = _extract_paper_params(payload)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    paper_size_mm = (paper_w_mm, paper_h_mm)
    landscape = bool(payload.get("landscape", False))
    cut = payload.get("cut", "corners")
    cut_faces = payload.get("cut_faces", "both")
    color = payload.get("color", "#ff0000")
    thickness = float(payload.get("thickness", 0.5))
    mark_len = float(payload.get("mark_len", 3.0))
    card_spacing = float(payload.get("card_spacing", 0.0))
    duplex_flip = bool(payload.get("duplex_flip", True))
    bleed_mm = float(payload.get("bleed_mm", 0.0) or 0.0)
    back_offset_mm = (
        float(payload.get("back_offset_x", 0.0) or 0.0),
        float(payload.get("back_offset_y", 0.0) or 0.0),
    )
    dpi = int(payload.get("dpi", 150) or 150)
    dpi = max(100, min(300, dpi))

    cols, rows, paper_px, card_px, _, _, _ = sheet_geometry(
        paper, landscape, dpi, card_spacing, paper_size_mm=paper_size_mm
    )
    n_slots = cols * rows
    # Distinct solid-color slot markers so both grid geometry AND slot-to-slot duplex pairing are verified
    probe_cards = [
        Image.new("RGB", card_px, (30 + (i * 19) % 180, 60 + (i * 37) % 160, 190 - (i * 13) % 150))
        for i in range(n_slots)
    ]

    front_sheet = generate_sheets(
        probe_cards, paper, landscape, dpi, cut, color, thickness, mark_len,
        card_spacing=card_spacing, is_back=False, duplex_flip=duplex_flip,
        bleed_mm=bleed_mm, paper_size_mm=paper_size_mm,
    )[0]
    back_sheet = generate_sheets(
        probe_cards, paper, landscape, dpi, cut, color, thickness, mark_len,
        card_spacing=card_spacing, is_back=True, duplex_flip=duplex_flip,
        back_offset_mm=back_offset_mm, bleed_mm=bleed_mm, paper_size_mm=paper_size_mm,
    )[0]

    # Apply physical duplex flip (mirror X) to Back sheet before subtracting matrices
    back_flipped = ImageOps.mirror(back_sheet)
    f_arr = np.asarray(front_sheet, dtype=np.int16)
    b_arr = np.asarray(back_flipped, dtype=np.int16)
    abs_diff = np.abs(f_arr - b_arr)
    pixel_diff_mask = np.any(abs_diff > 0, axis=2)
    nonzero_pixels = int(np.count_nonzero(pixel_diff_mask))
    total_pixels = int(f_arr.shape[0] * f_arr.shape[1])
    max_diff = int(abs_diff.max()) if abs_diff.size else 0
    mean_abs_diff = float(abs_diff.mean()) if abs_diff.size else 0.0

    # Visual diff image: black = 0 exact match; bright magenta = mismatch
    vis = np.zeros((f_arr.shape[0], f_arr.shape[1], 3), dtype=np.uint8)
    vis[pixel_diff_mask] = (236, 72, 153)
    buf = io.BytesIO()
    Image.fromarray(vis, mode="RGB").save(buf, format="PNG")
    diff_b64 = base64.b64encode(buf.getvalue()).decode("ascii")
    off_x_px, off_y_px = back_offset_px(back_offset_mm, dpi)

    return {
        "status": "ok",
        "aligned_zero": nonzero_pixels == 0 and max_diff == 0,
        "nonzero_pixels": nonzero_pixels,
        "total_pixels": total_pixels,
        "max_diff": max_diff,
        "mean_abs_diff": round(mean_abs_diff, 6),
        "duplex_flip": duplex_flip,
        "back_offset_mm": [round(back_offset_mm[0], 3), round(back_offset_mm[1], 3)],
        "back_offset_px": [off_x_px, off_y_px],
        "paper_px": list(paper_px),
        "grid": [cols, rows],
        "diff_image_data_url": f"data:image/png;base64,{diff_b64}",
    }


def _draw_calibration_sheet(
    paper: str,
    landscape: bool,
    card_spacing: float,
    dpi: int,
    marker: str,
    is_back: bool = False,
    paper_size_mm: Optional[Tuple[float, float]] = None,
    back_offset_mm: Tuple[float, float] = (0.0, 0.0),
    duplex_flip: bool = True,
):
    from PIL import Image, ImageDraw, ImageFont
    from core.sheets import back_offset_px, sheet_geometry

    cols, rows, paper_px, card_px, margin_x, margin_y, gap_px = sheet_geometry(
        paper, landscape, dpi, card_spacing, paper_size_mm=paper_size_mm
    )
    W, H = paper_px
    if paper_size_mm is not None:
        paper_w_mm, paper_h_mm = resolve_paper_dimensions(paper, paper_size_mm[0], paper_size_mm[1])
    else:
        paper_w_mm, paper_h_mm = resolve_paper_dimensions(paper)
    if landscape:
        paper_w_mm, paper_h_mm = paper_h_mm, paper_w_mm

    def mm(v):
        return round(v * dpi / 25.4)

    off_x, off_y = back_offset_px(back_offset_mm, dpi) if is_back else (0, 0)

    img = Image.new("RGB", (W, H), "white")
    d = ImageDraw.Draw(img)

    font_sm_size = max(9, mm(2.1))
    font_md_size = max(12, mm(2.8))
    font_sm = font_md = None
    for font_name in ("DejaVuSans.ttf", "arial.ttf", "segoeui.ttf"):
        try:
            font_sm = ImageFont.truetype(font_name, font_sm_size)
            font_md = ImageFont.truetype(font_name, font_md_size)
            break
        except Exception:
            continue
    if font_sm is None:
        font_sm = ImageFont.load_default(size=font_sm_size)
        font_md = ImageFont.load_default(size=font_md_size)

    # 1. Card grid slots (mirrored horizontally on back when duplex_flip=True, plus back_offset_mm)
    pitch_x = card_px[0] + gap_px
    pitch_y = card_px[1] + gap_px
    grid_color = (90, 120, 170) if not is_back else (170, 90, 90)
    line_w = max(1, mm(0.25))
    for r in range(rows):
        for c in range(cols):
            xf = margin_x + c * pitch_x
            yf = margin_y + r * pitch_y
            x = ((W - xf - card_px[0]) if (is_back and duplex_flip) else xf) + off_x
            y = yf + off_y
            d.rectangle([x, y, x + card_px[0], y + card_px[1]], outline=grid_color, width=line_w)
            slot_num = r * cols + c + 1
            d.text((x + mm(2), y + mm(2)), f"#{slot_num}", fill=grid_color, font=font_sm)
            # Corner registration marker ('+' on front, 'o' on back)
            m_rad = mm(1.2)
            for cx_c, cy_c in ((x, y), (x + card_px[0], y), (x, y + card_px[1]), (x + card_px[0], y + card_px[1])):
                if marker == "+":
                    d.line([cx_c - m_rad, cy_c, cx_c + m_rad, cy_c], fill=grid_color, width=1)
                    d.line([cx_c, cy_c - m_rad, cx_c, cy_c + m_rad], fill=grid_color, width=1)
                else:
                    d.ellipse([cx_c - m_rad, cy_c - m_rad, cx_c + m_rad, cy_c + m_rad], outline=grid_color, width=1)

    # 2. Outer border & edge millimeter rulers
    border = mm(8)
    d.rectangle([border, border, W - border, H - border], outline=(160, 160, 160), width=1)
    for x_mm in range(0, int(paper_w_mm - 16) + 1):
        x = border + mm(x_mm)
        if x > W - border:
            break
        if x_mm % 10 == 0:
            d.line([x, border, x, border + mm(3.5)], fill=(80, 80, 80), width=1)
            if x_mm > 0:
                d.text((x - mm(2), border + mm(4)), str(x_mm), fill=(80, 80, 80), font=font_sm)
        elif x_mm % 5 == 0:
            d.line([x, border, x, border + mm(2.5)], fill=(150, 150, 150), width=1)
        else:
            d.line([x, border, x, border + mm(1.5)], fill=(190, 190, 190), width=1)

    for y_mm in range(0, int(paper_h_mm - 16) + 1):
        y = border + mm(y_mm)
        if y > H - border:
            break
        if y_mm % 10 == 0:
            d.line([border, y, border + mm(3.5), y], fill=(80, 80, 80), width=1)
            if y_mm > 0:
                d.text((border + mm(4.2), y - mm(1.5)), str(y_mm), fill=(80, 80, 80), font=font_sm)
        elif y_mm % 5 == 0:
            d.line([border, y, border + mm(2.5), y], fill=(150, 150, 150), width=1)
        else:
            d.line([border, y, border + mm(1.5), y], fill=(190, 190, 190), width=1)

    # 3. Central Origin (0,0) + Millimeter Rulers (shifted by back_offset on Back so re-printing verifies calibration)
    cx, cy = W // 2 + off_x, H // 2 + off_y
    axis_color = (30, 30, 30)
    d.line([border, cy, W - border, cy], fill=(140, 140, 140), width=1)
    d.line([cx, border, cx, H - border], fill=(140, 140, 140), width=1)

    # Concentric rings around (0,0)
    for r_mm in (5, 10, 15, 20):
        d.ellipse([cx - mm(r_mm), cy - mm(r_mm), cx + mm(r_mm), cy + mm(r_mm)], outline=(180, 180, 180), width=1)

    # Fine 1mm ticks from -40mm to +40mm on both axes
    for t_mm in range(-40, 41):
        if t_mm == 0:
            continue
        tick_h = mm(3.0) if t_mm % 10 == 0 else (mm(2.0) if t_mm % 5 == 0 else mm(1.0))
        tick_col = axis_color if t_mm % 10 == 0 else (120, 120, 120)
        tx = cx + mm(t_mm)
        d.line([tx, cy - tick_h, tx, cy + tick_h], fill=tick_col, width=1)
        if t_mm % 10 == 0:
            lbl = f"+{t_mm}" if t_mm > 0 else str(t_mm)
            d.text((tx - mm(2.5), cy + mm(3.5)), lbl, fill=axis_color, font=font_sm)
        ty = cy + mm(t_mm)
        d.line([cx - tick_h, ty, cx + tick_h, ty], fill=tick_col, width=1)
        if t_mm % 10 == 0:
            lbl = f"+{t_mm}" if t_mm > 0 else str(t_mm)
            d.text((cx + mm(3.5), ty - mm(1.5)), lbl, fill=axis_color, font=font_sm)

    # Origin (0,0) marker & label
    if marker == "+":
        s = mm(2.5)
        d.line([cx - s, cy, cx + s, cy], fill=(220, 0, 0), width=max(2, mm(0.4)))
        d.line([cx, cy - s, cx, cy + s], fill=(220, 0, 0), width=max(2, mm(0.4)))
    else:
        s = mm(2.5)
        d.ellipse([cx - s, cy - s, cx + s, cy + s], outline=(220, 0, 0), width=max(2, mm(0.4)))
    d.text((cx + mm(3.0), cy - mm(5.5)), "(0,0)", fill=(200, 0, 0), font=font_md)

    # Explicit + / - axis direction labels
    d.text((W - border - mm(22), cy - mm(6)), "+X -> (Right)", fill=(200, 0, 0), font=font_md)
    d.text((border + mm(4), cy - mm(6)), "<- -X (Left)", fill=(200, 0, 0), font=font_md)
    d.text((cx + mm(3), H - border - mm(8)), "+Y v (Down)", fill=(200, 0, 0), font=font_md)
    d.text((cx + mm(3), border + mm(4)), "^ -Y (Up)", fill=(200, 0, 0), font=font_md)

    if is_back:
        ox_val, oy_val = float(back_offset_mm[0] or 0.0), float(back_offset_mm[1] or 0.0)
        d.text((border + mm(4), border + mm(9)), f"BACK — Applied Offset: X={ox_val:+.1f} mm, Y={oy_val:+.1f} mm", fill=(180, 30, 30), font=font_md)
        d.text((border + mm(4), border + mm(13.5)), "1. Hold THIS BACK side facing YOU up to the light (do NOT measure from the Front side).", fill=(30, 30, 30), font=font_sm)
        d.text((border + mm(4), border + mm(16.8)), "2. Read where the FRONT red '+' lands on THIS BACK ruler -> ADD that exact (X, Y) mm to Back Offset X / Y.", fill=(30, 30, 30), font=font_sm)
    else:
        d.text((border + mm(4), border + mm(9)), "FRONT — Print 2-sided at 100% (Actual Size). Flip sheet & read offset from BACK side up to the light.", fill=(30, 30, 30), font=font_md)
    return img


@router.get("/calibration-sheet")
async def api_deck_calibration_sheet(
    paper: str = "a4",
    paper_w_mm: Optional[float] = None,
    paper_h_mm: Optional[float] = None,
    landscape: bool = False,
    card_spacing: float = 0.0,
    dpi: int = 300,
    back_offset_x: float = 0.0,
    back_offset_y: float = 0.0,
    duplex_flip: bool = True,
):
    """Two-page duplex calibration PDF: card grid + millimeter ruler + (0,0) and +/- axis guides."""
    try:
        w_mm, h_mm = resolve_paper_dimensions(paper, paper_w_mm, paper_h_mm)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    dpi = max(150, min(600, int(dpi or 300)))
    psize = (w_mm, h_mm)
    off = (float(back_offset_x or 0.0), float(back_offset_y or 0.0))
    front = _draw_calibration_sheet(paper, landscape, float(card_spacing or 0.0), dpi, "+", is_back=False, paper_size_mm=psize, duplex_flip=duplex_flip)
    back = _draw_calibration_sheet(paper, landscape, float(card_spacing or 0.0), dpi, "o", is_back=True, paper_size_mm=psize, back_offset_mm=off, duplex_flip=duplex_flip)
    buf = io.BytesIO()
    front.save(buf, format="PDF", resolution=float(dpi), save_all=True, append_images=[back])
    buf.seek(0)
    ox_tag = f"{off[0]:+.1f}".replace("+", "p").replace("-", "m")
    oy_tag = f"{off[1]:+.1f}".replace("+", "p").replace("-", "m")
    fname = f"duplex-calibration-sheet_x{ox_tag}_y{oy_tag}.pdf" if (off[0] != 0.0 or off[1] != 0.0) else "duplex-calibration-sheet.pdf"
    return Response(
        content=buf.getvalue(),
        media_type="application/pdf",
        headers={
            "Content-Disposition": f'attachment; filename="{fname}"',
            "Cache-Control": "no-store",
        },
    )


@router.post("/clear-cache")
async def api_deck_clear_cache():
    for d in (RENDER_CACHE_DIR, PREVIEW_CACHE_DIR):
        if os.path.isdir(d):
            shutil.rmtree(d, ignore_errors=True)
    return {"status": "ok"}


@router.post("/upload-back")
async def api_deck_upload_back(
    file: UploadFile = File(...),
    root_dir: str = Form(...),
    card_name: str = Form(default=""),
):
    from utils.text import safe_card_filename
    root_dir = (root_dir or "").strip()
    if not root_dir or not os.path.isdir(root_dir):
        raise HTTPException(status_code=400, detail="Active project root_dir is required.")
    paths = ensure_workspace_subdirs(root_dir)
    backs_dir = paths["backs"]
    os.makedirs(backs_dir, exist_ok=True)

    orig_name = file.filename or "back.pdf"
    ext = os.path.splitext(orig_name)[1].lower()
    stem = safe_card_filename(os.path.splitext(card_name)[0]) if card_name.strip() else "back"
    final_pdf = os.path.join(backs_dir, f"{stem}.pdf")
    raw_bytes = await file.read()

    if ext == ".pdf":
        with open(final_pdf, "wb") as f:
            f.write(raw_bytes)
    elif ext in IMAGE_EXTS:
        loop = asyncio.get_running_loop()
        await loop.run_in_executor(None, lambda: image_to_standard_pdf(raw_bytes, final_pdf, dpi=DPI))
    else:
        raise HTTPException(status_code=400, detail="Back file must be PDF or PNG/JPG image.")

    return {"status": "ok", "path": final_pdf, "rel_path": to_project_rel_path(root_dir, final_pdf), "filename": os.path.basename(final_pdf)}


@router.get("/builtin-backs")
async def api_deck_builtin_backs():
    backs = list_builtin_backs()
    default_url = next((b["url"] for b in backs if b.get("is_default")), None) or (backs[0]["url"] if backs else "/assets/backs/cards/fronts/1.pdf")
    return {"backs": backs, "default_url": default_url}


@router.get("/builtin-back-thumb/{filename}")
async def api_deck_builtin_back_thumb(filename: str):
    clean = os.path.basename((filename or "").strip())
    if not clean or clean != filename or clean in (".", ".."):
        raise HTTPException(status_code=400, detail="Invalid back filename.")
    target = os.path.join(BACKS_DIR, clean)
    if not os.path.isfile(target):
        raise HTTPException(status_code=404, detail="Built-in back not found.")
    return await api_deck_card_thumb(path=target)


@router.get("/project-cards")
async def api_deck_project_cards(root_dir: str = Query(...), source_folder: str = Query(default="")):
    import urllib.parse
    root_dir = (root_dir or "").strip()
    if not root_dir or not os.path.isdir(root_dir):
        return {"cards": []}
    paths = ensure_workspace_subdirs(root_dir)
    scan_dirs = []
    for d in (paths["backs"], paths["fronts"], source_folder.strip()):
        if d and os.path.isdir(d) and d not in scan_dirs:
            scan_dirs.append(d)
        sub_pdfs = os.path.join(d, "pdfs") if d else ""
        if sub_pdfs and os.path.isdir(sub_pdfs) and sub_pdfs not in scan_dirs:
            scan_dirs.append(sub_pdfs)

    seen_paths = set()
    items = []
    valid_exts = (".pdf",) + IMAGE_EXTS
    for d in scan_dirs:
        folder_label = os.path.basename(d.rstrip("/\\")) or d
        for fname in sorted(os.listdir(d)):
            if not fname.lower().endswith(valid_exts) or fname.lower().startswith("deckgen_"):
                continue
            fpath = os.path.join(d, fname)
            if not os.path.isfile(fpath) or fpath in seen_paths:
                continue
            seen_paths.add(fpath)
            items.append({
                "name": os.path.splitext(fname)[0],
                "filename": fname,
                "path": fpath,
                "rel_path": to_project_rel_path(root_dir, fpath),
                "folder": folder_label,
                "thumb_url": f"/api/deck/card-thumb?path={urllib.parse.quote(fpath)}&v={int(os.path.getmtime(fpath))}",
            })
    return {"cards": items}


@router.get("/card-thumb")
async def api_deck_card_thumb(path: str = Query(...)):
    import hashlib
    import tempfile
    from fastapi.responses import Response
    from core.pdf_render import render_card_file_to_image

    abs_path = os.path.abspath(path)
    if not os.path.isfile(abs_path):
        raise HTTPException(status_code=404, detail="Card file not found.")

    os.makedirs(PREVIEW_CACHE_DIR, exist_ok=True)
    mtime = int(os.path.getmtime(abs_path))
    cache_key = hashlib.sha256(f"{abs_path}:{mtime}".encode("utf-8")).hexdigest()
    thumb_path = os.path.join(PREVIEW_CACHE_DIR, f"thumb_{cache_key}.png")

    if not os.path.isfile(thumb_path):
        loop = asyncio.get_running_loop()
        def _build():
            with tempfile.TemporaryDirectory() as tmp_d:
                img = render_card_file_to_image(abs_path, 72, tmp_d)
                img.thumbnail((180, 252))
                fd, tmp_thumb = tempfile.mkstemp(dir=PREVIEW_CACHE_DIR, suffix=".tmp")
                os.close(fd)
                try:
                    img.save(tmp_thumb, format="PNG")
                    os.replace(tmp_thumb, thumb_path)
                except PermissionError:
                    if os.path.exists(tmp_thumb):
                        try:
                            os.unlink(tmp_thumb)
                        except OSError:
                            pass
                    if not os.path.isfile(thumb_path):
                        raise
                except Exception:
                    if os.path.exists(tmp_thumb):
                        try:
                            os.unlink(tmp_thumb)
                        except OSError:
                            pass
                    raise
        await loop.run_in_executor(None, _build)

    with open(thumb_path, "rb") as f:
        return Response(content=f.read(), media_type="image/png", headers={"Cache-Control": "no-cache"})


@router.post("/upload-extra-cards")
async def api_deck_upload_extra_cards(
    files: List[UploadFile] = File(...),
    root_dir: str = Form(""),
):
    root_dir = (root_dir or "").strip()
    if not root_dir or not os.path.isdir(root_dir):
        raise HTTPException(status_code=400, detail="Active project root_dir is required.")

    extra_dir = os.path.join(root_dir, "cards", "extra_cards")
    os.makedirs(extra_dir, exist_ok=True)
    valid_exts = (".pdf",) + IMAGE_EXTS
    added: List[Dict[str, str]] = []
    skipped: List[str] = []

    for f in files:
        raw_name = os.path.basename(f.filename or "card.png")
        ext = os.path.splitext(raw_name)[1].lower()
        if ext not in valid_exts:
            skipped.append(raw_name)
            continue
        stem = re.sub(r"[^a-zA-Z0-9._-]+", "_", os.path.splitext(raw_name)[0]).strip("._") or "card"
        cand = os.path.join(extra_dir, f"{stem}{ext}")
        idx = 1
        while os.path.exists(cand):
            cand = os.path.join(extra_dir, f"{stem}_{idx}{ext}")
            idx += 1
        data = await f.read()
        with open(cand, "wb") as out:
            out.write(data)
        added.append({
            "name": os.path.splitext(os.path.basename(cand))[0],
            "filename": os.path.basename(cand),
            "path": cand,
            "rel_path": to_project_rel_path(root_dir, cand),
        })

    if not added:
        raise HTTPException(status_code=400, detail="No se subió ningún archivo válido (PDF/PNG/JPG/WEBP).")
    return {"status": "ok", "added": added, "skipped": skipped}


@router.post("/sheet-cards")
async def api_deck_sheet_cards(payload: Dict[str, Any] = Body(...)):
    from services.deck_service import collect_card_sources

    root_dir = (payload.get("root_dir") or "").strip()
    raw_source = (payload.get("source_folder") or "").strip()
    source_dir = resolve_project_path(root_dir, raw_source, allow_dir=True) or raw_source
    if not source_dir and root_dir:
        cand = os.path.join(root_dir, "cards", "fronts")
        if os.path.isdir(cand):
            source_dir = cand

    excluded_raw = payload.get("excluded_cards") or []
    excluded_set = {os.path.basename(str(x).strip()).lower() for x in excluded_raw if str(x or "").strip()}
    extra_raw = payload.get("extra_cards") or []

    folder_items: List[Dict[str, Any]] = []
    if source_dir and os.path.isdir(source_dir):
        folder_pdfs, _ = collect_card_sources(source_dir)
        for fp in folder_pdfs:
            fname = os.path.basename(fp)
            folder_items.append({
                "kind": "folder",
                "key": fname,
                "name": os.path.splitext(fname)[0],
                "filename": fname,
                "excluded": fname.lower() in excluded_set,
                "thumb_url": f"/api/deck/card-thumb?path={urllib.parse.quote(fp)}&v={int(os.path.getmtime(fp))}",
            })

    extra_items: List[Dict[str, Any]] = []
    for idx, raw_extra in enumerate(extra_raw):
        raw_str = str(raw_extra or "").strip()
        if not raw_str:
            continue
        resolved = resolve_project_path(root_dir, raw_str) or (raw_str if os.path.isfile(raw_str) else None)
        exists = bool(resolved and os.path.isfile(resolved))
        fname = os.path.basename(resolved or raw_str)
        extra_items.append({
            "kind": "extra",
            "extra_index": idx,
            "key": raw_str,
            "name": os.path.splitext(fname)[0],
            "filename": fname,
            "exists": exists,
            "thumb_url": (
                f"/api/deck/card-thumb?path={urllib.parse.quote(resolved)}&v={int(os.path.getmtime(resolved))}"
                if exists else ""
            ),
        })

    return {
        "folder_cards": folder_items,
        "extra_cards": extra_items,
    }
