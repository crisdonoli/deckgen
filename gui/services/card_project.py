import datetime
import hashlib
import json
import os
import re
import threading
import time
import urllib.parse
import uuid

import httpx

from config import CARD_SCRYFALL_CACHE_DIR, DATA_DIR, WORKSPACES_DIR
from core.asset_paths import frame_url
from core.card_layouts import get_template_layout
from core.frame_resolver import _infer_template_name, build_recipe
from core.workspace import atomic_write_json, ensure_workspace_subdirs, load_project_from_dir, save_project_state

CACHE_DIR = CARD_SCRYFALL_CACHE_DIR
CARD_JSON_CACHE_DIR = os.path.join(CACHE_DIR, "cards_json")
PROJECTS_DIR = WORKSPACES_DIR
USER_AGENT = "DeckGenStudio/2.0 (https://github.com/cridonoso/deckgen)"
_TIMEOUT = 20.0
_MIN_INTERVAL = 0.14
_MAX_429_RETRIES = 4
_RATE_LOCK = threading.Lock()
_LAST_SCRYFALL_TS = 0.0
_COOLDOWN_UNTIL = 0.0
_HTTP_CLIENT: httpx.Client | None = None
_CLIENT_LOCK = threading.Lock()
_MISSING_SET_SYMBOLS: set[str] = set()
_SCRYFALL_ID_RE = re.compile(r"[0-9a-fA-F-]{36}")
_CARD_URL_RE = re.compile(r"scryfall\.com/(?:card|cards)/([^/]+)/([^/?#]+)")

_BASIC_LAND_ALIASES = {
    # Plains
    "plain": "Plains",
    "plains": "Plains",
    "basic plain": "Plains",
    "basic plains": "Plains",
    "basic land plain": "Plains",
    "basic land plains": "Plains",
    "llanura": "Plains",
    "llanuras": "Plains",
    "llanura basica": "Plains",
    "llanuras basicas": "Plains",
    # Island
    "island": "Island",
    "islands": "Island",
    "basic island": "Island",
    "basic islands": "Island",
    "basic land island": "Island",
    "basic land islands": "Island",
    "isla": "Island",
    "islas": "Island",
    "isla basica": "Island",
    "islas basicas": "Island",
    # Swamp (including common "swap"/"swaps" typo)
    "swamp": "Swamp",
    "swamps": "Swamp",
    "swap": "Swamp",
    "swaps": "Swamp",
    "basic swamp": "Swamp",
    "basic swamps": "Swamp",
    "basic land swamp": "Swamp",
    "basic land swamps": "Swamp",
    "pantano": "Swamp",
    "pantanos": "Swamp",
    "pantano basico": "Swamp",
    "pantanos basicos": "Swamp",
    # Mountain
    "mountain": "Mountain",
    "mountains": "Mountain",
    "basic mountain": "Mountain",
    "basic mountains": "Mountain",
    "basic land mountain": "Mountain",
    "basic land mountains": "Mountain",
    "montana": "Mountain",
    "montanas": "Mountain",
    "montaña": "Mountain",
    "montañas": "Mountain",
    "montana basica": "Mountain",
    "montanas basicas": "Mountain",
    "montaña basica": "Mountain",
    "montañas basicas": "Mountain",
    # Forest
    "forest": "Forest",
    "forests": "Forest",
    "basic forest": "Forest",
    "basic forests": "Forest",
    "basic land forest": "Forest",
    "basic land forests": "Forest",
    "bosque": "Forest",
    "bosques": "Forest",
    "bosque basico": "Forest",
    "bosques basicos": "Forest",
    # Wastes
    "waste": "Wastes",
    "wastes": "Wastes",
    "basic waste": "Wastes",
    "basic wastes": "Wastes",
    "basic land waste": "Wastes",
    "basic land wastes": "Wastes",
    "yermo": "Wastes",
    "yermos": "Wastes",
    # Snow-Covered Basic Lands
    "snow covered plain": "Snow-Covered Plains",
    "snow covered plains": "Snow-Covered Plains",
    "snow plain": "Snow-Covered Plains",
    "snow plains": "Snow-Covered Plains",
    "llanura nevada": "Snow-Covered Plains",
    "llanuras nevadas": "Snow-Covered Plains",
    "snow covered island": "Snow-Covered Island",
    "snow covered islands": "Snow-Covered Island",
    "snow island": "Snow-Covered Island",
    "snow islands": "Snow-Covered Island",
    "isla nevada": "Snow-Covered Island",
    "islas nevadas": "Snow-Covered Island",
    "snow covered swamp": "Snow-Covered Swamp",
    "snow covered swamps": "Snow-Covered Swamp",
    "snow covered swap": "Snow-Covered Swamp",
    "snow covered swaps": "Snow-Covered Swamp",
    "snow swamp": "Snow-Covered Swamp",
    "snow swamps": "Snow-Covered Swamp",
    "pantano nevado": "Snow-Covered Swamp",
    "pantanos nevados": "Snow-Covered Swamp",
    "snow covered mountain": "Snow-Covered Mountain",
    "snow covered mountains": "Snow-Covered Mountain",
    "snow mountain": "Snow-Covered Mountain",
    "snow mountains": "Snow-Covered Mountain",
    "montana nevada": "Snow-Covered Mountain",
    "montanas nevadas": "Snow-Covered Mountain",
    "montaña nevada": "Snow-Covered Mountain",
    "montañas nevadas": "Snow-Covered Mountain",
    "snow covered forest": "Snow-Covered Forest",
    "snow covered forests": "Snow-Covered Forest",
    "snow forest": "Snow-Covered Forest",
    "snow forests": "Snow-Covered Forest",
    "bosque nevado": "Snow-Covered Forest",
    "bosques nevados": "Snow-Covered Forest",
    "snow covered waste": "Snow-Covered Wastes",
    "snow covered wastes": "Snow-Covered Wastes",
    "snow waste": "Snow-Covered Wastes",
    "snow wastes": "Snow-Covered Wastes",
    "yermo nevado": "Snow-Covered Wastes",
    "yermos nevados": "Snow-Covered Wastes",
}


