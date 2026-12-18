"""Check that canvas_replay draws letter-spaced text runs by spacing glyphs, not stretching them.

Run: .venv/bin/python scripts/letter_spacing_replay_check.py   (prints OK, exit 0)
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "gui"))

from PIL import Image  # noqa: E402

from core.canvas_replay import _font_for, _get_supersample, _scaled_op, replay_canvas_ops  # noqa: E402

FONT = '30px "MPlantinLocal", Georgia, serif'
TEXT = "Indestructible"
LS = 6.0


def ink_bbox(ops):
    canvas = Image.new("RGBA", (1500, 300), (255, 255, 255, 255))
    replay_canvas_ops(canvas, ops, [])
    gray = canvas.convert("L").point(lambda v: 255 if v < 128 else 0)
    return gray.getbbox()


def main() -> int:
    font, _stroke, _size = _font_for(FONT, [])
    natural = font.getlength(TEXT) / float(_get_supersample())
    base = [{"op": "set", "k": "font", "v": FONT}, {"op": "set", "k": "fillStyle", "v": "#000000"}]
    op_a = {"op": "text", "text": TEXT, "x": 20, "y": 100, "width": natural, "font": FONT}
    op_b = dict(op_a, width=natural + LS * len(TEXT), letter_spacing=LS)

    a = ink_bbox(base + [op_a])
    b = ink_bbox(base + [op_b])
    assert a and b, (a, b)
    wa, wb = a[2] - a[0], b[2] - b[0]
    ha, hb = a[3] - a[1], b[3] - b[1]
    assert wb - wa >= 60, f"spaced run not wider enough: {wa} -> {wb}"
    assert abs(hb - ha) <= 2, f"height changed: {ha} -> {hb}"

    # Narrow spacing (negative) must not mirror or vanish.
    op_c = dict(op_a, width=natural - 2.0 * len(TEXT), letter_spacing=-2.0)
    c = ink_bbox(base + [op_c])
    assert c and (c[2] - c[0]) < wa, f"negative spacing not narrower: {wa} -> {c}"

    scaled = _scaled_op(op_b, 2.0)
    assert scaled.get("letter_spacing") == 12.0, scaled.get("letter_spacing")
    assert _scaled_op(op_a, 2.0).get("letter_spacing") is None

    # Per-glyph check: with spacing, the gap between two letters grows by ~LS px and the glyphs
    # themselves do not get wider (a stretched run would widen each glyph).
    pair = {"op": "text", "text": "II", "x": 20, "y": 100, "font": FONT}
    nat_pair = font.getlength("II") / float(_get_supersample())
    p0 = ink_bbox(base + [dict(pair, width=nat_pair)])
    p1 = ink_bbox(base + [dict(pair, width=nat_pair + 2 * 20.0, letter_spacing=20.0)])
    i_only = ink_bbox(base + [dict(pair, text="I", width=font.getlength("I") / _get_supersample())])
    glyph_w = i_only[2] - i_only[0]
    assert (p1[2] - p1[0]) - (p0[2] - p0[0]) >= 17, f"gap did not grow: {p0} -> {p1}"
    # Column profile: count ink columns; spacing keeps total ink width ~2 glyphs.
    canvas = Image.new("RGBA", (1500, 300), (255, 255, 255, 255))
    replay_canvas_ops(canvas, base + [dict(pair, width=nat_pair + 2 * 20.0, letter_spacing=20.0)], [])
    g = canvas.convert("L")
    cols = sum(1 for x in range(p1[0], p1[2]) if any(g.getpixel((x, y)) < 128 for y in range(p1[1], p1[3])))
    assert cols <= 2 * glyph_w + 3, f"glyphs were stretched: {cols} ink columns vs glyph {glyph_w}"

    print("OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
