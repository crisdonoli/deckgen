#!/usr/bin/env python3
"""Cross-platform standalone desktop launcher for DeckGen Studio."""
import argparse
import copy
import json
import multiprocessing
import os
import socket
import sys
import threading
import time
import urllib.request
import webbrowser
from pathlib import Path


def _run_native_dir_picker(initial_dir: str) -> int:
    """Run an isolated native folder-selection dialog and print the chosen path."""
    import tkinter as tk
    from tkinter import filedialog

    start_dir = initial_dir if initial_dir and os.path.isdir(initial_dir) else str(Path.home())
    root = tk.Tk()
    root.withdraw()
    try:
        root.attributes("-topmost", True)
    except Exception:
        pass
    chosen = filedialog.askdirectory(initialdir=start_dir, title="Select Project Folder")
    root.destroy()
    if chosen:
        print(chosen, flush=True)
    return 0


def _bootstrap_paths() -> None:
    if getattr(sys, "frozen", False):
        base = Path(getattr(sys, "_MEIPASS", Path(sys.executable).resolve().parent))
    else:
        base = Path(__file__).resolve().parent
    gui_dir = str(base / "gui")
    if gui_dir not in sys.path:
        sys.path.insert(0, gui_dir)


def _configure_stdio_for_windowed_mode(logs_dir: str) -> None:
    """Prevent crashes when running as a Windows --noconsole executable (sys.stdout/stderr are None)."""
    if sys.stdout is not None and sys.stderr is not None:
        return
    try:
        os.makedirs(logs_dir, exist_ok=True)
        log_path = os.path.join(logs_dir, "deckgen.log")
        stream = open(log_path, "a", encoding="utf-8", buffering=1)
    except OSError:
        stream = open(os.devnull, "w", encoding="utf-8")
    if sys.stdout is None:
        sys.stdout = stream
    if sys.stderr is None:
        sys.stderr = stream


def _is_deckgen_running(host: str, port: int) -> bool:
    """Return True if an existing DeckGen Studio server is already listening on host:port."""
    health_url = f"http://{host}:{port}/api/health"
    try:
        with urllib.request.urlopen(health_url, timeout=0.6) as resp:
            if resp.status != 200:
                return False
            data = json.loads(resp.read().decode("utf-8", errors="ignore"))
            return isinstance(data, dict) and data.get("app") == "deckgen-studio"
    except Exception:
        return False


def _find_open_port(host: str, start_port: int, max_tries: int = 20) -> int:
    for offset in range(max_tries):
        port = start_port + offset
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                sock.bind((host, port))
                return port
            except OSError:
                continue
    return start_port


def _open_browser_when_ready(host: str, port: int, url: str) -> None:
    deadline = time.monotonic() + 15.0
    while time.monotonic() < deadline:
        try:
            with socket.create_connection((host, port), timeout=0.3):
                break
        except OSError:
            time.sleep(0.15)
    try:
        webbrowser.open(url)
    except Exception:
        pass


def _watch_browser_lifecycle(server, lifecycle, idle_grace_s: float = 8.0, startup_grace_s: float = 60.0) -> None:
    """Gracefully shut down the standalone server once all DeckGen browser tabs are closed."""
    while not server.should_exit:
        time.sleep(1.0)
        snap = lifecycle.snapshot()
        if snap["ws_clients"] > 0 or snap["inflight_requests"] > 0:
            continue
        now = time.monotonic()
        if snap["ever_connected"]:
            idle_since = max(snap["last_disconnected_at"], snap["last_activity"])
            if now - idle_since >= idle_grace_s:
                print("All browser tabs closed — shutting down DeckGen Studio.", flush=True)
                server.should_exit = True
                break
        else:
            idle_since = max(snap["started_at"], snap["last_activity"])
            if now - idle_since >= startup_grace_s:
                print("No browser connected after startup — shutting down DeckGen Studio.", flush=True)
                server.should_exit = True
                break

    # Safety fallback in case a background thread prevents clean Uvicorn exit
    deadline = time.monotonic() + 5.0
    while time.monotonic() < deadline:
        time.sleep(0.25)
    os._exit(0)


def main() -> None:
    # Fast-path helper mode used by pick_native_directory() when running as a frozen executable
    if len(sys.argv) >= 2 and sys.argv[1] == "--pick-dir":
        initial = sys.argv[2] if len(sys.argv) >= 3 else str(Path.home())
        sys.exit(_run_native_dir_picker(initial))

    _bootstrap_paths()

    from config import HOST, LOGS_DIR, PORT

    _configure_stdio_for_windowed_mode(LOGS_DIR)

    import uvicorn
    from uvicorn.config import LOGGING_CONFIG
    from app import app as fastapi_app, lifecycle

    frozen = getattr(sys, "frozen", False)

    parser = argparse.ArgumentParser(description="Launch DeckGen Studio")
    parser.add_argument("--host", default=HOST, help="Bind host (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=PORT, help="Preferred port (default: 8766)")
    parser.add_argument("--no-browser", action="store_true", help="Do not open browser automatically")
    parser.add_argument(
        "--auto-shutdown",
        dest="auto_shutdown",
        action="store_true",
        default=None,
        help="Automatically exit once all browser tabs are closed (default: enabled only in packaged app)",
    )
    parser.add_argument(
        "--no-auto-shutdown",
        dest="auto_shutdown",
        action="store_false",
        help="Keep server running even after browser tabs are closed",
    )
    args = parser.parse_args()

    # Single-instance check: if DeckGen Studio is already running on the requested port,
    # open a browser tab to it instead of spawning a duplicate background server.
    if not args.no_browser and _is_deckgen_running(args.host, args.port):
        existing_url = f"http://{args.host}:{args.port}/"
        print(f"DeckGen Studio already running on {existing_url} — opening browser tab.", flush=True)
        try:
            webbrowser.open(existing_url)
        except Exception:
            pass
        return

    port = _find_open_port(args.host, args.port)
    url = f"http://{args.host}:{port}/"
    print(f"DeckGen Studio listening on {url}", flush=True)

    if not args.no_browser:
        threading.Thread(
            target=_open_browser_when_ready,
            args=(args.host, port, url),
            daemon=True,
        ).start()

    log_config = copy.deepcopy(LOGGING_CONFIG)
    if frozen:
        log_config["formatters"]["default"]["use_colors"] = False
        log_config["formatters"]["access"]["use_colors"] = False

    config = uvicorn.Config(
        fastapi_app,
        host=args.host,
        port=port,
        log_level="info",
        log_config=log_config,
        use_colors=not frozen,
    )
    server = uvicorn.Server(config)

    enable_auto_shutdown = args.auto_shutdown if args.auto_shutdown is not None else (frozen and not args.no_browser)
    if enable_auto_shutdown:
        threading.Thread(
            target=_watch_browser_lifecycle,
            args=(server, lifecycle),
            daemon=True,
        ).start()

    server.run()


if __name__ == "__main__":
    multiprocessing.freeze_support()
    main()