def normalize_basic_land_name(raw_name: str | None) -> str | None:
    if not raw_name:
        return None
    cleaned = re.sub(r"[-_—]+", " ", str(raw_name).strip().lower())
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return _BASIC_LAND_ALIASES.get(cleaned)


def _get_http_client() -> httpx.Client:
    global _HTTP_CLIENT
    with _CLIENT_LOCK:
        if _HTTP_CLIENT is None or _HTTP_CLIENT.is_closed:
            _HTTP_CLIENT = httpx.Client(
                timeout=_TIMEOUT,
                follow_redirects=True,
                transport=httpx.HTTPTransport(local_address="0.0.0.0", retries=2),
            )
        return _HTTP_CLIENT


def _throttle_scryfall() -> None:
    global _LAST_SCRYFALL_TS
    with _RATE_LOCK:
        now = time.monotonic()
        target_ts = max(_COOLDOWN_UNTIL, _LAST_SCRYFALL_TS + _MIN_INTERVAL)
        wait = target_ts - now
        if wait > 0:
            time.sleep(wait)
        _LAST_SCRYFALL_TS = time.monotonic()


def _record_scryfall_429(retry_after_header: str | None, attempt: int) -> float:
    global _COOLDOWN_UNTIL, _LAST_SCRYFALL_TS
    parsed_wait = 0.0
    if retry_after_header:
        try:
            parsed_wait = float(str(retry_after_header).strip())
        except ValueError:
            parsed_wait = 0.0
    backoff = 1.5 * (2 ** attempt)
    wait_sec = min(15.0, max(parsed_wait, backoff))
    with _RATE_LOCK:
        until = time.monotonic() + wait_sec
        if until > _COOLDOWN_UNTIL:
            _COOLDOWN_UNTIL = until
        _LAST_SCRYFALL_TS = _COOLDOWN_UNTIL
    return wait_sec


class ScryfallError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


def _headers(json_accept: bool = True) -> dict:
    accept = "application/json" if json_accept else "*/*"
    return {"User-Agent": USER_AGENT, "Accept": accept}


def _url_ext(url: str) -> str:
    ext = os.path.splitext(urllib.parse.urlparse(url).path)[1].lower()
    return ext if ext in (".png", ".jpg", ".jpeg", ".svg", ".webp") else ".bin"


_ASSET_SOURCE_URLS: dict[str, str] = {}
_ASSET_SCAN_LOCK = threading.Lock()
_SCANNED_JSON_DIRS: dict[str, float] = {}
_KNOWN_PROJECT_ROOTS: list[str] = []


def remember_project_root(root_dir: str | None) -> None:
    if not root_dir:
        return
    abs_root = os.path.abspath(str(root_dir).strip())
    if not os.path.isdir(abs_root):
        return
    with _ASSET_SCAN_LOCK:
        if abs_root in _KNOWN_PROJECT_ROOTS:
            _KNOWN_PROJECT_ROOTS.remove(abs_root)
        _KNOWN_PROJECT_ROOTS.insert(0, abs_root)
        if len(_KNOWN_PROJECT_ROOTS) > 20:
            _KNOWN_PROJECT_ROOTS.pop()


def _alternate_cache_dirs() -> list[str]:
    cur = os.path.normcase(os.path.abspath(CACHE_DIR))
    cands = [
        os.path.join(DATA_DIR, "cache", "scryfall"),
        os.path.join(os.path.expanduser("~"), ".cache", "deckgen", "scryfall"),
    ]
    local_app = os.environ.get("LOCALAPPDATA")
    if local_app:
        cands.append(os.path.join(local_app, "DeckGenStudio", "cache", "scryfall"))
    out: list[str] = []
    seen = {cur}
    for c in cands:
        ac = os.path.normcase(os.path.abspath(c))
        if ac not in seen and os.path.isdir(c):
            seen.add(ac)
            out.append(c)
    return out


