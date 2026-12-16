import base64
import io
import os
import re
import time
import urllib.parse
from typing import Any, Dict, List, Optional, Tuple

import httpx
from fastapi import APIRouter, Body, HTTPException
from PIL import Image

from core.card_layouts import load_frame_layouts
from core.secret_store import (
    delete_gemini_api_key,
    get_gemini_api_key_status,
    load_gemini_api_key,
    save_gemini_api_key,
)
from core.workspace import (
    ensure_workspace_subdirs,
    load_project_from_dir,
    resolve_project_path,
    save_project_state,
)
from utils.text import safe_card_filename

router = APIRouter(prefix="/api/ai-art")

GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta"
GENERATED_ART_SUBDIR = "generated_art"
_VALID_MODEL_RE = re.compile(r"^[a-zA-Z0-9._-]+$")
_VALID_ASPECT_RATIOS = {"1:1", "4:3", "3:4", "16:9", "9:16"}

DEFAULT_GEMINI_IMAGE_MODELS = [
    {
        "id": "gemini-2.5-flash-image",
        "label": "Gemini 2.5 Flash Image (Fast & Multimodal Reference Support)",
    },
    {
        "id": "gemini-3.1-flash-image-preview",
        "label": "Gemini 3.1 Flash Image Preview (Latest Flash Image)",
    },
    {
        "id": "gemini-3-pro-image-preview",
        "label": "Gemini 3 Pro Image Preview (High-Detail Pro Illustration)",
    },
]

