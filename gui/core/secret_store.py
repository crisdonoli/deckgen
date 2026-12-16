"""Secure local storage for user API keys (e.g. Gemini API key).

Stored strictly outside project workspaces and git repositories inside USER_DATA_DIR/.secrets/.
On Windows, keys are encrypted at rest with Windows DPAPI (CryptProtectData) bound to the
current OS user account, and the secret directory/file are marked hidden.
On POSIX platforms, keys are stored with 0700/0600 owner-only permissions.
"""
import ctypes
import ctypes.wintypes
import os
import sys
import tempfile
from pathlib import Path
from typing import Dict, Optional

from config import USER_DATA_DIR

_SECRETS_DIR = Path(USER_DATA_DIR) / ".secrets"
_GEMINI_KEY_FILE = _SECRETS_DIR / "gemini_api_key.bin"
_DPAPI_HEADER = b"DPAPI1:"
_RAW_HEADER = b"LOCAL1:"
_CRYPTPROTECT_UI_FORBIDDEN = 0x01
_FILE_ATTRIBUTE_HIDDEN = 0x02


if sys.platform == "win32":
    class _DATA_BLOB(ctypes.Structure):
        _fields_ = [
            ("cbData", ctypes.wintypes.DWORD),
            ("pbData", ctypes.POINTER(ctypes.c_char)),
        ]


def _set_windows_hidden(path: Path) -> None:
    if sys.platform != "win32":
        return
    try:
        attrs = ctypes.windll.kernel32.GetFileAttributesW(str(path))
        if attrs != -1 and not (attrs & _FILE_ATTRIBUTE_HIDDEN):
            ctypes.windll.kernel32.SetFileAttributesW(str(path), attrs | _FILE_ATTRIBUTE_HIDDEN)
    except Exception:
        pass


def _dpapi_encrypt(raw: bytes) -> bytes:
    if sys.platform != "win32":
        return _RAW_HEADER + raw
    buf = ctypes.create_string_buffer(raw, len(raw))
    blob_in = _DATA_BLOB(len(raw), ctypes.cast(buf, ctypes.POINTER(ctypes.c_char)))
    blob_out = _DATA_BLOB()
    ok = ctypes.windll.crypt32.CryptProtectData(
        ctypes.byref(blob_in),
        "DeckGenStudioGeminiKey",
        None,
        None,
        None,
        _CRYPTPROTECT_UI_FORBIDDEN,
        ctypes.byref(blob_out),
    )
    if not ok:
        raise OSError("Windows DPAPI CryptProtectData failed.")
    try:
        encrypted = ctypes.string_at(blob_out.pbData, blob_out.cbData)
        return _DPAPI_HEADER + encrypted
    finally:
        ctypes.windll.kernel32.LocalFree(blob_out.pbData)


def _dpapi_decrypt(payload: bytes) -> bytes:
    if payload.startswith(_RAW_HEADER):
        return payload[len(_RAW_HEADER):]
    if not payload.startswith(_DPAPI_HEADER):
        raise ValueError("Invalid secret file header.")
    if sys.platform != "win32":
        raise OSError("DPAPI-encrypted secret cannot be decrypted on non-Windows OS.")
    enc = payload[len(_DPAPI_HEADER):]
    buf = ctypes.create_string_buffer(enc, len(enc))
    blob_in = _DATA_BLOB(len(enc), ctypes.cast(buf, ctypes.POINTER(ctypes.c_char)))
    blob_out = _DATA_BLOB()
    ok = ctypes.windll.crypt32.CryptUnprotectData(
        ctypes.byref(blob_in),
        None,
        None,
        None,
        None,
        _CRYPTPROTECT_UI_FORBIDDEN,
        ctypes.byref(blob_out),
    )
    if not ok:
        raise OSError("Windows DPAPI CryptUnprotectData failed.")
    try:
        return ctypes.string_at(blob_out.pbData, blob_out.cbData)
    finally:
        ctypes.windll.kernel32.LocalFree(blob_out.pbData)


def mask_api_key(key: str) -> str:
    s = (key or "").strip()
    if not s:
        return ""
    if len(s) <= 8:
        return "•" * len(s)
    return f"{s[:4]}{'•' * 12}{s[-4:]}"


def _ensure_secrets_dir() -> None:
    _SECRETS_DIR.mkdir(parents=True, exist_ok=True)
    if sys.platform == "win32":
        _set_windows_hidden(_SECRETS_DIR)
    else:
        try:
            os.chmod(_SECRETS_DIR, 0o700)
        except OSError:
            pass


def save_gemini_api_key(api_key: str) -> Dict[str, object]:
    cleaned = (api_key or "").strip()
    if not cleaned:
        raise ValueError("API key cannot be empty.")
    _ensure_secrets_dir()
    encrypted = _dpapi_encrypt(cleaned.encode("utf-8"))
    fd, tmp_path = tempfile.mkstemp(dir=str(_SECRETS_DIR), suffix=".tmp")
    try:
        if sys.platform != "win32":
            try:
                os.chmod(tmp_path, 0o600)
            except OSError:
                pass
        with os.fdopen(fd, "wb") as f:
            f.write(encrypted)
        if _GEMINI_KEY_FILE.exists() and sys.platform == "win32":
            # Clear hidden attribute briefly on target if needed so os.replace succeeds cleanly
            try:
                ctypes.windll.kernel32.SetFileAttributesW(str(_GEMINI_KEY_FILE), 0x80)
            except Exception:
                pass
        os.replace(tmp_path, str(_GEMINI_KEY_FILE))
        _set_windows_hidden(_GEMINI_KEY_FILE)
    except Exception:
        if os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
        raise
    return {"configured": True, "masked": mask_api_key(cleaned)}


def load_gemini_api_key() -> Optional[str]:
    if not _GEMINI_KEY_FILE.is_file():
        return None
    try:
        raw = _GEMINI_KEY_FILE.read_bytes()
        key = _dpapi_decrypt(raw).decode("utf-8").strip()
        return key or None
    except Exception:
        return None


def delete_gemini_api_key() -> None:
    if _GEMINI_KEY_FILE.exists():
        try:
            if sys.platform == "win32":
                ctypes.windll.kernel32.SetFileAttributesW(str(_GEMINI_KEY_FILE), 0x80)
            _GEMINI_KEY_FILE.unlink()
        except OSError:
            pass


def get_gemini_api_key_status() -> Dict[str, object]:
    key = load_gemini_api_key()
    if not key:
        return {"configured": False, "masked": ""}
    return {"configured": True, "masked": mask_api_key(key)}