def _register_asset_url(url: str | None) -> None:
    u = str(url or "").strip()
    if not u.startswith(("http://", "https://")):
        return
    _ASSET_SOURCE_URLS[cache_name(u)] = u


def _index_project_asset_urls(project: dict | None) -> None:
    if not isinstance(project, dict):
        return
    _register_asset_url((project.get("set_symbol") or {}).get("source"))
    for face in project.get("faces") or []:
        if not isinstance(face, dict):
            continue
        art = face.get("art_layer") or {}
        _register_asset_url(art.get("source_original"))
        _register_asset_url(art.get("source"))
        _register_asset_url((face.get("set_symbol") or {}).get("source"))
    for rec in (project.get("recipe") or {}).get("recipes") or []:
        if not isinstance(rec, dict):
            continue
        r_art = rec.get("art_layer") or {}
        _register_asset_url(r_art.get("source"))
        _register_asset_url(r_art.get("source_original"))


def _scan_project_json_dirs(root_dir: str | None = None) -> None:
    dirs: list[str] = []
    if root_dir and os.path.isdir(root_dir):
        remember_project_root(root_dir)
    with _ASSET_SCAN_LOCK:
        roots = list(_KNOWN_PROJECT_ROOTS)
    for r in roots:
        d = os.path.join(r, "cards", "json")
        if os.path.isdir(d) and d not in dirs:
            dirs.append(d)
    if os.path.isdir(PROJECTS_DIR) and PROJECTS_DIR not in dirs:
        dirs.append(PROJECTS_DIR)

    for d in dirs:
        try:
            dir_mtime = os.path.getmtime(d)
        except OSError:
            continue
        with _ASSET_SCAN_LOCK:
            if _SCANNED_JSON_DIRS.get(d) == dir_mtime:
                continue
        try:
            entries = os.listdir(d)
        except OSError:
            continue
        for fname in entries:
            if not fname.endswith(".json"):
                continue
            fpath = os.path.join(d, fname)
            try:
                with open(fpath, "r", encoding="utf-8") as fh:
                    proj = json.load(fh)
                _index_project_asset_urls(proj)
            except (OSError, ValueError):
                continue
        with _ASSET_SCAN_LOCK:
            _SCANNED_JSON_DIRS[d] = dir_mtime


def cache_name(url: str) -> str:
    return hashlib.sha1(url.encode("utf-8")).hexdigest() + _url_ext(url)


def cache_path_for_key(key: str) -> str:
    name = os.path.basename(key)
    if name != key or not name:
        return ""
    primary = os.path.join(CACHE_DIR, name)
    if os.path.isfile(primary) and os.path.getsize(primary) > 0:
        return primary
    for alt_dir in _alternate_cache_dirs():
        alt_path = os.path.join(alt_dir, name)
        if os.path.isfile(alt_path) and os.path.getsize(alt_path) > 0:
            return alt_path
    return primary


def recover_cached_asset(key: str, root_dir: str | None = None) -> str:
    """Resolve a cached Scryfall asset by key, checking alternate local caches and
    re-downloading from the original Scryfall URL stored in cards/json/*.json if missing."""
    name = os.path.basename(key)
    if name != key or not name:
        return ""
    existing = cache_path_for_key(name)
    if existing and os.path.isfile(existing) and os.path.getsize(existing) > 0:
        return existing
    orig_url = _ASSET_SOURCE_URLS.get(name)
    if not orig_url:
        _scan_project_json_dirs(root_dir=root_dir)
        orig_url = _ASSET_SOURCE_URLS.get(name)
    if not orig_url:
        return ""
    try:
        return download(orig_url)
    except Exception:
        return ""


def asset_url(path: str) -> str:
    return "/api/card-builder/asset/" + os.path.basename(path)


def download(url: str) -> str:
    target = os.path.join(CACHE_DIR, cache_name(url))
    if os.path.isfile(target) and os.path.getsize(target) > 0:
        return target
    os.makedirs(CACHE_DIR, exist_ok=True)
    host = (urllib.parse.urlparse(url).hostname or "").lower()
    is_api_host = host == "api.scryfall.com"
    client = _get_http_client()
    last_resp = None
    for attempt in range(_MAX_429_RETRIES + 1):
        if is_api_host:
            _throttle_scryfall()
        response = client.get(url, headers=_headers(json_accept=False))
        last_resp = response
        if response.status_code == 429 and attempt < _MAX_429_RETRIES:
            wait_sec = _record_scryfall_429(response.headers.get("Retry-After"), attempt)
            if not is_api_host:
                time.sleep(wait_sec)
            continue
        break
    last_resp.raise_for_status()
    tmp_path = f"{target}.{uuid.uuid4().hex[:8]}.tmp"
    with open(tmp_path, "wb") as f:
        f.write(last_resp.content)
    os.replace(tmp_path, target)
    return target