MTG_ART_PRESETS: List[Dict[str, str]] = [
    {
        "id": "modern_mtg",
        "name": "Modern Magic Key Art (Contemporary Default)",
        "era": "Modern Era",
        "preview_url": "/static/images/style_previews/modern_mtg.jpg",
        "sample_card": "Archangel Elspeth (March of the Machine)",
        "style_prompt": (
            "Contemporary Magic: The Gathering fantasy card illustration, masterful painterly digital oil style, "
            "cinematic rim lighting, rich atmospheric depth, crisp focal composition, intricate worldbuilding textures."
        ),
    },
    {
        "id": "alpha_90s",
        "name": "Classic 90s Old-School (Alpha / Mirage / Urza's Saga)",
        "era": "1993–1999",
        "preview_url": "/static/images/style_previews/alpha_90s.jpg",
        "sample_card": "Shivan Dragon (Unlimited / 90s Classic)",
        "style_prompt": (
            "1990s classic old-school Magic: The Gathering traditional oil and gouache painting on canvas, "
            "visible expressive brushwork, earthy pigments, mythic vintage tabletop fantasy aesthetic in the spirit of Alpha, Mirage, and Urza's Saga."
        ),
    },
    {
        "id": "innistrad",
        "name": "Gothic Horror (Innistrad / Crimson Vow)",
        "era": "Innistrad",
        "preview_url": "/static/images/style_previews/innistrad.jpg",
        "sample_card": "Liliana of the Veil (Innistrad)",
        "style_prompt": (
            "Innistrad gothic horror fantasy illustration, dramatic chiaroscuro candlelight and cold moonlight, "
            "brooding Victorian-gothic architecture, creeping fog, dark romanticism, ominous painterly realism."
        ),
    },
    {
        "id": "kamigawa_neon",
        "name": "Cyberpunk Shrine Fantasy (Kamigawa: Neon Dynasty)",
        "era": "Kamigawa",
        "preview_url": "/static/images/style_previews/kamigawa_neon.jpg",
        "sample_card": "Kaito Shizuki (Kamigawa: Neon Dynasty)",
        "style_prompt": (
            "Kamigawa: Neon Dynasty futuristic cyberpunk Japanese fantasy illustration, glowing magenta, jade, and cyan neon reflections, "
            "holographic spirit magic intertwined with ancient torii shrines and cybernetic craftsmanship."
        ),
    },
    {
        "id": "phyrexia",
        "name": "Biomechanical Horror (Phyrexia: All Will Be One)",
        "era": "New Phyrexia",
        "preview_url": "/static/images/style_previews/phyrexia.jpg",
        "sample_card": "Elesh Norn, Mother of Machines (ONE)",
        "style_prompt": (
            "New Phyrexia biomechanical dark fantasy illustration, gleaming white porcelain plating over dark metallic sinew and glistening ichor, "
            "crimson glowing accents, monumental cathedral-like alien geometry."
        ),
    },
    {
        "id": "eldraine",
        "name": "High Storybook Fairy Tale (Throne / Wilds of Eldraine)",
        "era": "Eldraine",
        "preview_url": "/static/images/style_previews/eldraine.jpg",
        "sample_card": "The Great Henge (Throne of Eldraine)",
        "style_prompt": (
            "Eldraine Arthurian fairy-tale fantasy illustration, enchanted woodland glow, rich golden-hour warmth, "
            "ornate medieval chivalry blended with whimsical dark folklore painting."
        ),
    },
    {
        "id": "bloomburrow",
        "name": "Woodland Animal Adventurers (Bloomburrow)",
        "era": "Bloomburrow",
        "preview_url": "/static/images/style_previews/bloomburrow.jpg",
        "sample_card": "Mabel, Heir to Cragflame (Bloomburrow)",
        "style_prompt": (
            "Bloomburrow whimsical woodland animal fantasy illustration, courageous anthropomorphic forest critters at miniature scale "
            "amid towering wildflowers, mossy roots, acorns, and warm dappled autumn sunlight."
        ),
    },
    {
        "id": "new_capenna",
        "name": "1920s Art Deco Fantasy Noir (Streets of New Capenna)",
        "era": "New Capenna",
        "preview_url": "/static/images/style_previews/new_capenna.jpg",
        "sample_card": "Jetmir's Garden (Streets of New Capenna)",
        "style_prompt": (
            "Streets of New Capenna Roaring Twenties Art Deco fantasy noir illustration, polished brass geometric filigree, "
            "opulent stained glass, smoky twilight metropolis shadows, glamorous arcane crime-family aesthetic."
        ),
    },
    {
        "id": "ixalan",
        "name": "Mesoamerican Sun Empire (The Lost Caverns of Ixalan)",
        "era": "Ixalan",
        "preview_url": "/static/images/style_previews/ixalan.jpg",
        "sample_card": "Gishath, Sun's Avatar (Ixalan)",
        "style_prompt": (
            "Ixalan lush Mesoamerican fantasy illustration, vibrant tropical jungle canopy and glowing subterranean caverns, "
            "carved gold and turquoise jade temples, dramatic shafts of sunlight, colourful feathers and ancient grandeur."
        ),
    },
    {
        "id": "outlaws_otj",
        "name": "Arcane Wild West Frontier (Outlaws of Thunder Junction)",
        "era": "Thunder Junction",
        "preview_url": "/static/images/style_previews/outlaws_otj.jpg",
        "sample_card": "Annie Joins Up (Outlaws of Thunder Junction)",
        "style_prompt": (
            "Outlaws of Thunder Junction arcane Weird West fantasy illustration, red desert mesas, dusty frontier atmosphere, "
            "crackling spell-infused outlaw gear, dramatic sunset silhouette and cinematic grit."
        ),
    },
    {
        "id": "duskmourn",
        "name": "80s Paranormal Nightmare (Duskmourn: House of Horror)",
        "era": "Duskmourn",
        "preview_url": "/static/images/style_previews/duskmourn.jpg",
        "sample_card": "Valgavoth's Lair (Duskmourn)",
        "style_prompt": (
            "Duskmourn 1980s retro paranormal horror fantasy illustration, surreal endless haunted manor hallways, "
            "eerie analog phosphor and flashlight beams cutting through shadow, unsettling supernatural tension."
        ),
    },
    {
        "id": "kaladesh",
        "name": "Aether Filigree Invention (Kaladesh)",
        "era": "Kaladesh",
        "preview_url": "/static/images/style_previews/kaladesh.jpg",
        "sample_card": "Aetherflux Reservoir (Kaladesh)",
        "style_prompt": (
            "Kaladesh radiant aetherpunk fantasy illustration, flowing ribbons of luminous blue aether in the sky, "
            "graceful swirling brass and copper filigree clockwork inventions, vibrant optimistic colour palette."
        ),
    },
    {
        "id": "lotr_middle_earth",
        "name": "Classical Epic High Fantasy (Tales of Middle-earth)",
        "era": "Universes Beyond",
        "preview_url": "/static/images/style_previews/lotr_middle_earth.jpg",
        "sample_card": "The Shire (Tales of Middle-earth)",
        "style_prompt": (
            "Classical epic high-fantasy oil painting, sweeping mythic scenery, noble dramatic composition, "
            "fine academic brushwork, timeless literary fantasy atmosphere."
        ),
    },
    {
        "id": "ukiyo_e",
        "name": "Japanese Ukiyo-e Mystical Archive (Strixhaven / Kamigawa Showcase)",
        "era": "Showcase",
        "preview_url": "/static/images/style_previews/ukiyo_e.jpg",
        "sample_card": "Ukiyo-e Full-Art Showcase (Kamigawa)",
        "style_prompt": (
            "Traditional Japanese ukiyo-e woodblock print and sumi-e ink showcase illustration on textured handmade washi paper, "
            "dynamic flowing ink contours, mineral pigments, stylized clouds and gold-leaf accents."
        ),
    },
    {
        "id": "stained_glass",
        "name": "Dominaria Stained-Glass Showcase",
        "era": "Showcase",
        "preview_url": "/static/images/style_previews/stained_glass.jpg",
        "sample_card": "Ajani, Sleeper Agent (DMU Stained Glass)",
        "style_prompt": (
            "Ornate gothic stained-glass window showcase illustration, bold black leading lines separating luminous jewel-toned "
            "translucent glass mosaic pieces backlit by radiant light."
        ),
    },
    {
        "id": "custom",
        "name": "Custom Prompt (100% Free User Style)",
        "era": "Custom",
        "preview_url": "",
        "sample_card": "Free-form custom user prompt",
        "style_prompt": "",
    },
]

