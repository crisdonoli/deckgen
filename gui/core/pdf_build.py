import io
import os
import threading
from concurrent.futures import ThreadPoolExecutor, as_completed
from typing import Callable, List, Optional, Union

from PIL import Image, ImageOps

from config import DPI, STANDARD_CARD_H_PX, STANDARD_CARD_W_PX

IMAGE_EXTS = (".png", ".jpg", ".jpeg", ".webp")
_FITZ_LOCK = threading.Lock()

try:
    import fitz as _fitz
except ImportError:
    _fitz = None


def _encode_jpeg_bytes(img: Image.Image, quality: int = 93) -> bytes:
    rgb = img if img.mode == "RGB" else img.convert("RGB")
    buf = io.BytesIO()
    rgb.save(buf, format="JPEG", quality=quality, subsampling=0)
    return buf.getvalue()


def _jpeg_pages_to_pdf_bytes(jpeg_pages: List[bytes], page_w_pt: float, page_h_pt: float) -> Optional[bytes]:
    if _fitz is None or not jpeg_pages:
        return None
    with _FITZ_LOCK:
        doc = _fitz.open()
        try:
            for jpg_bytes in jpeg_pages:
                page = doc.new_page(width=page_w_pt, height=page_h_pt)
                page.insert_image(page.rect, stream=jpg_bytes)
            return doc.tobytes(garbage=0, deflate=False)
        finally:
            doc.close()


def build_pdf(sheets: List[Image.Image], out_dir: str, filename: str = "sheets.pdf", dpi: int = DPI) -> str:
    if not sheets:
        raise ValueError("No sheets generated to export")
    os.makedirs(out_dir, exist_ok=True)
    out_path = os.path.join(out_dir, filename)

    if _fitz is not None:
        w_px, h_px = sheets[0].size
        page_w_pt = w_px * 72.0 / float(dpi)
        page_h_pt = h_px * 72.0 / float(dpi)
        workers = min(len(sheets), max(1, min(6, os.cpu_count() or 2)))
        if workers > 1:
            with ThreadPoolExecutor(max_workers=workers) as pool:
                jpeg_pages = list(pool.map(lambda s: _encode_jpeg_bytes(s, quality=93), sheets))
        else:
            jpeg_pages = [_encode_jpeg_bytes(s, quality=93) for s in sheets]
        pdf_bytes = _jpeg_pages_to_pdf_bytes(jpeg_pages, page_w_pt, page_h_pt)
        if pdf_bytes is not None:
            with open(out_path, "wb") as f:
                f.write(pdf_bytes)
            return out_path

    first = sheets[0].convert("RGB")
    rest = [s.convert("RGB") for s in sheets[1:]]
    first.save(out_path, format="PDF", save_all=True, append_images=rest, resolution=float(dpi), quality=93, subsampling=0)
    return out_path


def image_to_standard_pdf_bytes(image_source, dpi: int = DPI, jpeg_quality: int = 94) -> bytes:
    if isinstance(image_source, Image.Image):
        image = image_source if image_source.mode == "RGB" else image_source.convert("RGB")
    else:
        src = image_source if isinstance(image_source, (str, os.PathLike)) else io.BytesIO(image_source)
        with Image.open(src) as raw:
            image = raw.convert("RGB")
    scale = dpi / float(DPI)
    w = max(1, int(round(STANDARD_CARD_W_PX * scale)))
    h = max(1, int(round(STANDARD_CARD_H_PX * scale)))
    card = ImageOps.fit(image, (w, h), method=Image.LANCZOS) if image.size != (w, h) else image
    pt_w = CARD_W_MM * 72.0 / 25.4
    pt_h = CARD_H_MM * 72.0 / 25.4
    jpg = _encode_jpeg_bytes(card, quality=jpeg_quality)
    pdf_bytes = _jpeg_pages_to_pdf_bytes([jpg], pt_w, pt_h)
    if pdf_bytes is not None:
        return pdf_bytes
    buf = io.BytesIO()
    card.save(buf, format="PDF", resolution=float(dpi), quality=jpeg_quality, subsampling=0)
    return buf.getvalue()


def image_to_standard_pdf(image_source, dest_path: str, dpi: int = DPI) -> str:
    pdf_bytes = image_to_standard_pdf_bytes(image_source, dpi=dpi)
    os.makedirs(os.path.dirname(os.path.abspath(dest_path)), exist_ok=True)
    with open(dest_path, "wb") as f:
        f.write(pdf_bytes)
    return dest_path


CARD_W_MM = 63.5
CARD_H_MM = 88.9


def card_image_to_pdf(image_source: Union[bytes, Image.Image], dest_path: str, jpeg_quality: int = 95) -> str:
    """One-page PDF of exactly one card (63.5 x 88.9 mm) holding the image at its native
    resolution (no resampling; a 1500x2100 render lands at 600 DPI). Accepts a Pillow Image
    directly to avoid any intermediate PNG encode/decode."""
    if isinstance(image_source, Image.Image):
        image = image_source if image_source.mode == "RGB" else image_source.convert("RGB")
    else:
        with Image.open(io.BytesIO(image_source)) as raw:
            image = raw.convert("RGB")
    os.makedirs(os.path.dirname(os.path.abspath(dest_path)), exist_ok=True)
    pt_w = CARD_W_MM * 72.0 / 25.4
    pt_h = CARD_H_MM * 72.0 / 25.4
    jpg = _encode_jpeg_bytes(image, quality=jpeg_quality)
    pdf_bytes = _jpeg_pages_to_pdf_bytes([jpg], pt_w, pt_h)
    if pdf_bytes is not None:
        with open(dest_path, "wb") as f:
            f.write(pdf_bytes)
        return dest_path
    dpi = image.width / (CARD_W_MM / 25.4)
    image.save(dest_path, format="PDF", resolution=dpi, quality=jpeg_quality, subsampling=0)
    return dest_path


def convert_images_folder_to_pdfs(
    source_dir: str,
    dest_pdf_dir: str,
    dpi: int = DPI,
    progress_cb: Optional[Callable[[int, int], None]] = None,
) -> List[str]:
    """Parallel conversion of PNG/JPG images in source_dir to standard-sized PDFs."""
    if not os.path.isdir(source_dir):
        return []
    img_files = sorted(
        f for f in os.listdir(source_dir)
        if f.lower().endswith(IMAGE_EXTS) and os.path.isfile(os.path.join(source_dir, f))
    )
    if not img_files:
        return []

    os.makedirs(dest_pdf_dir, exist_ok=True)
    total = len(img_files)
    converted = []
    todo = []
    for fname in img_files:
        src_path = os.path.join(source_dir, fname)
        stem = os.path.splitext(fname)[0]
        dest_path = os.path.join(dest_pdf_dir, f"{stem}.pdf")
        converted.append(dest_path)
        if not os.path.isfile(dest_path) or os.path.getmtime(src_path) > os.path.getmtime(dest_path):
            todo.append((src_path, dest_path))

    if not todo:
        if progress_cb:
            progress_cb(total, total)
        return converted

    done_base = total - len(todo)
    workers = min(len(todo), max(1, min(6, os.cpu_count() or 2)))
    with ThreadPoolExecutor(max_workers=workers) as pool:
        futures = [pool.submit(image_to_standard_pdf, sp, dp, dpi) for sp, dp in todo]
        done = done_base
        for fut in as_completed(futures):
            fut.result()
            done += 1
            if progress_cb:
                progress_cb(done, total)
    return converted