def cached(url: str):
    target = os.path.join(CACHE_DIR, cache_name(url))
    return target if os.path.isfile(target) and os.path.getsize(target) > 0 else None


def _norm_lookup_key(name: str | None, set_code: str | None = None) -> str:
    n = re.sub(r"\s+", " ", str(name or "").strip().lower())
    s = str(set_code or "").strip().lower()
    return f"name:{n}|set:{s}"


def _card_json_cache_path(raw_key: str) -> str:
    digest = hashlib.sha1(raw_key.encode("utf-8")).hexdigest()
    return os.path.join(CARD_JSON_CACHE_DIR, f"{digest}.json")


def _read_card_json_cache(raw_key: str) -> dict | None:
    path = _card_json_cache_path(raw_key)
    if not os.path.isfile(path):
        return None
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        if isinstance(data, dict) and data.get("object") == "card":
            return data
    except Exception:
        return None
    return None


def _write_card_json_cache(card_payload: dict, requested_name: str | None = None, requested_set: str | None = None) -> None:
    if not isinstance(card_payload, dict) or card_payload.get("object") != "card":
        return
    os.makedirs(CARD_JSON_CACHE_DIR, exist_ok=True)
    keys = set()
    cid = str(card_payload.get("id") or "").strip().lower()
    if cid:
        keys.add(f"id:{cid}")
    cname = str(card_payload.get("name") or "").strip()
    cset = str(card_payload.get("set") or "").strip().lower()
    if cname:
        keys.add(_norm_lookup_key(cname, ""))
        if cset:
            keys.add(_norm_lookup_key(cname, cset))
        if "//" in cname:
            front_name = cname.split("//", 1)[0].strip()
            if front_name:
                keys.add(_norm_lookup_key(front_name, ""))
                if cset:
                    keys.add(_norm_lookup_key(front_name, cset))
    if requested_name:
        keys.add(_norm_lookup_key(requested_name, requested_set or ""))
    for k in keys:
        try:
            atomic_write_json(_card_json_cache_path(k), card_payload)
        except Exception:
            pass


def _request_scryfall_json(method: str, endpoint: str, json_body: dict | None = None) -> httpx.Response:
    client = _get_http_client()
    last_resp = None
    for attempt in range(_MAX_429_RETRIES + 1):
        _throttle_scryfall()
        try:
            if method.upper() == "POST":
                resp = client.post(endpoint, headers=_headers(), json=json_body)
            else:
                resp = client.get(endpoint, headers=_headers())
        except httpx.HTTPError as exc:
            if attempt < 2:
                time.sleep(0.8 * (attempt + 1))
                continue
            raise ScryfallError(502, "Scryfall no respondió: %s" % exc.__class__.__name__)
        last_resp = resp
        if resp.status_code == 429 and attempt < _MAX_429_RETRIES:
            _record_scryfall_429(resp.headers.get("Retry-After"), attempt)
            continue
        return resp
    return last_resp


def _fetch_scryfall_json(endpoint: str) -> httpx.Response:
    return _request_scryfall_json("GET", endpoint)