DEFAULT_PROMPT_TEMPLATE = (
    "{style_prompt}\n"
    "Subject: Illustrate the Magic: The Gathering card \"{name}\" ({type_line}).\n"
    "Card concept & abilities for visual inspiration: {oracle_text}"
)


def _generated_art_dir(root_dir: str) -> str:
    if not root_dir or not os.path.isdir(root_dir):
        raise HTTPException(status_code=400, detail="Select or create an active project on Home first.")
    ensure_workspace_subdirs(root_dir)
    out_dir = os.path.join(os.path.abspath(root_dir), GENERATED_ART_SUBDIR)
    os.makedirs(out_dir, exist_ok=True)
    return out_dir


def _find_existing_generated_art(gen_dir: str, stem: str) -> Optional[str]:
    if not stem or not os.path.isdir(gen_dir):
        return None
    for ext in (".png", ".jpg", ".jpeg", ".webp"):
        cand = os.path.join(gen_dir, f"{stem}{ext}")
        if os.path.isfile(cand):
            return cand
    return None


def _next_versioned_art_path(gen_dir: str, stem: str) -> str:
    idx = 2
    while True:
        cand = os.path.join(gen_dir, f"{stem}_{idx}.png")
        if not os.path.exists(cand):
            return cand
        idx += 1


def _art_preview_url(root_dir: str, rel_path: str, mtime: int) -> str:
    q_root = urllib.parse.quote(os.path.abspath(root_dir))
    q_rel = urllib.parse.quote(rel_path.replace("\\", "/"))
    return f"/api/card-builder/art-file?root_dir={q_root}&rel={q_rel}&v={mtime}"


def _prepare_reference_image(raw_ref: str, root_dir: Optional[str] = None) -> Optional[Tuple[str, str]]:
    """Convert a data URL or project-relative image path into (mime_type, base64_str) resized <=1536px."""
    s = str(raw_ref or "").strip()
    if not s:
        return None
    raw_bytes: Optional[bytes] = None
    if s.startswith("data:image/"):
        _, _, b64_part = s.partition(",")
        if not b64_part:
            return None
        try:
            raw_bytes = base64.b64decode(b64_part)
        except Exception:
            return None
    elif root_dir:
        local_path = resolve_project_path(root_dir, s)
        if local_path and os.path.isfile(local_path):
            with open(local_path, "rb") as f:
                raw_bytes = f.read()

    if not raw_bytes:
        return None

    with Image.open(io.BytesIO(raw_bytes)) as im:
        rgb = im.convert("RGB")
        if max(rgb.size) > 1536:
            rgb.thumbnail((1536, 1536), Image.LANCZOS)
        buf = io.BytesIO()
        rgb.save(buf, format="JPEG", quality=90)
        encoded = base64.b64encode(buf.getvalue()).decode("ascii")
        return ("image/jpeg", encoded)


