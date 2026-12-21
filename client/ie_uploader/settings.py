"""Per-user settings. Desktop codes and recent credentials go to the OS keyring, never to settings.json."""
from __future__ import annotations

import hashlib
import json
import os
import sys
from pathlib import Path

import keyring

from .watermark import POSITIONS

SERVICE = "IE-PHOTO Uploader"
MAX_RECENT = 8


def data_dir() -> Path:
    if sys.platform == "win32":
        base = Path(os.environ.get("APPDATA", Path.home()))
    elif sys.platform == "darwin":
        base = Path.home() / "Library" / "Application Support"
    else:
        base = Path(os.environ.get("XDG_DATA_HOME", Path.home() / ".local" / "share"))
    path = base / SERVICE
    path.mkdir(parents=True, exist_ok=True)
    return path


def _bundled_logo_path() -> Path:
    return Path(__file__).resolve().parent / "assets" / "watermark.png"


def _sanitize_recent(raw_list) -> list[dict[str, str]]:
    if not isinstance(raw_list, list):
        return []
    out: list[dict[str, str]] = []
    seen: set[str] = set()
    for item in raw_list:
        if not isinstance(item, dict):
            continue
        eid = item.get("id")
        label = item.get("label")
        if isinstance(eid, str) and eid and isinstance(label, str) and label.strip() and eid not in seen:
            seen.add(eid)
            out.append({"id": eid, "label": label.strip()})
            if len(out) >= MAX_RECENT:
                break
    return out


class Settings:
    def __init__(self, directory: Path | None = None):
        self.dir = Path(directory) if directory else data_dir()
        self.file = self.dir / "settings.json"
        self.logo_cache_file = self.dir / "watermark-cache.png"
        try:
            raw = json.loads(self.file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            raw = {}
        if not isinstance(raw, dict):
            raw = {}
        uploader = raw.get("uploader", "")
        self.uploader = uploader if isinstance(uploader, str) else ""
        position = raw.get("position")
        self.position = position if isinstance(position, str) and position in POSITIONS else "top-left"
        try:
            opacity = raw.get("opacity", 100)
            if isinstance(opacity, bool):
                raise ValueError
            self.opacity = max(10, min(100, int(opacity)))
        except (TypeError, ValueError, OverflowError):
            self.opacity = 100
        self.recent_events: list[dict[str, str]] = _sanitize_recent(raw.get("recent_events"))
        self.code = keyring.get_password(SERVICE, "desktop-code") or ""

    def _write_json(self) -> None:
        self.dir.mkdir(parents=True, exist_ok=True)
        payload = {
            "uploader": self.uploader,
            "position": self.position,
            "opacity": self.opacity,
            "recent_events": self.recent_events,
        }
        self.file.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")

    def save(self, code: str, uploader: str, position: str, opacity: int) -> None:
        self.code, self.uploader, self.position, self.opacity = code.strip(), uploader.strip(), position, int(opacity)
        keyring.set_password(SERVICE, "desktop-code", self.code)
        self._write_json()

    def add_recent(self, label: str, code: str) -> str:
        """Remember a recently connected event/share link (label in JSON, secret code in OS keyring)."""
        clean_code = code.strip()
        clean_label = (label or "").strip() or "งานล่าสุด"
        if not clean_code:
            return ""
        eid = hashlib.sha256(clean_code.encode("utf-8")).hexdigest()[:12]
        keyring.set_password(SERVICE, f"recent-{eid}", clean_code)
        self.recent_events = [{"id": eid, "label": clean_label}] + [
            item for item in self.recent_events if item["id"] != eid
        ]
        self.recent_events = self.recent_events[:MAX_RECENT]
        self._write_json()
        return eid

    def get_recent_code(self, event_id: str) -> str:
        if not event_id:
            return ""
        return keyring.get_password(SERVICE, f"recent-{event_id}") or ""

    def save_logo_cache(self, logo_bytes: bytes) -> None:
        if not logo_bytes:
            return
        try:
            self.dir.mkdir(parents=True, exist_ok=True)
            self.logo_cache_file.write_bytes(logo_bytes)
        except OSError:
            pass

    def load_offline_logo(self) -> bytes | None:
        for candidate in (self.logo_cache_file, _bundled_logo_path()):
            try:
                if candidate.is_file():
                    return candidate.read_bytes()
            except OSError:
                continue
        return None
