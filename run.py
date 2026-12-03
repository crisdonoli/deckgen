#!/usr/bin/env python3
"""Cross-platform standalone desktop launcher for DeckGen Studio."""
import argparse
import copy
import multiprocessing
import os
import socket
import sys
import threading
import time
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
    from app import app as fastapi_app

    parser = argparse.ArgumentParser(description="Launch DeckGen Studio")
    parser.add_argument("--host", default=HOST, help="Bind host (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=PORT, help="Preferred port (default: 8766)")
    parser.add_argument("--no-browser", action="store_true", help="Do not open browser automatically")
    args = parser.parse_args()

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
    if getattr(sys, "frozen", False):
        log_config["formatters"]["default"]["use_colors"] = False
        log_config["formatters"]["access"]["use_colors"] = False

    uvicorn.run(
        fastapi_app,
        host=args.host,
        port=port,
        log_level="info",
        log_config=log_config,
        use_colors=not getattr(sys, "frozen", False),
    )


if __name__ == "__main__":
    multiprocessing.freeze_support()
    main()