def _extract_image_bytes_from_gemini_response(data: Dict[str, Any]) -> Tuple[Optional[bytes], str]:
    """Extract raw image bytes and any accompanying text from Gemini generateContent or Imagen predict JSON."""
    notes: List[str] = []
    # 1. Native Gemini generateContent candidates
    for cand in data.get("candidates") or []:
        if not isinstance(cand, dict):
            continue
        content = cand.get("content") or {}
        for part in content.get("parts") or []:
            if not isinstance(part, dict):
                continue
            inline = part.get("inlineData") or part.get("inline_data")
            if isinstance(inline, dict) and inline.get("data"):
                try:
                    return base64.b64decode(inline["data"]), " ".join(notes).strip()
                except Exception:
                    continue
            if isinstance(part.get("text"), str) and part["text"].strip():
                notes.append(part["text"].strip())
        finish_reason = cand.get("finishReason") or cand.get("finish_reason")
        if finish_reason and finish_reason != "STOP":
            notes.append(f"(finishReason: {finish_reason})")

    # 2. Imagen :predict predictions fallback
    for pred in data.get("predictions") or []:
        if isinstance(pred, dict) and pred.get("bytesBase64Encoded"):
            try:
                return base64.b64decode(pred["bytesBase64Encoded"]), ""
            except Exception:
                continue

    prompt_fb = data.get("promptFeedback") or data.get("prompt_feedback") or {}
    if prompt_fb.get("blockReason"):
        notes.append(f"(blockReason: {prompt_fb['blockReason']})")
    return None, " ".join(notes).strip()


def _sanitize_gemini_error(resp: httpx.Response) -> str:
    try:
        err_json = resp.json()
        msg = (err_json.get("error") or {}).get("message")
        if msg:
            return str(msg)
    except Exception:
        pass
    return f"Gemini API HTTP {resp.status_code}"


def _canonical_ui_art_layout(style_name: str) -> Dict[str, Any]:
    """Return canonical 750x1050 layout.art bounds for a Card Builder frame style (no stretch)."""
    try:
        fl = load_frame_layouts()
        tpls = fl.get("templates") if isinstance(fl, dict) else {}
        entry = (tpls or {}).get(style_name) or (tpls or {}).get("M15Regular") or {}
        art = entry.get("art") or entry.get("art_bounds") or {}
        if art and art.get("width") and art.get("height"):
            return {
                "x": int(round(float(art.get("x") or 0) / 2.0)),
                "y": int(round(float(art.get("y") or 0) / 2.0)),
                "w": int(round(float(art.get("width") or 1271) / 2.0)),
                "h": int(round(float(art.get("height") or 930) / 2.0)),
                "scale": 1.0,
                "offset_x": 0,
                "offset_y": 0,
            }
    except Exception:
        pass
    if style_name == "M15Extended":
        return {"x": 0, "y": 88, "w": 750, "h": 571, "scale": 1.0, "offset_x": 0, "offset_y": 0}
    if style_name == "M15Borderless":
        return {"x": 0, "y": 0, "w": 750, "h": 969, "scale": 1.0, "offset_x": 0, "offset_y": 0}
    return {"x": 58, "y": 119, "w": 636, "h": 465, "scale": 1.0, "offset_x": 0, "offset_y": 0}