def resolve_card(card=None, url=None, name=None, set_code=None, scryfall_id=None) -> dict:
    if isinstance(card, dict):
        return card
    basic_name = None
    fallback_endpoints = []
    req_name_for_cache = None
    req_set_for_cache = (set_code or "").strip().lower()

    if scryfall_id:
        clean_id = scryfall_id.strip().lower()
        if not _SCRYFALL_ID_RE.fullmatch(clean_id):
            raise ScryfallError(400, "ID de Scryfall inválido.")
        cached_card = _read_card_json_cache(f"id:{clean_id}")
        if cached_card is not None:
            return cached_card
        endpoint = "https://api.scryfall.com/cards/%s" % clean_id
    elif url:
        match = _CARD_URL_RE.search(url)
        if not match:
            raise ScryfallError(400, "URL de Scryfall inválida.")
        endpoint = "https://api.scryfall.com/cards/%s/%s" % (match.group(1), match.group(2))
    elif name:
        basic_name = normalize_basic_land_name(name)
        lookup_name = basic_name or name.strip()
        req_name_for_cache = lookup_name

        # Check local disk JSON cache first (0 Scryfall API calls!)
        cached_card = _read_card_json_cache(_norm_lookup_key(lookup_name, req_set_for_cache))
        if cached_card is None and req_set_for_cache:
            cached_card = _read_card_json_cache(_norm_lookup_key(lookup_name, ""))
        if cached_card is not None:
            if not basic_name or "basic" in str(cached_card.get("type_line") or "").lower():
                return cached_card

        if basic_name:
            # Basic lands MUST always resolve strictly by exact name (never fuzzy!)
            if set_code:
                endpoint = "https://api.scryfall.com/cards/named?" + urllib.parse.urlencode({"exact": basic_name, "set": set_code})
                fallback_endpoints.append("https://api.scryfall.com/cards/named?" + urllib.parse.urlencode({"exact": basic_name}))
            else:
                endpoint = "https://api.scryfall.com/cards/named?" + urllib.parse.urlencode({"exact": basic_name})
        else:
            # Try exact match first so short card names (e.g. "Shock", "Opt") never collide with fuzzy/prefix matches
            exact_q = {"exact": name}
            fuzzy_q = {"fuzzy": name}
            if set_code:
                exact_q["set"] = set_code
                fuzzy_q["set"] = set_code
            endpoint = "https://api.scryfall.com/cards/named?" + urllib.parse.urlencode(exact_q)
            if set_code:
                fallback_endpoints.append("https://api.scryfall.com/cards/named?" + urllib.parse.urlencode({"exact": name}))
            fallback_endpoints.append("https://api.scryfall.com/cards/named?" + urllib.parse.urlencode(fuzzy_q))
            if set_code:
                fallback_endpoints.append("https://api.scryfall.com/cards/named?" + urllib.parse.urlencode({"fuzzy": name}))
    else:
        raise ScryfallError(400, "Envía 'card', 'url' o 'name'.")

    response = _fetch_scryfall_json(endpoint)
    for fb_url in fallback_endpoints:
        if response.status_code != 404:
            break
        response = _fetch_scryfall_json(fb_url)

    # Final fallback for tokens, emblems, art series, and other Scryfall extras that /cards/named omits
    if response.status_code == 404 and name and not basic_name:
        safe_name = name.replace('"', "").strip()
        search_queries = []
        if set_code:
            search_queries.append(f'!"{safe_name}" set:{set_code}')
        search_queries.append(f'!"{safe_name}"')
        if set_code:
            search_queries.append(f"{safe_name} set:{set_code}")
        search_queries.append(safe_name)
        for sq in search_queries:
            s_url = "https://api.scryfall.com/cards/search?" + urllib.parse.urlencode({
                "q": sq,
                "include_extras": "true",
                "include_variations": "true",
                "order": "released",
                "dir": "desc",
            })
            s_resp = _fetch_scryfall_json(s_url)
            if s_resp.status_code == 200:
                s_body = s_resp.json()
                s_data = s_body.get("data") if isinstance(s_body, dict) else None
                if isinstance(s_data, list) and s_data:
                    payload = s_data[0]
                    _write_card_json_cache(payload, requested_name=req_name_for_cache, requested_set=req_set_for_cache)
                    return payload
            elif s_resp.status_code == 429:
                response = s_resp
                break

    if response.status_code == 429:
        retry_after = response.headers.get("Retry-After") or "60"
        raise ScryfallError(429, "Rate limit de Scryfall excedido (Retry-After: %ss)." % retry_after)
    if response.status_code == 404:
        raise ScryfallError(404, "Carta no encontrada en Scryfall.")
    if response.status_code >= 400:
        raise ScryfallError(502, "Scryfall devolvió %s." % response.status_code)
    payload = response.json()
    if not isinstance(payload, dict) or payload.get("object") == "error":
        raise ScryfallError(404, "Carta no encontrada en Scryfall.")
    if basic_name and "basic" not in str(payload.get("type_line") or "").lower():
        raise ScryfallError(404, "Tierra básica '%s' no encontrada." % basic_name)
    _write_card_json_cache(payload, requested_name=req_name_for_cache, requested_set=req_set_for_cache)
    return payload


