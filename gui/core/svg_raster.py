"""Rasterize SVG assets to PNG behind a content-addressed cache."""
import argparse
import base64
import hashlib
import importlib
import importlib.util
import os
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.parse
import xml.etree.ElementTree as ET
from functools import lru_cache
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

try:
    from ..config import CACHE_ROOT
except ImportError:
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    from config import CACHE_ROOT

CACHE_DIR = Path(CACHE_ROOT) / "svg_cache"
BACKENDS = ("cairosvg", "rsvg-convert", "inkscape", "convert")
MANA_COLORS = {
    "W": (248, 231, 185, 255),
    "U": (14, 104, 171, 255),
    "B": (21, 11, 0, 255),
    "R": (211, 32, 42, 255),
    "G": (0, 115, 62, 255),
    "C": (150, 150, 150, 255),
}
_FALLBACK_COLOR = (150, 150, 150, 255)


def _is_windows_system_convert(exe_path: str) -> bool:
    """Avoid Windows' built-in System32\\convert.exe (FAT-to-NTFS disk tool), not ImageMagick."""
    norm = os.path.normcase(os.path.abspath(exe_path))
    sys_root = os.path.normcase(os.path.abspath(os.environ.get("SystemRoot", r"C:\Windows")))
    return norm.startswith(os.path.join(sys_root, "system32")) or norm.startswith(os.path.join(sys_root, "syswow64"))


def _find_windows_browser() -> str:
    """Locate Microsoft Edge or Chrome/Chromium on Windows for accurate headless SVG rasterization."""
    for name in ("msedge.exe", "msedge", "chrome.exe", "chrome", "chromium.exe", "chromium"):
        found = shutil.which(name)
        if found:
            return found
    pf86 = os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")
    pf = os.environ.get("ProgramFiles", r"C:\Program Files")
    local_app = os.environ.get("LocalAppData", "")
    candidates = [
        os.path.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
        os.path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
        os.path.join(pf, "Google", "Chrome", "Application", "chrome.exe"),
        os.path.join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
    ]
    if local_app:
        candidates.append(os.path.join(local_app, "Google", "Chrome", "Application", "chrome.exe"))
        candidates.append(os.path.join(local_app, "Microsoft", "Edge", "Application", "msedge.exe"))
    for cand in candidates:
        if os.path.isfile(cand):
            return cand
    return ""


@lru_cache(maxsize=1)
def backend() -> str:
    if importlib.util.find_spec("cairosvg"):
        return "cairosvg"
    if sys.platform != "win32":
        for name in BACKENDS[1:]:
            if shutil.which(name):
                return name
        return ""

    # Windows-only detection: avoid matching C:\Windows\System32\convert.exe,
    # check ImageMagick 7 (magick), PyMuPDF (fitz), and built-in headless Edge/Chrome.
    for name in ("rsvg-convert", "inkscape", "magick"):
        if shutil.which(name):
            return name
    conv = shutil.which("convert")
    if conv and not _is_windows_system_convert(conv):
        return "convert"
    if importlib.util.find_spec("fitz"):
        return "fitz"
    if _find_windows_browser():
        return "win-browser"
    return ""


def _parse_svg_dims(svg_bytes: bytes):
    try:
        root = ET.fromstring(svg_bytes)
    except Exception:
        return None
    vb = root.attrib.get("viewBox")
    if vb:
        parts = [p for p in re.split(r"[\s,]+", vb.strip()) if p]
        if len(parts) == 4:
            try:
                w, h = float(parts[2]), float(parts[3])
                if w > 0 and h > 0:
                    return w, h, True
            except ValueError:
                pass

    def _num(val):
        if not val:
            return None
        m = re.match(r"^\s*([0-9]+(?:\.[0-9]+)?)", val)
        return float(m.group(1)) if m else None

    w = _num(root.attrib.get("width"))
    h = _num(root.attrib.get("height"))
    if w and h and w > 0 and h > 0:
        return w, h, False
    return None