def _apply_generated_art_to_workspace(root_dir: str, mappings: List[Dict[str, str]]) -> int:
    """Update art_crop_url and reset layout.art to the active frame's canonical bounds."""
    if not mappings or not root_dir or not os.path.isdir(root_dir):
        return 0
    state = load_project_from_dir(root_dir)
    cards = (state.get("card_builder") or {}).get("cards") or []
    if not cards:
        return 0

    by_id: Dict[str, str] = {}
    by_name: Dict[str, str] = {}
    for item in mappings:
        rel = str(item.get("rel_path") or "").strip().replace("\\", "/")
        if not rel:
            continue
        cid = str(item.get("card_id") or item.get("id") or "").strip()
        cname = str(item.get("name") or "").strip().lower()
        if cid:
            by_id[cid] = rel
        if cname:
            by_name[cname] = rel

    updated = 0
    for card in cards:
        if not isinstance(card, dict):
            continue
        cid = str(card.get("id") or card.get("project_id") or "").strip()
        cname = str(card.get("name") or "").strip().lower()
        rel = by_id.get(cid) or by_name.get(cname)
        if not rel:
            continue

        faces_ui = card.get("faces_ui")
        f0 = faces_ui.get("0") if isinstance(faces_ui, dict) and isinstance(faces_ui.get("0"), dict) else None
        style = (
            (card.get("frame_components") or {}).get("style")
            or ((f0.get("frame_components") or {}).get("style") if f0 else None)
            or (f0.get("template") if f0 else None)
            or "M15Regular"
        )
        fit_art = _canonical_ui_art_layout(str(style))

        card["custom_art_data"] = ""
        card["art_crop_url"] = rel
        card["art_source_url"] = rel
        if not isinstance(card.get("layout"), dict):
            card["layout"] = {}
        card["layout"]["art"] = dict(fit_art)

        if f0 is not None:
            f0["custom_art_data"] = ""
            f0["art_crop_url"] = rel
            if not isinstance(f0.get("layout"), dict):
                f0["layout"] = {}
            f0["layout"]["art"] = dict(fit_art)
        updated += 1

    if updated > 0:
        save_project_state(root_dir, state)
    return updated


@router.get("/key-status")
async def api_ai_art_key_status():
    return get_gemini_api_key_status()


@router.post("/key")
async def api_ai_art_save_key(payload: Dict[str, Any] = Body(...)):
    raw_key = str(payload.get("api_key") or "").strip()
    if not raw_key:
        raise HTTPException(status_code=400, detail="Please enter a valid Gemini API key.")
    try:
        info = save_gemini_api_key(raw_key)
        return {"status": "ok", **info}
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Could not save API key securely: {exc}")


@router.delete("/key")
async def api_ai_art_delete_key():
    delete_gemini_api_key()
    return {"status": "ok", "configured": False, "masked": ""}


@router.post("/test-key")
async def api_ai_art_test_key(payload: Dict[str, Any] = Body(default={})):
    candidate = str(payload.get("api_key") or "").strip() or load_gemini_api_key()
    if not candidate:
        raise HTTPException(status_code=401, detail="No Gemini API key configured.")
    try:
        async with httpx.AsyncClient(timeout=15.0) as client:
            resp = await client.get(
                f"{GEMINI_API_BASE}/models",
                headers={"x-goog-api-key": candidate, "Accept": "application/json"},
                params={"pageSize": 100},
            )
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail=f"Network error contacting Gemini API: {exc.__class__.__name__}")

    if resp.status_code != 200:
        raise HTTPException(status_code=resp.status_code if resp.status_code in (400, 401, 403) else 502, detail=_sanitize_gemini_error(resp))

    body = resp.json()
    image_models = []
    for m in body.get("models") or []:
        raw_name = str(m.get("name") or "")
        short_id = raw_name.split("/")[-1]
        if "image" in short_id.lower() or "imagen" in short_id.lower():
            methods = m.get("supportedGenerationMethods") or []
            if "generateContent" in methods or "predict" in methods:
                image_models.append({
                    "id": short_id,
                    "label": m.get("displayName") or short_id,
                })
    return {
        "status": "ok",
        "valid": True,
        "image_models": image_models or DEFAULT_GEMINI_IMAGE_MODELS,
    }


@router.get("/presets")
async def api_ai_art_presets():
    return {
        "presets": MTG_ART_PRESETS,
        "models": DEFAULT_GEMINI_IMAGE_MODELS,
        "default_prompt_template": DEFAULT_PROMPT_TEMPLATE,
    }