def prefetch_cards_collection(entries: list[dict]) -> dict:
    """Resolve up to 75 cards per HTTP request via Scryfall POST /cards/collection and populate disk cache."""
    if not isinstance(entries, list) or not entries:
        return {"requested": 0, "cached_hits": 0, "fetched": 0}

    pending_with_set: list[tuple[str, str, bool]] = []
    seen = set()
    cached_hits = 0

    for item in entries:
        if not isinstance(item, dict):
            continue
        raw_name = str(item.get("name") or "").strip()
        if not raw_name:
            continue
        set_code = str(item.get("set") or "").strip().lower()
        basic = normalize_basic_land_name(raw_name)
        canonical = basic or raw_name
        dedup_key = _norm_lookup_key(canonical, set_code)
        if dedup_key in seen:
            continue
        seen.add(dedup_key)

        hit = _read_card_json_cache(dedup_key)
        if hit is not None and (not basic or "basic" in str(hit.get("type_line") or "").lower()):
            cached_hits += 1
            continue
        pending_with_set.append((canonical, set_code, bool(basic)))

    fetched = 0

    def _run_collection_batches(batch_items: list[tuple[str, str, bool]]) -> set[str]:
        nonlocal fetched
        resolved_names = set()
        for start in range(0, len(batch_items), 75):
            chunk = batch_items[start : start + 75]
            identifiers = []
            for cname, cset, _is_basic in chunk:
                ident = {"name": cname}
                if cset:
                    ident["set"] = cset
                identifiers.append(ident)
            try:
                resp = _request_scryfall_json(
                    "POST",
                    "https://api.scryfall.com/cards/collection",
                    json_body={"identifiers": identifiers},
                )
                if resp.status_code != 200:
                    continue
                body = resp.json()
                for card_obj in body.get("data") or []:
                    if not isinstance(card_obj, dict) or card_obj.get("object") != "card":
                        continue
                    c_name = str(card_obj.get("name") or "").strip()
                    c_basic = normalize_basic_land_name(c_name)
                    if c_basic and "basic" not in str(card_obj.get("type_line") or "").lower():
                        continue
                    _write_card_json_cache(card_obj)
                    fetched += 1
                    resolved_names.add(c_name.lower())
                    if "//" in c_name:
                        resolved_names.add(c_name.split("//", 1)[0].strip().lower())
            except ScryfallError:
                break
        return resolved_names

    if pending_with_set:
        _run_collection_batches(pending_with_set)
        # Second pass without set code for any entry whose specific set code wasn't matched
        retry_no_set = []
        for cname, cset, is_basic in pending_with_set:
            if _read_card_json_cache(_norm_lookup_key(cname, cset)) is not None:
                continue
            if cset and _read_card_json_cache(_norm_lookup_key(cname, "")) is None:
                retry_no_set.append((cname, "", is_basic))
        if retry_no_set:
            _run_collection_batches(retry_no_set)

    return {
        "requested": len(seen),
        "cached_hits": cached_hits,
        "fetched": fetched,
    }


def _face_art(recipe: dict, warnings: list):
    source = (recipe.get("art_layer") or {}).get("source")
    if not source:
        warnings.append("art_crop_missing")
        return {
            "url": None,
            "local_path": None,
            "transform": (recipe.get("art_layer") or {}).get("transform"),
            "bounds": (recipe.get("art_layer") or {}).get("bounds"),
            "source_original": None,
        }
    try:
        local = download(source)
        url = asset_url(local)
    except httpx.HTTPError:
        local = cached(source)
        url = asset_url(local) if local else None
        if not local:
            warnings.append("art_offline_no_cache")
            warnings.append("art_fetch_failed")
    if local and isinstance(recipe.get("art_layer"), dict):
        recipe["art_layer"]["local_path"] = local
    return {
        "url": url,
        "local_path": local,
        "transform": (recipe.get("art_layer") or {}).get("transform"),
        "bounds": (recipe.get("art_layer") or {}).get("bounds"),
        "source_original": source,
    }


_MASK_BASE_FRAME_IDS = {
    "593cd9c24e530877",
    "27d4e6274a8cea10",
    "022b10c6c4de8967",
    "eef4db0db1ceef43",
    "855a6a84640944a1",
    "ca3f06c86b33ad67",
    "e778beb13913ec0f",
    "cdfa437cbfcd5f23",
}

_M15_NEW_BY_MATERIAL = {
    "white_marble": "395aed1af6531672.png",
    "blue_water": "34a8f7f37be62b9c.png",
    "black_swamp": "1825fd687e4e4cb8.png",
    "red_volcanic": "84dec089a510dfcc.png",
    "green_bark": "bac9acf84e6c4aa5.png",
    "gold_metallic": "ea4d8934f024fb24.png",
    "artifact_steel_modern": "ecd32ddac9e38e46.png",
    "colorless_stone": "bf33044819dd1e81.png",
    "land_neutral": "ea65d710556959f8.png",
    "vehicle_bronze_riveted": "74122ed056da295d.png",
}


def _frame_stack(recipe: dict, warnings: list):
    stack = []
    for layer in recipe.get("layers") or []:
        filename = layer.get("filename")
        if not filename:
            continue
        role = layer.get("asset_role")
        if role in ("mask", "pinline"):
            continue
        lid = str(layer.get("id") or os.path.splitext(os.path.basename(filename))[0])
        orig_path = str(layer.get("original_path") or "")
        if lid == "4d82f3272976dc05" or "cornerCutout" in orig_path:
            continue
        if lid in _MASK_BASE_FRAME_IDS:
            continue
        if lid == "92ebe7cad4167abb" or "margins/blackBorderExtension" in orig_path:
            filename = "m15/new/border.png"
        elif lid == "d3b30c8398f6fae1" or "holoStamps/acorn.png" in orig_path:
            filename = "m15/holoStamps/stamp.png"
        stack.append({
            "z_index": layer.get("z_index"),
            "asset_role": role,
            "id": lid,
            "filename": filename,
            "url": frame_url(filename),
        })
    if not stack:
        warnings.append("no_frame_layers")
    return stack