def _convert_with_windows_browser(svg_path: str, out_path: str, size: int) -> None:
    browser = _find_windows_browser()
    if not browser:
        raise RuntimeError("No Chromium/Edge browser found on Windows for SVG rasterization")

    svg_bytes = Path(svg_path).read_bytes()
    dims = _parse_svg_dims(svg_bytes)
    if dims:
        sw, sh, has_vb = dims
        if not has_vb:
            svg_text = svg_bytes.decode("utf-8", errors="replace")
            svg_text = re.sub(r"<svg\b", f'<svg viewBox="0 0 {sw:g} {sh:g}"', svg_text, count=1)
            svg_bytes = svg_text.encode("utf-8")
        if sw >= sh:
            out_w = size
            out_h = max(1, int(round(size * sh / sw)))
        else:
            out_h = size
            out_w = max(1, int(round(size * sw / sh)))
    else:
        out_w = out_h = size

    # Always render in a >=512px viewport to avoid Edge/Chromium headless small-window
    # viewport clipping (around 96-150px), then downsample cleanly with LANCZOS.
    min_dim = min(out_w, out_h)
    scale_up = max(1.0, 512.0 / max(1, min_dim))
    win_w = max(512, int(round(out_w * scale_up)))
    win_h = max(512, int(round(out_h * scale_up)))

    svg_b64 = base64.b64encode(svg_bytes).decode("ascii")
    html = (
        f'<!doctype html><html><head><style>'
        f'html,body{{margin:0;padding:0;width:{win_w}px;height:{win_h}px;overflow:hidden;background:transparent;}}'
        f'img{{display:block;width:{win_w}px;height:{win_h}px;object-fit:contain;}}'
        f'</style></head><body><img src="data:image/svg+xml;base64,{svg_b64}"></body></html>'
    )
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as td:
        profile_dir = os.path.join(td, "profile")
        html_path = os.path.join(td, "render.html")
        raw_png = os.path.join(td, "raw.png")
        with open(html_path, "w", encoding="utf-8") as f:
            f.write(html)
        url = "file:///" + urllib.parse.quote(html_path.replace("\\", "/"), safe="/:")
        subprocess.run(
            [
                browser,
                "--headless=new",
                "--disable-gpu",
                "--no-sandbox",
                "--disable-extensions",
                "--disable-background-networking",
                "--hide-scrollbars",
                "--force-device-scale-factor=1",
                "--default-background-color=00000000",
                f"--user-data-dir={profile_dir}",
                f"--window-size={win_w},{win_h}",
                f"--screenshot={raw_png}",
                url,
            ],
            check=True,
            capture_output=True,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            timeout=30,
        )
        with Image.open(raw_png) as shot:
            im = shot.convert("RGBA")
        if im.size != (out_w, out_h):
            im = im.resize((out_w, out_h), Image.LANCZOS)
        im.save(out_path, format="PNG")


def _convert(svg_path: str, out_path: str, size: int, name: str) -> None:
    if name == "cairosvg":
        importlib.import_module("cairosvg").svg2png(
            url=svg_path, write_to=out_path, output_width=size, output_height=size
        )
        return
    if name == "fitz":
        fitz = importlib.import_module("fitz")
        with fitz.open(svg_path) as doc:
            page = doc[0]
            rect = page.rect
            scale = size / max(1.0, rect.width, rect.height)
            pix = page.get_pixmap(matrix=fitz.Matrix(scale, scale), alpha=True)
            pix.save(out_path)
        return
    if name == "win-browser":
        _convert_with_windows_browser(svg_path, out_path, size)
        return
    if name == "rsvg-convert":
        cmd = ["rsvg-convert", "-w", str(size), "-h", str(size), "-o", out_path, svg_path]
    elif name == "inkscape":
        cmd = [
            "inkscape",
            svg_path,
            "--export-type=png",
            "--export-filename=%s" % out_path,
            "--export-width=%d" % size,
            "--export-height=%d" % size,
        ]
    elif name == "magick":
        cmd = ["magick", "-background", "none", "-density", "384", svg_path, "-resize", "%dx%d" % (size, size), out_path]
    elif name == "convert":
        cmd = ["convert", "-background", "none", "-density", "384", svg_path, "-resize", "%dx%d" % (size, size), out_path]
    else:
        raise ValueError("unknown svg backend: %s" % name)
    kwargs = {"check": True, "capture_output": True}
    if sys.platform == "win32":
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    subprocess.run(cmd, **kwargs)


