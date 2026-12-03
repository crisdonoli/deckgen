import asyncio
import base64
import io
import os
import shutil
import time
import urllib.parse
from typing import Any, Dict, Optional

from fastapi import APIRouter, Body, File, Form, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse, Response

from config import DPI, PAPER_SIZES, PREVIEW_CACHE_DIR, RENDER_CACHE_DIR
from core.pdf_build import IMAGE_EXTS, build_pdf, image_to_standard_pdf
from core.workspace import check_dir_collision, ensure_workspace_subdirs, load_project_from_dir, resolve_collision_target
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


@router.post("/preview")
async def api_deck_preview(payload: Dict[str, Any] = Body(...)):
    source_dir = (payload.get("source_folder") or "").strip()
    root_dir = (payload.get("root_dir") or "").strip()
    if not source_dir and root_dir:
        cand = os.path.join(root_dir, "cards", "fronts")
        if os.path.isdir(cand):
            source_dir = cand

    face = payload.get("face", "fronts")
    paper = payload.get("paper", "a4")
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
                paired_backs_dir=os.path.join(root_dir, "cards", "backs") if root_dir else None,
                back_offset_mm=back_offset_mm,
                bleed_mm=bleed_mm,
                card_counts=card_counts,
            ),
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    buf = io.BytesIO()
    sheets[0].save(buf, format="PNG")
    b64 = base64.b64encode(buf.getvalue()).decode("ascii")
    return {
        "image_data_url": f"data:image/png;base64,{b64}",
        "meta": meta,
    }