@router.post("/check-existing")
async def api_ai_art_check_existing(payload: Dict[str, Any] = Body(...)):
    root_dir = str(payload.get("root_dir") or "").strip()
    cards = payload.get("cards") or []
    if not root_dir or not os.path.isdir(root_dir):
        return {"results": {}, "existing_count": 0, "generated_dir": ""}

    gen_dir = _generated_art_dir(root_dir)
    results: Dict[str, Any] = {}
    existing_count = 0

    for idx, c in enumerate(cards):
        if not isinstance(c, dict):
            continue
        cid = str(c.get("id") or f"idx_{idx}")
        name = str(c.get("name") or cid).strip()
        stem = safe_card_filename(name) or safe_card_filename(cid) or f"card_{idx}"
        found = _find_existing_generated_art(gen_dir, stem)
        if found:
            existing_count += 1
            rel_path = f"{GENERATED_ART_SUBDIR}/{os.path.basename(found)}"
            mtime = int(os.path.getmtime(found))
            results[cid] = {
                "exists": True,
                "stem": stem,
                "rel_path": rel_path,
                "mtime": mtime,
                "preview_url": _art_preview_url(root_dir, rel_path, mtime),
            }
        else:
            results[cid] = {
                "exists": False,
                "stem": stem,
                "rel_path": f"{GENERATED_ART_SUBDIR}/{stem}.png",
                "mtime": 0,
                "preview_url": "",
            }

    return {
        "results": results,
        "existing_count": existing_count,
        "generated_dir": gen_dir,
    }