def _symbol_code(svg_path: str) -> str:
    stem = Path(svg_path).stem
    return stem[:2].strip("-_").upper()


def _fallback_png(svg_path: str, out_path: str, size: int) -> None:
    color = MANA_COLORS.get(_symbol_code(svg_path), _FALLBACK_COLOR)
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    pad = max(1, size // 16)
    draw.ellipse((pad, pad, size - pad - 1, size - pad - 1), fill=color)
    label = Path(svg_path).stem[:2].strip("-_") or "?"
    font = ImageFont.load_default(size=max(8, int(size * 0.45)))
    left, top, right, bottom = draw.textbbox((0, 0), label, font=font)
    draw.text(
        ((size - (right - left)) / 2 - left, (size - (bottom - top)) / 2 - top),
        label,
        font=font,
        fill=(255, 255, 255, 255),
    )
    img.save(out_path, format="PNG")


def cache_path(svg_path: str, size: int) -> Path:
    path = Path(svg_path)
    digest = hashlib.sha1(("%s:%d:%d" % (path.resolve(), path.stat().st_mtime_ns, size)).encode()).hexdigest()
    return CACHE_DIR / ("%s.png" % digest)


def rasterize_svg(svg_path: str, size: int = 256, out_path: str = None) -> str:
    if out_path:
        target = Path(out_path)
    else:
        target = cache_path(svg_path, size)
        if target.is_file():
            return str(target)
    target.parent.mkdir(parents=True, exist_ok=True)
    name = backend()
    if sys.platform == "win32" and not out_path:
        fd, tmp_name = tempfile.mkstemp(dir=str(target.parent), suffix=".png")
        os.close(fd)
        try:
            if name:
                _convert(str(svg_path), tmp_name, size, name)
            else:
                _fallback_png(str(svg_path), tmp_name, size)
            os.replace(tmp_name, str(target))
        except PermissionError:
            if os.path.exists(tmp_name):
                try:
                    os.unlink(tmp_name)
                except OSError:
                    pass
            if not target.is_file():
                raise
        except Exception:
            if os.path.exists(tmp_name):
                try:
                    os.unlink(tmp_name)
                except OSError:
                    pass
            raise
        return str(target)

    if name:
        _convert(str(svg_path), str(target), size, name)
    else:
        _fallback_png(str(svg_path), str(target), size)
    return str(target)


def rasterize_dir_to_png(src_dir: str, out_dir: str, size: int = 256) -> list:
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    results = []
    for svg in sorted(Path(src_dir).glob("*.svg")):
        target = out / ("%s.png" % svg.stem)
        rasterize_svg(str(svg), size=size, out_path=str(target))
        results.append({"src": str(svg), "out": str(target), "bytes": target.stat().st_size})
    return results


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(prog="svg_raster")
    parser.add_argument("--dir", required=True)
    parser.add_argument("--out", default=None)
    parser.add_argument("--size", type=int, default=256)
    parser.add_argument("--limit", type=int, default=0)
    args = parser.parse_args(argv)
    print("backend=%s" % (backend() or "fallback"))
    out_dir = args.out or str(CACHE_DIR / "cli")
    rows = rasterize_dir_to_png(args.dir, out_dir, size=args.size)
    if args.limit:
        rows = rows[: args.limit]
    for row in rows:
        print("%s -> %s (%d bytes)" % (row["src"], row["out"], row["bytes"]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