@router.post("/generate")
async def api_deck_generate(payload: Dict[str, Any] = Body(...)):
    root_dir = (payload.get("root_dir") or "").strip()
    source_dir = (payload.get("source_folder") or "").strip()
    if not root_dir or not os.path.isdir(root_dir):
        raise HTTPException(status_code=400, detail="Debe haber un proyecto activo (root_dir).")

    paths = ensure_workspace_subdirs(root_dir)
    if not source_dir:
        source_dir = paths["fronts"]
    if not os.path.isdir(source_dir):
        raise HTTPException(status_code=400, detail=f"Carpeta de origen no encontrada: {source_dir}")

    face = payload.get("face", "fronts")
    paper = payload.get("paper", "a4")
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
    collision_mode = payload.get("collision_mode")  # None | "check" | "overwrite" | "version"

    export_base_name = f"{face}_{paper}"
    if collision_mode in (None, "check"):
        col_info = check_dir_collision(paths["sheets"], export_base_name)
        if col_info["collision"]:
            return {"status": "collision", "collision": col_info}

    dest_dir = resolve_collision_target(paths["sheets"], export_base_name, collision_mode or "version")
    _reset_progress("Iniciando generación de hojas...", percent=3)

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
                preview=False,
                export_dpi=export_dpi,
                card_scales=card_scales,
                generic_back_path=generic_back,
                custom_backs=custom_backs,
                dfc_pairs=dfc_pairs,
                dfc_as_backs=dfc_as_backs,
                paired_backs_dir=os.path.join(root_dir, "cards", "backs") if root_dir else None,
                back_offset_mm=back_offset_mm,
                bleed_mm=bleed_mm,
                card_counts=card_counts,
                progress_cb=_set_progress,
            ),
        )
        _PROGRESS_STATE.update({"percent": 90, "message": f"Guardando PDF final ({len(sheets)} hoja(s))...", "done": False})
        pdf_name = f"deckgen_{face}_{paper}.pdf"
        pdf_path = await loop.run_in_executor(
            None, lambda: build_pdf(sheets, dest_dir, filename=pdf_name, dpi=export_dpi)
        )
        _PROGRESS_STATE.update({"percent": 100, "message": "Completado", "done": True})
    except Exception as exc:
        _PROGRESS_STATE.update({"percent": 0, "message": f"Error: {exc}", "done": True})
        raise HTTPException(status_code=400, detail=str(exc))

    return {
        "status": "ok",
        "pdf_path": pdf_path,
        "dest_dir": dest_dir,
        "download_url": f"/api/deck/download?path={urllib.parse.quote(pdf_path)}",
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

    paper = payload.get("paper", "a4")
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

    cols, rows, paper_px, card_px, _, _, _ = sheet_geometry(paper, landscape, dpi, card_spacing)
    n_slots = cols * rows
    # Distinct solid-color slot markers so both grid geometry AND slot-to-slot duplex pairing are verified
    probe_cards = [
        Image.new("RGB", card_px, (30 + (i * 19) % 180, 60 + (i * 37) % 160, 190 - (i * 13) % 150))
        for i in range(n_slots)
    ]

    front_sheet = generate_sheets(
        probe_cards, paper, landscape, dpi, cut, color, thickness, mark_len,
        card_spacing=card_spacing, is_back=False, duplex_flip=duplex_flip,
        bleed_mm=bleed_mm,
    )[0]
    back_sheet = generate_sheets(
        probe_cards, paper, landscape, dpi, cut, color, thickness, mark_len,
        card_spacing=card_spacing, is_back=True, duplex_flip=duplex_flip,
        back_offset_mm=back_offset_mm, bleed_mm=bleed_mm,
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


def _draw_calibration_sheet(paper_w_mm, paper_h_mm, dpi, marker):
    from PIL import Image, ImageDraw, ImageFont
    W = round(paper_w_mm * dpi / 25.4)
    H = round(paper_h_mm * dpi / 25.4)

    def mm(v):
        return round(v * dpi / 25.4)

    img = Image.new("RGB", (W, H), "white")
    d = ImageDraw.Draw(img)
    border = mm(10)
    d.rectangle([border, border, W - border, H - border], outline=(60, 60, 60), width=max(1, mm(0.3)))
    font_size = max(10, mm(2.4))
    font = None
    for font_name in ("DejaVuSans.ttf", "arial.ttf", "segoeui.ttf"):
        try:
            font = ImageFont.truetype(font_name, font_size)
            break
        except Exception:
            continue
    if font is None:
        font = ImageFont.load_default(size=font_size)
    # Ruler along the top edge (X axis, mm from the left border)
    for x_mm in range(0, int(paper_w_mm) + 1):
        x = border + mm(x_mm)
        if x > W - border:
            break
        if x_mm % 10 == 0:
            d.line([x, border, x, border + mm(4)], fill=(40, 40, 40), width=1)
            d.text((x - mm(3), border + mm(5)), str(x_mm), fill=(40, 40, 40), font=font)
        elif x_mm % 5 == 0:
            d.line([x, border, x, border + mm(3)], fill=(150, 150, 150), width=1)
        else:
            d.line([x, border, x, border + mm(2)], fill=(150, 150, 150), width=1)
    # Ruler along the left edge (Y axis, mm from the top border)
    for y_mm in range(0, int(paper_h_mm) + 1):
        y = border + mm(y_mm)
        if y > H - border:
            break
        if y_mm % 10 == 0:
            d.line([border, y, border + mm(4), y], fill=(40, 40, 40), width=1)
            d.text((border - mm(9), y - mm(2)), str(y_mm), fill=(40, 40, 40), font=font)
        elif y_mm % 5 == 0:
            d.line([border, y, border + mm(3), y], fill=(150, 150, 150), width=1)
        else:
            d.line([border, y, border + mm(2), y], fill=(150, 150, 150), width=1)
    # Registration grid every 20mm: '+' on the front sheet, 'o' on the back sheet
    step = 20
    s = mm(1.3)
    for x_mm in range(step, int(paper_w_mm), step):
        for y_mm in range(step, int(paper_h_mm), step):
            x = border + mm(x_mm)
            y = border + mm(y_mm)
            if x > W - border or y > H - border:
                continue
            if marker == '+':
                d.line([x - s, y, x + s, y], fill=(170, 170, 170), width=1)
                d.line([x, y - s, x, y + s], fill=(170, 170, 170), width=1)
            else:
                d.ellipse([x - s, y - s, x + s, y + s], outline=(170, 170, 170), width=1)
    # Central crosshair + concentric target rings + 5mm ticks
    cx, cy = W // 2, H // 2
    d.line([border, cy, W - border, cy], fill=(200, 200, 200), width=1)
    d.line([cx, border, cx, H - border], fill=(200, 200, 200), width=1)
    for r_mm in (5, 10, 15, 20):
        d.ellipse([cx - mm(r_mm), cy - mm(r_mm), cx + mm(r_mm), cy + mm(r_mm)], outline=(120, 120, 120), width=1)
    for t in range(-40, 41, 5):
        if t == 0:
            continue
        d.line([cx + mm(t), cy - mm(1.5), cx + mm(t), cy + mm(1.5)], fill=(150, 150, 150), width=1)
        d.line([cx - mm(1.5), cy + mm(t), cx + mm(1.5), cy + mm(t)], fill=(150, 150, 150), width=1)
    d.ellipse([cx - mm(0.6), cy - mm(0.6), cx + mm(0.6), cy + mm(0.6)], fill=(200, 0, 0))
    return img


@router.get("/calibration-sheet")
async def api_deck_calibration_sheet(paper: str = "a4", landscape: bool = False, dpi: int = 300):
    """Two-page duplex calibration PDF: identical rulers/marks on both faces, the back mirrored.

    Print it duplex (flip on the long edge), hold the sheet against a light and compare the
    '+' marks of the front with the 'o' marks of the back; the mm the back is shifted is the
    offset to type into Back offset X/Y below.
    """
    from PIL import ImageOps
    paper = paper if paper in PAPER_SIZES else "a4"
    pw, ph = PAPER_SIZES[paper]
    if landscape:
        pw, ph = ph, pw
    dpi = max(150, min(600, int(dpi or 300)))
    front = _draw_calibration_sheet(pw, ph, dpi, '+')
    back = ImageOps.mirror(_draw_calibration_sheet(pw, ph, dpi, 'o'))
    buf = io.BytesIO()
    front.save(buf, format="PDF", resolution=dpi, save_all=True, append_images=[back])
    buf.seek(0)
    return Response(content=buf.getvalue(), media_type="application/pdf",
                    headers={"Content-Disposition": 'attachment; filename="duplex-calibration-sheet.pdf"'})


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

    return {"status": "ok", "path": final_pdf, "filename": os.path.basename(final_pdf)}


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
                "folder": folder_label,
                "thumb_url": f"/api/deck/card-thumb?path={urllib.parse.quote(fpath)}",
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
        return Response(content=f.read(), media_type="image/png", headers={"Cache-Control": "public, max-age=86400"})
