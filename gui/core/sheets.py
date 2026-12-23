from typing import Dict, List, Optional, Tuple
from PIL import Image, ImageDraw, ImageOps

from config import CARD_H_MM, CARD_W_MM, PAPER_SIZES
from utils.conversions import mm_to_px, parse_hex, pt_to_px


def resolve_paper_dimensions(
    paper: str,
    paper_w_mm: Optional[float] = None,
    paper_h_mm: Optional[float] = None,
) -> Tuple[float, float]:
    """Resolve physical (width_mm, height_mm) in portrait base orientation.

    Explicit positive paper_w_mm / paper_h_mm override preset dimensions (allowing edited A4/A3
    dimensions as well as arbitrary custom sheet sizes).
    """
    if paper_w_mm is not None and paper_h_mm is not None:
        try:
            w = float(paper_w_mm)
            h = float(paper_h_mm)
        except (TypeError, ValueError):
            w = h = 0.0
        if w > 0 and h > 0:
            if w > 2500.0 or h > 2500.0:
                raise ValueError("Paper dimensions cannot exceed 2500 mm")
            return (w, h)
    if paper in PAPER_SIZES:
        return PAPER_SIZES[paper]
    if str(paper or "").startswith("custom"):
        return PAPER_SIZES["a4"]
    raise ValueError(f"Invalid paper size: {paper}")