def _set_symbol(set_code, warnings: list):
    if not set_code:
        return {"url": None, "path": None}
    code_low = set_code.strip().lower()
    if code_low in _MISSING_SET_SYMBOLS:
        return {"url": None, "path": None}
    url = "https://svgs.scryfall.io/sets/%s.svg" % code_low
    try:
        local = download(url)
    except httpx.HTTPStatusError as exc:
        if exc.response.status_code == 404:
            _MISSING_SET_SYMBOLS.add(code_low)
        warnings.append("set_symbol_%s" % exc.response.status_code)
        return {"url": None, "path": None}
    except httpx.HTTPError:
        local = cached(url)
        if not local:
            warnings.append("set_symbol_offline_no_cache")
            return {"url": None, "path": None}
    return {"url": asset_url(local), "path": local}


def build_card_project(card: dict, face_index=None, showcase_style_override=None, db_path=None) -> dict:
    source = dict(card)
    if showcase_style_override:
        source["showcase_style_override"] = showcase_style_override
    resolved = build_recipe(source, db_path=db_path)
    recipes = resolved.get("recipes") or []
    if face_index is not None:
        recipes = [r for r in recipes if r.get("face_index") == face_index]

    warnings = list((resolved.get("meta") or {}).get("notes") or [])
    set_sym = _set_symbol(source.get("set"), warnings)
    faces = []
    for recipe in recipes:
        face_warnings = list(recipe.get("warnings") or [])
        art_info = _face_art(recipe, face_warnings)
        recipe["set_symbol"] = dict(set_sym)
        faces.append({
            "face_index": recipe.get("face_index"),
            "face_ref": recipe.get("face_ref"),
            "template": recipe.get("template"),
            "taxonomy": recipe.get("taxonomy"),
            "frame_stack": _frame_stack(recipe, face_warnings),
            "art_layer": art_info,
            "text_layers": recipe.get("text_layers") or {},
            "set_symbol": dict(set_sym),
            "set_symbol_bounds": recipe.get("set_symbol_bounds"),
            "warnings": face_warnings,
        })

    project = {
        "project_id": uuid.uuid4().hex,
        "created_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "name": source.get("name"),
        "set": source.get("set"),
        "collector_number": source.get("collector_number"),
        "canvas": dict((resolved.get("meta") or {}).get("canvas") or {"width": 1500, "height": 2100}),
        "faces": faces,
        "set_symbol": set_sym,
        "recipe": resolved,
        "warnings": warnings,
    }
    save_project_file(project)
    return project


def save_project_file(project: dict, root_dir: str | None = None) -> str:
    pid = os.path.basename(str(project.get("project_id") or "").strip())
    if not pid or pid in (".", ".."):
        raise ValueError("Invalid project_id")
    project["project_id"] = pid
    os.makedirs(PROJECTS_DIR, exist_ok=True)
    path = os.path.join(PROJECTS_DIR, "%s.json" % pid)
    atomic_write_json(path, project)
    if root_dir and os.path.isdir(root_dir):
        ws_paths = ensure_workspace_subdirs(root_dir)
        ws_json_path = os.path.join(ws_paths["json"], "%s.json" % pid)
        atomic_write_json(ws_json_path, project)
    return path


