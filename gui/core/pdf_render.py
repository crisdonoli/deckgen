import base64
import hashlib
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading

from PIL import Image

from config import CARD_H_MM, CARD_W_MM, RENDER_CACHE_DIR
from utils.conversions import mm_to_px

_PDF_RENDER_LOCK = threading.Lock()

_WINRT_PDF_PS_TEMPLATE = r"""
$ErrorActionPreference = 'Stop'
$PdfPath = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('{pdf_b64}'))
$OutPath = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('{out_b64}'))
$W = {w}
$H = {h}

Add-Type -AssemblyName System.Runtime.WindowsRuntime
[Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType=WindowsRuntime] | Out-Null
[Windows.Data.Pdf.PdfPageRenderOptions, Windows.Data.Pdf, ContentType=WindowsRuntime] | Out-Null
[Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType=WindowsRuntime] | Out-Null

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {{
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
}})[0]
$asTaskAction = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {{
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction'
}})[0]

function Await-Op($op, $resultType) {{
    $m = $asTaskGeneric.MakeGenericMethod($resultType)
    $t = $m.Invoke($null, @($op))
    $t.Wait()
    return $t.Result
}}
function Await-Act($act) {{
    $t = $asTaskAction.Invoke($null, @($act))
    $t.Wait()
}}

$inFs = [System.IO.File]::OpenRead($PdfPath)
try {{
    $inRa = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($inFs)
    $doc = Await-Op ([Windows.Data.Pdf.PdfDocument]::LoadFromStreamAsync($inRa)) ([Windows.Data.Pdf.PdfDocument])
    $page = $doc.GetPage(0)
    $opts = New-Object Windows.Data.Pdf.PdfPageRenderOptions
    $opts.DestinationWidth = [uint32]$W
    $opts.DestinationHeight = [uint32]$H
    $stream = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
    try {{
        Await-Act ($page.RenderToStreamAsync($stream, $opts))
        $stream.Seek(0)
        $netStream = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($stream)
        $outFs = [System.IO.File]::Create($OutPath)
        try {{
            $netStream.CopyTo($outFs)
        }} finally {{
            $outFs.Dispose()
            $netStream.Dispose()
        }}
    }} finally {{
        $stream.Dispose()
        $page.Dispose()
    }}
}} finally {{
    $inFs.Dispose()
}}
"""