@router.post("/generate-one")
async def api_ai_art_generate_one(payload: Dict[str, Any] = Body(...)):
    api_key = load_gemini_api_key()
    if not api_key:
        raise HTTPException(status_code=401, detail="Gemini API key is not configured. Save your API key first.")

    root_dir = str(payload.get("root_dir") or "").strip()
    gen_dir = _generated_art_dir(root_dir)

    card = payload.get("card") if isinstance(payload.get("card"), dict) else {}
    cid = str(card.get("id") or "").strip()
    card_name = str(card.get("name") or cid or "card").strip()
    stem = safe_card_filename(card_name) or "card"

    existing_mode = str(payload.get("existing_mode") or "overwrite").strip().lower()
    existing_file = _find_existing_generated_art(gen_dir, stem)
    if existing_file and existing_mode == "skip":
        rel_path = f"{GENERATED_ART_SUBDIR}/{os.path.basename(existing_file)}"
        mtime = int(os.path.getmtime(existing_file))
        return {
            "status": "skipped",
            "card_id": cid,
            "name": card_name,
            "rel_path": rel_path,
            "preview_url": _art_preview_url(root_dir, rel_path, mtime),
        }

    model = str(payload.get("model") or "gemini-2.5-flash-image").strip()
    if not _VALID_MODEL_RE.match(model):
        raise HTTPException(status_code=400, detail="Invalid Gemini model identifier.")

    prompt = str(payload.get("prompt") or "").strip()
    if not prompt:
        raise HTTPException(status_code=400, detail="Generation prompt cannot be empty.")

    exclude_frames = bool(payload.get("exclude_card_frame", True))
    aspect_ratio = str(payload.get("aspect_ratio") or "4:3").strip()
    if aspect_ratio not in _VALID_ASPECT_RATIOS:
        aspect_ratio = "4:3"

    raw_refs = payload.get("reference_images") if isinstance(payload.get("reference_images"), list) else []
    reference_note = str(payload.get("reference_note") or "").strip()
    prepared_refs: List[Tuple[str, str]] = []
    for raw_r in raw_refs[:4]:
        prep = _prepare_reference_image(raw_r, root_dir=root_dir)
        if prep is not None:
            prepared_refs.append(prep)

    prompt_sections = [prompt]
    if prepared_refs:
        if reference_note:
            prompt_sections.append(f"Reference image guidance: {reference_note}")
        else:
            prompt_sections.append(
                "Use the attached reference image(s) as direct visual inspiration for the main character's likeness, "
                "features, costume cues, or composition while integrating them naturally into the chosen fantasy art style."
            )
    if exclude_frames:
        prompt_sections.append(
            "IMPORTANT: Generate ONLY the standalone full-bleed illustration artwork. "
            "Do NOT draw any trading card frame, border, title bar, text box, mana symbols, typography, watermarks, or signatures."
        )
    final_prompt = "\n\n".join(prompt_sections)

    headers = {
        "x-goog-api-key": api_key,
        "Content-Type": "application/json",
        "Accept": "application/json",
    }

    is_imagen_predict = model.lower().startswith("imagen-")
    try:
        async with httpx.AsyncClient(timeout=90.0) as client:
            if is_imagen_predict:
                if prepared_refs:
                    raise HTTPException(
                        status_code=400,
                        detail=f"Model '{model}' does not accept reference photos via :predict. Choose a Gemini Flash/Pro Image model instead.",
                    )
                url = f"{GEMINI_API_BASE}/models/{model}:predict"
                req_body = {
                    "instances": [{"prompt": final_prompt}],
                    "parameters": {"sampleCount": 1, "aspectRatio": aspect_ratio},
                }
                resp = await client.post(url, headers=headers, json=req_body)
            else:
                url = f"{GEMINI_API_BASE}/models/{model}:generateContent"
                parts: List[Dict[str, Any]] = [
                    {"inlineData": {"mimeType": mime, "data": b64}}
                    for mime, b64 in prepared_refs
                ]
                parts.append({"text": final_prompt})
                req_body = {
                    "contents": [{"parts": parts}],
                    "generationConfig": {
                        "responseModalities": ["TEXT", "IMAGE"],
                        "imageConfig": {"aspectRatio": aspect_ratio},
                    },
                }
                resp = await client.post(url, headers=headers, json=req_body)
                if resp.status_code == 400:
                    err_txt = resp.text.lower()
                    if "imageconfig" in err_txt or "aspectratio" in err_txt or "unknown name" in err_txt:
                        fallback_body = {
                            "contents": [{"parts": parts}],
                            "generationConfig": {"responseModalities": ["TEXT", "IMAGE"]},
                        }
                        resp = await client.post(url, headers=headers, json=fallback_body)
    except HTTPException:
        raise
    except httpx.TimeoutException:
        raise HTTPException(status_code=504, detail="Gemini API timed out while generating artwork.")
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail=f"Network error contacting Gemini API: {exc.__class__.__name__}")

    if resp.status_code != 200:
        raise HTTPException(
            status_code=resp.status_code if resp.status_code in (400, 401, 403, 429) else 502,
            detail=_sanitize_gemini_error(resp),
        )

    img_bytes, model_note = _extract_image_bytes_from_gemini_response(resp.json())
    if not img_bytes:
        detail = "Gemini did not return an image for this prompt"
        if model_note:
            detail += f": {model_note}"
        raise HTTPException(status_code=422, detail=detail)

    if existing_file and existing_mode == "version":
        out_path = _next_versioned_art_path(gen_dir, stem)
    else:
        out_path = os.path.join(gen_dir, f"{stem}.png")

    with Image.open(io.BytesIO(img_bytes)) as gen_im:
        gen_im.save(out_path, format="PNG")

    rel_path = f"{GENERATED_ART_SUBDIR}/{os.path.basename(out_path)}"
    mtime = int(time.time())
    applied_count = 0
    if bool(payload.get("apply_to_card_builder", True)):
        applied_count = _apply_generated_art_to_workspace(
            root_dir,
            [{"card_id": cid, "name": card_name, "rel_path": rel_path}],
        )

    return {
        "status": "ok",
        "card_id": cid,
        "name": card_name,
        "saved_path": out_path,
        "rel_path": rel_path,
        "preview_url": _art_preview_url(root_dir, rel_path, mtime),
        "applied_to_card_builder": applied_count > 0,
    }


@router.post("/apply-to-card-builder")
async def api_ai_art_apply_to_card_builder(payload: Dict[str, Any] = Body(...)):
    root_dir = str(payload.get("root_dir") or "").strip()
    items = payload.get("items") if isinstance(payload.get("items"), list) else []
    if not root_dir or not os.path.isdir(root_dir):
        raise HTTPException(status_code=400, detail="Invalid active project directory.")
    updated = _apply_generated_art_to_workspace(root_dir, items)
    return {"status": "ok", "updated_count": updated}