def _normalize_loaded_project(project: dict) -> dict:
    if not isinstance(project, dict):
        return project
    proj_set_sym = project.get("set_symbol") or {}
    if not proj_set_sym.get("url") and project.get("set"):
        proj_set_sym = _set_symbol(project.get("set"), [])
        project["set_symbol"] = proj_set_sym

    recipe_faces = (project.get("recipe") or {}).get("recipes") or []
    for idx, face in enumerate(project.get("faces") or []):
        rec = recipe_faces[idx] if idx < len(recipe_faces) else {}
        tax = face.get("taxonomy") or rec.get("taxonomy") or {}
        if isinstance(face.get("frame_stack"), list):
            cleaned_stack = []
            for lyr in face["frame_stack"]:
                role = lyr.get("asset_role")
                if role in ("mask", "pinline"):
                    continue
                fn = lyr.get("filename") or ""
                fid = os.path.splitext(fn)[0] or lyr.get("id") or ""
                if fn == "4d82f3272976dc05.png" or fid == "4d82f3272976dc05":
                    continue
                if fid in _MASK_BASE_FRAME_IDS:
                    mat = tax.get("frame_texture_material") or "white_marble"
                    repl = _M15_NEW_BY_MATERIAL.get(mat, "395aed1af6531672.png")
                    lyr = {**lyr, "id": os.path.splitext(repl)[0], "filename": repl, "url": frame_url(repl)}
                elif fn == "92ebe7cad4167abb.png":
                    lyr = {**lyr, "id": "dd37f7af9151e955", "filename": "dd37f7af9151e955.png", "url": frame_url("dd37f7af9151e955.png")}
                elif fn == "d3b30c8398f6fae1.png":
                    lyr = {**lyr, "id": "b79464e8c6d77c87", "filename": "b79464e8c6d77c87.png", "url": frame_url("b79464e8c6d77c87.png")}
                cleaned_stack.append(lyr)
            face["frame_stack"] = cleaned_stack
        layers = rec.get("layers") or face.get("frame_stack") or []
        inferred_tpl = _infer_template_name(tax, layers)
        cur_tpl = face.get("template")
        if not cur_tpl or (cur_tpl == "ModalShort" and inferred_tpl == "ModalRegular"):
            face["template"] = inferred_tpl
            if rec:
                rec["template"] = inferred_tpl
        tpl_layout = get_template_layout(face.get("template") or "M15Regular")
        if not face.get("set_symbol") or not (face.get("set_symbol") or {}).get("url"):
            face["set_symbol"] = dict(proj_set_sym)
        if rec and not (rec.get("set_symbol") or {}).get("url"):
            rec["set_symbol"] = dict(face["set_symbol"])
        if not face.get("set_symbol_bounds") or cur_tpl == "ModalShort" and face.get("template") == "ModalRegular":
            face["set_symbol_bounds"] = tpl_layout.get("set_symbol_bounds")
            if rec:
                rec["set_symbol_bounds"] = tpl_layout.get("set_symbol_bounds")
        ab = tpl_layout.get("art_bounds")
        if ab and ab.get("width") and ab.get("height") and cur_tpl == "ModalShort" and face.get("template") == "ModalRegular":
            new_ab = {"x": int(ab.get("x", 0)), "y": int(ab.get("y", 0)), "w": int(ab["width"]), "h": int(ab["height"])}
            if isinstance(face.get("art_layer"), dict):
                face["art_layer"]["bounds"] = new_ab
                face["art_layer"]["transform"] = {"x": new_ab["x"], "y": new_ab["y"], "scale": 1.0, "rotation": 0}
            if rec and isinstance(rec.get("art_layer"), dict):
                rec["art_layer"]["bounds"] = new_ab
                rec["art_layer"]["transform"] = {"x": new_ab["x"], "y": new_ab["y"], "scale": 1.0, "rotation": 0}
        tb = tpl_layout.get("text_bounds") or {}
        if tb and isinstance(face.get("text_layers"), dict):
            key_map = {
                "title": "title",
                "mana_cost": "mana",
                "type_line": "type",
                "oracle_text": "rules",
                "flavor_text": "rules",
                "pt": "pt",
            }
            for t_key, b_key in key_map.items():
                entry = face["text_layers"].get(t_key)
                if isinstance(entry, dict) and b_key in tb:
                    if not entry.get("bounds") or (cur_tpl == "ModalShort" and face.get("template") == "ModalRegular"):
                        b_copy = dict(tb[b_key])
                        if "width" in b_copy and "w" not in b_copy:
                            b_copy["w"] = b_copy["width"]
                        if "height" in b_copy and "h" not in b_copy:
                            b_copy["h"] = b_copy["height"]
                        entry["bounds"] = b_copy
                        if rec and isinstance((rec.get("text_layers") or {}).get(t_key), dict):
                            rec["text_layers"][t_key]["bounds"] = dict(b_copy)
    return project


def load_project_file(project_id: str, root_dir: str | None = None):
    name = os.path.basename(project_id)
    if name != project_id or not project_id or name in (".", ".."):
        return None
    path = None
    if root_dir and os.path.isdir(root_dir):
        remember_project_root(root_dir)
        alt = os.path.join(os.path.abspath(root_dir), "cards", "json", "%s.json" % project_id)
        if os.path.isfile(alt):
            path = alt
    if path is None:
        cand = os.path.join(PROJECTS_DIR, "%s.json" % project_id)
        if os.path.isfile(cand):
            path = cand
    if path is None:
        return None
    with open(path, "r", encoding="utf-8") as f:
        project = json.load(f)
    _index_project_asset_urls(project)
    return _normalize_loaded_project(project)


def register_card_project(root_dir: str, project: dict) -> dict:
    state = load_project_from_dir(root_dir)
    save_project_file(project, root_dir=root_dir)
    entry = {
        "id": project["project_id"],
        "project_id": project["project_id"],
        "name": project.get("name"),
        "set": project.get("set"),
        "collector_number": project.get("collector_number"),
        "face_indexes": [f.get("face_index") for f in project.get("faces") or []],
    }
    cards = state["card_builder"].setdefault("cards", [])
    cards = [c for c in cards if not (isinstance(c, dict) and c.get("project_id") == project["project_id"])]
    cards.append(entry)
    state["card_builder"]["cards"] = cards
    save_project_state(root_dir, state)
    return entry
