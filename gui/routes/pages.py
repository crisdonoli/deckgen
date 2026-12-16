import os
from string import Template
from fastapi import APIRouter
from fastapi.responses import FileResponse, HTMLResponse

from config import STATIC_DIR, TEMPLATES_DIR

router = APIRouter()
_TEMPLATES_DIR = TEMPLATES_DIR
_FAVICON_PATH = os.path.join(STATIC_DIR, "images", "card-builder.svg")


@router.get("/favicon.ico", include_in_schema=False)
async def favicon():
    return FileResponse(_FAVICON_PATH, media_type="image/svg+xml")


def _render_page(template_name: str, active_nav: str) -> HTMLResponse:
    nav_path = os.path.join(_TEMPLATES_DIR, "components", "navbar.html")
    tpl_path = os.path.join(_TEMPLATES_DIR, template_name)
    with open(nav_path, "r", encoding="utf-8") as f:
        navbar = f.read()
    with open(tpl_path, "r", encoding="utf-8") as f:
        tpl = Template(f.read())
    html = tpl.safe_substitute(navbar=navbar, active_nav=active_nav)
    return HTMLResponse(content=html)


@router.get("/", response_class=HTMLResponse)
async def landing_page():
    return _render_page("landing.html", "home")


@router.get("/card-builder", response_class=HTMLResponse)
async def card_builder_page():
    return _render_page("card_builder.html", "card-builder")


@router.get("/deck-generator", response_class=HTMLResponse)
async def deck_generator_page():
    return _render_page("deck_generator.html", "deck-generator")


@router.get("/ai-art", response_class=HTMLResponse)
async def ai_art_generator_page():
    return _render_page("ai_art_generator.html", "ai-art")


@router.get("/tutorial", response_class=HTMLResponse)
async def tutorial_page():
    return _render_page("tutorial.html", "tutorial")