def _file_digest(file_path: str) -> str:
    hasher = hashlib.sha256()
    with open(file_path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            hasher.update(chunk)
    return hasher.hexdigest()


def _cached_png_path(file_path: str, dpi: int) -> str:
    key = hashlib.sha256(f"{_file_digest(file_path)}\x00{dpi}".encode()).hexdigest()
    return os.path.join(RENDER_CACHE_DIR, f"{key}.png")


def _store_in_cache(src_path: str, cache_path: str) -> None:
    os.makedirs(RENDER_CACHE_DIR, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(dir=RENDER_CACHE_DIR, suffix=".tmp")
    os.close(fd)
    try:
        shutil.copyfile(src_path, tmp_path)
        os.replace(tmp_path, cache_path)
    except PermissionError:
        # On Windows, concurrent reads/writes to the same content-addressed cache file
        # can raise PermissionError on os.replace; safe to skip if already populated.
        if os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
        if not os.path.exists(cache_path):
            raise
    except Exception:
        if os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
        raise


def _to_rgb_on_white(img: Image.Image) -> Image.Image:
    if img.mode in ("RGBA", "LA") or (img.mode == "P" and "transparency" in img.info):
        rgba = img.convert("RGBA")
        bg = Image.new("RGB", rgba.size, (255, 255, 255))
        bg.paste(rgba, mask=rgba.split()[-1])
        return bg
    return img.convert("RGB")


def _render_pdf_with_winrt(file_path: str, out_path: str, target_w: int, target_h: int) -> None:
    """Render first page of a PDF using Windows 10/11 built-in Windows.Data.Pdf WinRT API."""
    sys_root = os.environ.get("SystemRoot", r"C:\Windows")
    ps_exe = os.path.join(sys_root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    if not os.path.isfile(ps_exe):
        ps_exe = shutil.which("powershell.exe") or shutil.which("powershell")
    if not ps_exe:
        raise RuntimeError("Windows PowerShell not found for built-in PDF rendering.")

    script = _WINRT_PDF_PS_TEMPLATE.format(
        pdf_b64=base64.b64encode(os.path.abspath(file_path).encode("utf-8")).decode("ascii"),
        out_b64=base64.b64encode(os.path.abspath(out_path).encode("utf-8")).decode("ascii"),
        w=int(target_w),
        h=int(target_h),
    )
    encoded = base64.b64encode(script.encode("utf-16le")).decode("ascii")
    proc = subprocess.run(
        [ps_exe, "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
        capture_output=True,
        text=True,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout or "").strip()
        raise RuntimeError(f"Windows PDF renderer failed for {os.path.basename(file_path)}: {err}")


def _render_pdf_to_png(file_path: str, out_prefix: str, out_path: str, target_w: int, target_h: int) -> None:
    if shutil.which("pdftoppm"):
        cmd = [
            "pdftoppm",
            "-png",
            "-scale-to-x", str(target_w),
            "-scale-to-y", str(target_h),
            "-singlefile",
            file_path,
            out_prefix,
        ]
        kwargs = {"check": True, "stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL}
        if sys.platform == "win32":
            kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        subprocess.run(cmd, **kwargs)
        return

    # Try pypdfium2 (serialized: PDFium is not thread-safe across ThreadPoolExecutor workers)
    try:
        import pypdfium2 as pdfium
    except ImportError:
        pdfium = None

    if pdfium is not None:
        with _PDF_RENDER_LOCK:
            doc = pdfium.PdfDocument(file_path)
            try:
                page = doc[0]
                scale = max(target_w / max(1.0, page.get_width()), target_h / max(1.0, page.get_height()))
                bitmap = page.render(scale=scale)
                pil_img = _to_rgb_on_white(bitmap.to_pil())
                pil_img.save(out_path, format="PNG")
            finally:
                doc.close()
        return

    # Try PyMuPDF (fitz) if installed
    try:
        import fitz
    except ImportError:
        fitz = None

    if fitz is not None:
        with _PDF_RENDER_LOCK:
            with fitz.open(file_path) as doc:
                page = doc[0]
                rect = page.rect
                sx = target_w / max(1.0, rect.width)
                sy = target_h / max(1.0, rect.height)
                pix = page.get_pixmap(matrix=fitz.Matrix(sx, sy), alpha=False)
                pix.save(out_path)
        return

    # Windows-only zero-dependency fallback using built-in WinRT PDF renderer
    if sys.platform == "win32":
        _render_pdf_with_winrt(file_path, out_path, target_w, target_h)
        return

    raise RuntimeError(
        "No PDF renderer available. Install poppler (pdftoppm), pypdfium2, or PyMuPDF."
    )


def render_card_file_to_image(file_path: str, dpi: int, tmp_dir: str) -> Image.Image:
    """Render a card PDF or image file to an RGB Pillow Image at exact card dimensions."""
    target_w = mm_to_px(CARD_W_MM, dpi)
    target_h = mm_to_px(CARD_H_MM, dpi)

    if not file_path.lower().endswith(".pdf"):
        with Image.open(file_path) as src:
            img = _to_rgb_on_white(src)
        if img.size != (target_w, target_h):
            img = img.resize((target_w, target_h), Image.LANCZOS)
        return img

    cache_path = _cached_png_path(file_path, dpi)
    if os.path.exists(cache_path):
        with Image.open(cache_path) as cached:
            img = _to_rgb_on_white(cached)
    else:
        base = os.path.splitext(os.path.basename(file_path))[0]
        safe_base = re.sub(r"[^a-zA-Z0-9_\-]", "_", base)
        out_prefix = os.path.join(tmp_dir, f"{safe_base}_{dpi}_{os.getpid()}_{threading.get_ident()}")
        out_path = out_prefix + ".png"

        _render_pdf_to_png(file_path, out_prefix, out_path, target_w, target_h)

        if not os.path.exists(out_path):
            raise RuntimeError(f"Failed to render PDF to PNG: {file_path}")
        _store_in_cache(out_path, cache_path)
        with Image.open(out_path) as rendered:
            img = _to_rgb_on_white(rendered)

    if img.size != (target_w, target_h):
        img = img.resize((target_w, target_h), Image.LANCZOS)
    return img
