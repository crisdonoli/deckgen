import logging
import os
import sys
import threading
import time

if not getattr(sys, "frozen", False):
    _GUI_DIR = os.path.dirname(os.path.abspath(__file__))
    if _GUI_DIR not in sys.path:
        sys.path.insert(0, _GUI_DIR)

from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.staticfiles import StaticFiles

from config import ASSETS_DIR, STATIC_DIR
from core.art_index import art_index
from routes import ai_art, art, card_builder, deck_generator, pages, workspace


class LifecycleTracker:
    """Tracks open browser tabs (WebSockets) and active HTTP requests for optional auto-shutdown."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.ws_clients: int = 0
        self.ever_connected: bool = False
        self.inflight_requests: int = 0
        now = time.monotonic()
        self.started_at: float = now
        self.last_activity: float = now
        self.last_disconnected_at: float = now

    def on_ws_connect(self) -> None:
        with self._lock:
            self.ws_clients += 1
            self.ever_connected = True
            self.last_activity = time.monotonic()

    def on_ws_disconnect(self) -> None:
        with self._lock:
            self.ws_clients = max(0, self.ws_clients - 1)
            now = time.monotonic()
            self.last_disconnected_at = now
            self.last_activity = now

    def on_request_start(self) -> None:
        with self._lock:
            self.inflight_requests += 1
            self.last_activity = time.monotonic()

    def on_request_end(self) -> None:
        with self._lock:
            self.inflight_requests = max(0, self.inflight_requests - 1)
            self.last_activity = time.monotonic()

    def snapshot(self) -> dict:
        with self._lock:
            return {
                "ws_clients": self.ws_clients,
                "ever_connected": self.ever_connected,
                "inflight_requests": self.inflight_requests,
                "started_at": self.started_at,
                "last_activity": self.last_activity,
                "last_disconnected_at": self.last_disconnected_at,
            }


lifecycle = LifecycleTracker()


class LifecycleTracker:
    """Tracks open browser tabs (WebSockets) and active HTTP requests for optional auto-shutdown."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.ws_clients: int = 0
        self.ever_connected: bool = False
        self.inflight_requests: int = 0
        now = time.monotonic()
        self.started_at: float = now
        self.last_activity: float = now
        self.last_disconnected_at: float = now

    def on_ws_connect(self) -> None:
        with self._lock:
            self.ws_clients += 1
            self.ever_connected = True
            self.last_activity = time.monotonic()

    def on_ws_disconnect(self) -> None:
        with self._lock:
            self.ws_clients = max(0, self.ws_clients - 1)
            now = time.monotonic()
            self.last_disconnected_at = now
            self.last_activity = now

    def on_request_start(self) -> None:
        with self._lock:
            self.inflight_requests += 1
            self.last_activity = time.monotonic()

    def on_request_end(self) -> None:
        with self._lock:
            self.inflight_requests = max(0, self.inflight_requests - 1)
            self.last_activity = time.monotonic()

    def snapshot(self) -> dict:
        with self._lock:
            return {
                "ws_clients": self.ws_clients,
                "ever_connected": self.ever_connected,
                "inflight_requests": self.inflight_requests,
                "started_at": self.started_at,
                "last_activity": self.last_activity,
                "last_disconnected_at": self.last_disconnected_at,
            }


lifecycle = LifecycleTracker()


def create_app() -> FastAPI:
    app = FastAPI(title="DeckGen Studio", version="2.0.0")

    if os.path.isdir(STATIC_DIR):
        app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")
    else:
        logging.warning("STATIC_DIR does not exist, /static not mounted: %s", STATIC_DIR)

    if os.path.isdir(ASSETS_DIR):
        app.mount("/assets", StaticFiles(directory=ASSETS_DIR), name="assets")
    else:
        logging.warning("ASSETS_DIR does not exist, /assets not mounted: %s", ASSETS_DIR)

    @app.get("/api/health", include_in_schema=False)
    async def _health():
        snap = lifecycle.snapshot()
        return {
            "app": "deckgen-studio",
            "status": "ok",
            "pid": os.getpid(),
            "clients": snap["ws_clients"],
        }

    @app.websocket("/api/lifecycle/ws")
    async def _lifecycle_ws(websocket: WebSocket):
        await websocket.accept()
        lifecycle.on_ws_connect()
        try:
            while True:
                await websocket.receive_text()
        except (WebSocketDisconnect, Exception):
            pass
        finally:
            lifecycle.on_ws_disconnect()

    app.include_router(pages.router)
    app.include_router(workspace.router)
    app.include_router(art.router)
    app.include_router(ai_art.router)
    app.include_router(card_builder.router)
    app.include_router(deck_generator.router)

    @app.on_event("startup")
    async def _warm_art_index():
        art_index.ensure_loaded()

    @app.middleware("http")
    async def _no_cache_static(request: Request, call_next):
        is_health = request.url.path == "/api/health"
        if not is_health:
            lifecycle.on_request_start()
        try:
            response = await call_next(request)
        finally:
            if not is_health:
                lifecycle.on_request_end()
        if request.url.path.startswith("/static/") or request.url.path in ("/", "/card-builder", "/ai-art", "/deck-generator", "/tutorial"):
            response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
        return response

    return app


app = create_app()