def compute_grid(paper_w_mm: float, paper_h_mm: float, card_spacing: float = 0.0) -> Tuple[int, int]:
    cols = int((paper_w_mm + card_spacing) // (CARD_W_MM + card_spacing))
    rows = int((paper_h_mm + card_spacing) // (CARD_H_MM + card_spacing))
    if cols < 1 or rows < 1:
        raise ValueError("Paper size too small for one card (min 63.5 × 88.9 mm)")
    return cols, rows


def sheet_geometry(
    paper: str,
    landscape: bool,
    dpi: int,
    card_spacing: float = 0.0,
    paper_size_mm: Optional[Tuple[float, float]] = None,
):
    if paper_size_mm is not None:
        paper_w_mm, paper_h_mm = resolve_paper_dimensions(paper, paper_size_mm[0], paper_size_mm[1])
    else:
        paper_w_mm, paper_h_mm = resolve_paper_dimensions(paper)
    if landscape:
        paper_w_mm, paper_h_mm = paper_h_mm, paper_w_mm
    cols, rows = compute_grid(paper_w_mm, paper_h_mm, card_spacing)
    paper_px = (mm_to_px(paper_w_mm, dpi), mm_to_px(paper_h_mm, dpi))
    card_px = (mm_to_px(CARD_W_MM, dpi), mm_to_px(CARD_H_MM, dpi))
    gap_px = mm_to_px(card_spacing, dpi)
    grid_w = cols * card_px[0] + (cols - 1) * gap_px
    grid_h = rows * card_px[1] + (rows - 1) * gap_px
    margin_x = max(0, (paper_px[0] - grid_w) // 2)
    margin_y = max(0, (paper_px[1] - grid_h) // 2)
    return cols, rows, paper_px, card_px, margin_x, margin_y, gap_px


def back_offset_px(back_offset_mm: Optional[Tuple[float, float]], dpi: int) -> Tuple[int, int]:
    """Back sheet shift (x, y) in px from mm, clamped to +/-10 mm. It compensates the
    printer's duplex registration error: positive x moves the backs right and positive y
    moves them down, as the back page is seen in the PDF."""
    if not back_offset_mm:
        return 0, 0
    out = []
    for v in back_offset_mm[:2]:
        try:
            mm = float(v)
        except (TypeError, ValueError):
            mm = 0.0
        mm = max(-10.0, min(10.0, mm))
        out.append(int(round(mm * dpi / 25.4)))
    while len(out) < 2:
        out.append(0)
    return out[0], out[1]


def _mirror_rect_x(x: int, y: int, w: int, h: int, paper_w: int) -> Tuple[int, int]:
    return (paper_w - x - w, y)


def _apply_individual_card_scale(img: Image.Image, target_w: int, target_h: int, scale: float) -> Image.Image:
    """
    Applies individual per-card scaling within the fixed slot (target_w, target_h).
    - scale > 1.0 zooms in around the center and crops to slot (trims excess black border).
    - scale < 1.0 shrinks card centered on white background.
    """
    try:
        s = float(scale)
    except (TypeError, ValueError):
        s = 1.0
    s = max(0.70, min(1.30, s))

    if abs(s - 1.0) < 0.001:
        return img.resize((target_w, target_h), Image.LANCZOS) if img.size != (target_w, target_h) else img

    sw = max(1, int(round(target_w * s)))
    sh = max(1, int(round(target_h * s)))
    scaled = img.resize((sw, sh), Image.LANCZOS)

    if s > 1.0:
        left = (sw - target_w) // 2
        top = (sh - target_h) // 2
        return scaled.crop((left, top, left + target_w, top + target_h))
    else:
        slot = Image.new("RGB", (target_w, target_h), (255, 255, 255))
        slot.paste(scaled, ((target_w - sw) // 2, (target_h - sh) // 2))
        return slot


def _prepare_back_card_image(img: Image.Image, target_w: int, target_h: int, duplex_flip: bool = True, scale: float = 1.0) -> Image.Image:
    is_landscape_target = target_w > target_h
    is_landscape_img = img.width > img.height
    if is_landscape_target != is_landscape_img:
        angle = 90 if duplex_flip else -90
        img = img.rotate(angle, expand=True)
    elif is_landscape_target and is_landscape_img and duplex_flip:
        img = img.rotate(180, expand=True)
    return _apply_individual_card_scale(img, target_w, target_h, scale)


def generate_base_sheets(
    images: List[Image.Image],
    paper: str,
    landscape: bool,
    dpi: int,
    card_spacing: float = 0.0,
    is_back: bool = False,
    duplex_flip: bool = True,
    card_scales: Optional[Dict[str, float]] = None,
    global_start_index: int = 0,
    back_offset_mm: Optional[Tuple[float, float]] = None,
    bleed_mm: float = 0.0,
    paper_size_mm: Optional[Tuple[float, float]] = None,
    gap_visible: bool = True,
    gap_color: str = "#000000",
    bleed_visible: bool = True,
    bleed_color: str = "#000000",
) -> List[Image.Image]:
    cols, rows, paper_px, card_px, margin_x, margin_y, gap_px = sheet_geometry(
        paper, landscape, dpi, card_spacing, paper_size_mm=paper_size_mm
    )
    paper_w, _ = paper_px
    pitch_x = card_px[0] + gap_px
    pitch_y = card_px[1] + gap_px
    cards_per_sheet = cols * rows
    sheets = []
    scales_map = card_scales or {}
    off_x, off_y = back_offset_px(back_offset_mm, dpi) if is_back else (0, 0)
    try:
        bleed_px = mm_to_px(max(0.0, min(5.0, float(bleed_mm or 0.0))), dpi)
    except (TypeError, ValueError):
        bleed_px = 0
    try:
        gap_rgb = parse_hex(gap_color or "#000000")
    except Exception:
        gap_rgb = (0, 0, 0)
    try:
        bleed_rgb = parse_hex(bleed_color or "#000000")
    except Exception:
        bleed_rgb = (0, 0, 0)

    for sheet_idx in range(0, len(images), cards_per_sheet):
        canvas = Image.new("RGB", paper_px, (255, 255, 255))
        batch = images[sheet_idx : sheet_idx + cards_per_sheet]
        placed: List[Tuple[Image.Image, int, int]] = []
        placed_grid: Dict[Tuple[int, int], Tuple[int, int, int, int]] = {}

        for idx, image in enumerate(batch):
            abs_idx = global_start_index + sheet_idx + idx
            scale = float(scales_map.get(str(abs_idx), scales_map.get(abs_idx, 1.0)))

            row = idx // cols
            col = idx % cols
            x_front = margin_x + col * pitch_x
            y_front = margin_y + row * pitch_y
            w, h = card_px

            if is_back and duplex_flip:
                x, y = _mirror_rect_x(x_front, y_front, w, h, paper_w)
                img_to_paste = _prepare_back_card_image(image, w, h, duplex_flip=True, scale=scale)
            else:
                x, y = x_front, y_front
                img_to_paste = _apply_individual_card_scale(image, w, h, scale)

            px, py = x + off_x, y + off_y
            placed.append((img_to_paste, px, py))
            placed_grid[(row, col)] = (px, py, img_to_paste.width, img_to_paste.height)

        # Outer bleed border: drawn under cards and gap gutters so bleed frames outer edges.
        if bleed_visible and bleed_px > 0:
            draw = ImageDraw.Draw(canvas)
            for img_to_paste, x, y in placed:
                draw.rectangle(
                    [x - bleed_px, y - bleed_px, x + img_to_paste.width + bleed_px - 1, y + img_to_paste.height + bleed_px - 1],
                    fill=bleed_rgb,
                )

        # Paint separation gutters between adjacent cards when card_spacing > 0:
        # when gap_visible is True use gap_rgb; when False paint white so outer bleed
        # never leaks into the interior gaps between cards.
        if gap_px > 0 and placed_grid:
            gutter_fill = gap_rgb if gap_visible else (255, 255, 255)
            draw = ImageDraw.Draw(canvas)
            for (r, c), (x1, y1, w1, h1) in placed_grid.items():
                right_neighbor = placed_grid.get((r, c + 1))
                if right_neighbor is not None:
                    x2, y2, w2, h2 = right_neighbor
                    gx0 = min(x1 + w1, x2 + w2)
                    gx1 = max(x1, x2) - 1
                    gy0 = min(y1, y2)
                    gy1 = max(y1 + h1, y2 + h2) - 1
                    if gx0 <= gx1 and gy0 <= gy1:
                        draw.rectangle([gx0, gy0, gx1, gy1], fill=gutter_fill)

                bottom_neighbor = placed_grid.get((r + 1, c))
                if bottom_neighbor is not None:
                    x2, y2, w2, h2 = bottom_neighbor
                    gx0 = min(x1, x2)
                    gx1 = max(x1 + w1, x2 + w2) - 1
                    gy0 = min(y1 + h1, y2 + h2)
                    gy1 = max(y1, y2) - 1
                    if gx0 <= gx1 and gy0 <= gy1:
                        draw.rectangle([gx0, gy0, gx1, gy1], fill=gutter_fill)

                diag_neighbor = placed_grid.get((r + 1, c + 1))
                if right_neighbor is not None and bottom_neighbor is not None:
                    x_r, _, w_r, _ = right_neighbor
                    _, y_b, _, _ = bottom_neighbor
                    ix0 = min(x1 + w1, x_r + w_r)
                    ix1 = max(x1, x_r) - 1
                    iy0 = y1 + h1
                    iy1 = y_b - 1
                    if ix0 <= ix1 and iy0 <= iy1:
                        draw.rectangle([ix0, iy0, ix1, iy1], fill=gutter_fill)
                elif diag_neighbor is not None and (right_neighbor is not None or bottom_neighbor is not None):
                    x_d, y_d, w_d, _ = diag_neighbor
                    ix0 = min(x1 + w1, x_d + w_d)
                    ix1 = max(x1, x_d) - 1
                    iy0 = y1 + h1
                    iy1 = y_d - 1
                    if ix0 <= ix1 and iy0 <= iy1:
                        draw.rectangle([ix0, iy0, ix1, iy1], fill=gutter_fill)

        for img_to_paste, x, y in placed:
            canvas.paste(img_to_paste, (x, y))
        sheets.append(canvas)
    return sheets


def _draw_duplex_arrow(
    canvas: Image.Image,
    paper: str,
    landscape: bool,
    dpi: int,
    card_spacing: float = 0.0,
    paper_size_mm: Optional[Tuple[float, float]] = None,
) -> None:
    """Front sheet only: small gray arrow in the bottom margin pointing to the top edge.

    Duplex flip is over the TOP border (ImageOps.mirror of the back sheet), so the printed
    front is reinserted flipped upwards; the arrow marks that reinsertion direction.
    Sits outside the card grid so it never covers cards or cut marks.
    """
    cols, rows, paper_px, card_px, margin_x, margin_y, gap_px = sheet_geometry(
        paper, landscape, dpi, card_spacing, paper_size_mm=paper_size_mm
    )
    grid_bottom = margin_y + rows * card_px[1] + (rows - 1) * gap_px
    free_h = paper_px[1] - grid_bottom
    if free_h < 16:
        return
    h = max(8, min(int(free_h * 0.5), mm_to_px(5.0, dpi)))
    w = max(5, int(h * 0.55))
    glyph = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    draw = ImageDraw.Draw(glyph)
    tint = (0, 0, 0, 64)
    draw.polygon([((w - 1) / 2, 0), (0, h // 3), (w - 1, h // 3)], fill=tint)
    draw.rectangle([max(0, (w - 1) // 2 - 1), h // 3, min(w - 1, (w - 1) // 2 + 1), h - 1], fill=tint)
    cx = (margin_x + paper_px[0] - margin_x) // 2
    canvas.paste(glyph, (cx - w // 2, grid_bottom + (free_h - h) // 2), glyph)


def draw_cut_lines_on_canvas(
    canvas: Image.Image,
    paper: str,
    landscape: bool,
    dpi: int,
    cut: str,
    color: str,
    thickness: float,
    mark_len: float,
    card_spacing: float = 0.0,
    is_back: bool = False,
    duplex_flip: bool = True,
    back_offset_mm: Optional[Tuple[float, float]] = None,
    paper_size_mm: Optional[Tuple[float, float]] = None,
) -> Image.Image:
    if not is_back:
        _draw_duplex_arrow(canvas, paper, landscape, dpi, card_spacing, paper_size_mm=paper_size_mm)
    if cut == "none":
        return canvas
    cols, rows, paper_px, card_px, margin_x, margin_y, gap_px = sheet_geometry(
        paper, landscape, dpi, card_spacing, paper_size_mm=paper_size_mm
    )
    mark_px = mm_to_px(mark_len, dpi)
    line_width = pt_to_px(thickness, dpi)
    line_color = parse_hex(color)

    pitch_x = card_px[0] + gap_px
    pitch_y = card_px[1] + gap_px
    grid_w = cols * card_px[0] + (cols - 1) * gap_px
    grid_h = rows * card_px[1] + (rows - 1) * gap_px
    right = margin_x + grid_w
    bottom = margin_y + grid_h

    xs = sorted({margin_x + c * pitch_x for c in range(cols)} | {margin_x + c * pitch_x + card_px[0] for c in range(cols)})
    ys = sorted({margin_y + r * pitch_y for r in range(rows)} | {margin_y + r * pitch_y + card_px[1] for r in range(rows)})

    paper_w, paper_h = paper_px

    def _draw_marks(target_draw: ImageDraw.ImageDraw, fill_color) -> None:
        if cut == "corners":
            for x in xs:
                for y in ys:
                    if y == margin_y:
                        target_draw.line([(x, 0), (x, min(y + mark_px, bottom))], fill=fill_color, width=line_width)
                    elif y == bottom:
                        target_draw.line([(x, max(y - mark_px, margin_y)), (x, paper_h - 1)], fill=fill_color, width=line_width)
                    else:
                        target_draw.line([(x, max(y - mark_px // 2, margin_y)), (x, min(y + mark_px // 2, bottom))], fill=fill_color, width=line_width)
                    if x == margin_x:
                        target_draw.line([(0, y), (min(x + mark_px, right), y)], fill=fill_color, width=line_width)
                    elif x == right:
                        target_draw.line([(max(x - mark_px, margin_x), y), (paper_w - 1, y)], fill=fill_color, width=line_width)
                    else:
                        target_draw.line([(max(x - mark_px // 2, margin_x), y), (min(x + mark_px // 2, right), y)], fill=fill_color, width=line_width)
        else:
            for x in xs:
                target_draw.line([(x, 0), (x, paper_h - 1)], fill=fill_color, width=line_width)
            for y in ys:
                target_draw.line([(0, y), (paper_w - 1, y)], fill=fill_color, width=line_width)

    if not is_back:
        _draw_marks(ImageDraw.Draw(canvas), line_color)
        return canvas

    # Draw cut marks in Front coordinates, mirror pixel-exact when duplex_flip is enabled,
    # then composite shifted by back_offset so Front - mirror(Back) == 0 at every pixel.
    overlay = Image.new("RGBA", paper_px, (0, 0, 0, 0))
    _draw_marks(ImageDraw.Draw(overlay), (*line_color, 255))
    if duplex_flip:
        overlay = ImageOps.mirror(overlay)
    off_x, off_y = back_offset_px(back_offset_mm, dpi)
    canvas.paste(overlay, (off_x, off_y), overlay)
    return canvas


def generate_sheets(
    images: List[Image.Image],
    paper: str,
    landscape: bool,
    dpi: int,
    cut: str,
    color: str,
    thickness: float,
    mark_len: float,
    card_spacing: float = 0.0,
    is_back: bool = False,
    duplex_flip: bool = True,
    card_scales: Optional[Dict[str, float]] = None,
    global_start_index: int = 0,
    back_offset_mm: Optional[Tuple[float, float]] = None,
    bleed_mm: float = 0.0,
    paper_size_mm: Optional[Tuple[float, float]] = None,
    gap_visible: bool = True,
    gap_color: str = "#000000",
    bleed_visible: bool = True,
    bleed_color: str = "#000000",
) -> List[Image.Image]:
    sheets = generate_base_sheets(
        images,
        paper,
        landscape,
        dpi,
        card_spacing=card_spacing,
        is_back=is_back,
        duplex_flip=duplex_flip,
        card_scales=card_scales,
        global_start_index=global_start_index,
        back_offset_mm=back_offset_mm,
        bleed_mm=bleed_mm,
        paper_size_mm=paper_size_mm,
        gap_visible=gap_visible,
        gap_color=gap_color,
        bleed_visible=bleed_visible,
        bleed_color=bleed_color,
    )
    for canvas in sheets:
        draw_cut_lines_on_canvas(
            canvas,
            paper,
            landscape,
            dpi,
            cut,
            color,
            thickness,
            mark_len,
            card_spacing=card_spacing,
            is_back=is_back,
            duplex_flip=duplex_flip,
            back_offset_mm=back_offset_mm,
            paper_size_mm=paper_size_mm,
        )
    return sheets
