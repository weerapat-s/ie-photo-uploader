"""Watermark in a process pool, upload in threads (or export locally), never more than max_pending in memory."""
from __future__ import annotations

import hashlib
import os
import tempfile
import threading
import time
from collections.abc import Iterable
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor
from concurrent.futures.process import BrokenProcessPool
from dataclasses import dataclass, field
from pathlib import Path

from . import watermark
from .state import State
from .uploader import AuthError, TransientError, UploadResult

MAX_PAUSES = 5
POOL_DEAD_MSG = "โปรแกรมใส่ลายน้ำหยุดทำงาน (หน่วยความจำอาจไม่พอ)"
GIVE_UP_MSG = "เชื่อมต่อเซิร์ฟเวอร์ไม่ได้ ลองใหม่ภายหลัง"


@dataclass
class RunSettings:
    uploader: str
    sport: str
    position: str
    opacity: int
    colour: str
    logo: bytes


@dataclass
class Event:
    kind: str                 # progress | failed | paused | auth_error | finished
    done: int = 0
    total: int = 0
    message: str = ""
    path: str = ""
    uploaded: int = 0
    skipped: int = 0
    failed_count: int = 0
    elapsed: float = 0.0


@dataclass
class Summary:
    total: int = 0
    uploaded: int = 0
    skipped: int = 0
    failed: list = field(default_factory=list)   # [(path, error)]
    auth_error: bool = False
    stopped: bool = False
    seconds: float = 0.0
    error: str = ""
    output_dir: str = ""


def _is_supported_file(path: Path) -> bool:
    return path.is_file() and not path.name.startswith(".") and path.suffix.lower() in watermark.FORMATS


def scan(folder) -> list[Path]:
    root = Path(folder)
    files = [p for p in root.rglob("*") if _is_supported_file(p)]
    return sorted(files, key=lambda p: (len(p.relative_to(root).parts), str(p.relative_to(root)).lower()))


def scan_paths(paths: Iterable[Path | str]) -> list[Path]:
    """Scan any combination of folders (recursively) and individual image files, deduplicated."""
    collected: list[Path] = []
    seen: set[str] = set()

    def add(p: Path) -> None:
        try:
            key = os.path.normcase(str(p.resolve()))
        except OSError:
            key = os.path.normcase(str(p))
        if key not in seen:
            seen.add(key)
            collected.append(p)

    for raw in paths:
        p = Path(raw)
        if p.is_dir():
            for child in scan(p):
                add(child)
        elif _is_supported_file(p):
            add(p)
    return collected


def sha256_file(path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def count_seen(files: list[Path], state: State, stop: threading.Event | None = None) -> tuple[int, int]:
    """Return (already_sent_count, new_to_send_count) for pre-flight summary before starting."""
    done = state.done_set()
    if not done:
        return 0, len(files)
    already = 0
    pending = 0
    for p in files:
        if stop is not None and stop.is_set():
            break
        try:
            if sha256_file(p) in done:
                already += 1
            else:
                pending += 1
        except OSError:
            pending += 1
    return already, pending


def _work(path: str, done: frozenset, logo: bytes, position: str, opacity: int, colour: str):
    """Runs in a worker process. Returns (sha, temp_file_or_None)."""
    sha = sha256_file(path)
    if sha in done:
        return sha, None
    data, ext = watermark.apply(path, logo, position, opacity, colour)
    fd, tmp = tempfile.mkstemp(prefix="iephoto-", suffix=ext)
    with os.fdopen(fd, "wb") as f:
        f.write(data)
    return sha, tmp


def _work_export(path: str, logo: bytes, position: str, opacity: int, colour: str):
    """Runs in a worker process for offline export. Returns (encoded_bytes, out_ext)."""
    return watermark.apply(path, logo, position, opacity, colour)


class Pipeline:
    def __init__(self, client, state: State, settings: RunSettings, workers: int | None = None,
                 upload_threads: int = 3, max_pending: int = 12, on_event=lambda e: None,
                 pool_factory=ProcessPoolExecutor, pause_seconds: float = 60):
        self.client = client
        self.state = state
        self.s = settings
        self.workers = workers or min(max(1, (os.cpu_count() or 2) - 1), 4)
        self.upload_threads = upload_threads
        self.max_pending = max_pending
        self.emit = on_event
        self.pool_factory = pool_factory
        self.pause_seconds = pause_seconds

    def _pause(self, stop: threading.Event, abort: threading.Event) -> None:
        """Sleep pause_seconds in 0.2s slices; wake early on stop or abort."""
        deadline = time.monotonic() + self.pause_seconds
        while not (stop.is_set() or abort.is_set()):
            left = deadline - time.monotonic()
            if left <= 0:
                return
            time.sleep(min(0.2, left))

    def run(self, files: list[Path], stop: threading.Event) -> Summary:
        summary = Summary(total=len(files))
        started = time.monotonic()
        try:
            self._run(files, stop, summary, started)
        finally:
            summary.stopped = stop.is_set()
            summary.seconds = time.monotonic() - started
            self.emit(Event("finished", done=summary.uploaded, total=summary.total,
                            uploaded=summary.uploaded, skipped=summary.skipped,
                            failed_count=len(summary.failed), elapsed=summary.seconds))
        return summary

    def _run(self, files: list[Path], stop: threading.Event, summary: Summary, started: float) -> None:
        lock = threading.Lock()
        slots = threading.Semaphore(self.max_pending)
        abort = threading.Event()
        done = self.state.done_set()
        seen_in_run: set[str] = set()

        def progress():
            n = summary.uploaded + summary.skipped + len(summary.failed)
            self.emit(Event(
                "progress", done=n, total=summary.total,
                uploaded=summary.uploaded, skipped=summary.skipped,
                failed_count=len(summary.failed), elapsed=time.monotonic() - started,
            ))

        def fail(path, message):
            with lock:
                summary.failed.append((str(path), message))
            self.emit(Event("failed", path=str(path), message=message))
            progress()

        def upload_one(path: Path, sha: str, tmp: str):
            try:
                try:
                    with open(tmp, "rb") as f:
                        data = f.read()
                except Exception as exc:
                    fail(path, f"อ่านไฟล์ชั่วคราวไม่ได้: {exc}")
                    return
                pauses = 0
                res = None
                while not (stop.is_set() or abort.is_set()):
                    try:
                        res = self.client.upload(data, path.name, sha, self.s.uploader, self.s.sport, self.s.position)
                        break
                    except TransientError as exc:
                        if pauses >= MAX_PAUSES:
                            res = UploadResult(ok=False, error=GIVE_UP_MSG)
                            break
                        pauses += 1
                        self.emit(Event("paused", message=f"เชื่อมต่อไม่ได้ ({exc}) จะลองใหม่อัตโนมัติ"))
                        self._pause(stop, abort)
                    except AuthError as exc:
                        abort.set()
                        with lock:
                            summary.auth_error = True
                        self.emit(Event("auth_error", message=str(exc)))
                        return
                    except Exception as exc:
                        res = UploadResult(ok=False, error=f"{type(exc).__name__}: {exc}")
                        break
                if res is None:
                    return
                if res.ok:
                    with lock:
                        try:
                            self.state.mark(sha, res.name or "")
                        except Exception:
                            pass
                        summary.uploaded += 1
                    progress()
                else:
                    fail(path, res.error or "ไม่ทราบสาเหตุ")
            except Exception as exc:                 # never let a worker thread die silently
                try:
                    fail(path, f"{type(exc).__name__}: {exc}")
                except Exception:
                    pass
            finally:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass
                slots.release()

        with self.pool_factory(max_workers=self.workers) as pool, \
                ThreadPoolExecutor(max_workers=self.upload_threads) as uploads:
            pending_uploads = []

            def on_processed(path: Path, fut):
                try:
                    sha, tmp = fut.result()
                except BrokenProcessPool:
                    abort.set()
                    slots.release()
                    fail(path, POOL_DEAD_MSG)
                    return
                except Exception as exc:          # unreadable / unsupported image
                    slots.release()
                    fail(path, f"เปิดรูปไม่ได้: {exc}")
                    return
                try:
                    if tmp is not None:
                        with lock:
                            duplicate = sha in seen_in_run
                            seen_in_run.add(sha)
                        if duplicate:
                            try:
                                os.unlink(tmp)
                            except OSError:
                                pass
                            tmp = None
                    if tmp is None:
                        with lock:
                            summary.skipped += 1
                        slots.release()
                        progress()
                        return
                    pending_uploads.append(uploads.submit(upload_one, path, sha, tmp))
                except Exception as exc:
                    try:
                        os.unlink(tmp)
                    except (OSError, TypeError):
                        pass
                    slots.release()
                    fail(path, f"{type(exc).__name__}: {exc}")

            for idx, path in enumerate(files):
                while not slots.acquire(timeout=0.2):
                    if stop.is_set() or abort.is_set():
                        break
                else:
                    if stop.is_set() or abort.is_set():
                        slots.release()
                        break
                    try:
                        fut = pool.submit(_work, str(path), done, self.s.logo, self.s.position, self.s.opacity, self.s.colour)
                    except BrokenProcessPool:
                        abort.set()
                        slots.release()
                        for rest in files[idx:]:
                            fail(rest, POOL_DEAD_MSG)
                        break
                    fut.add_done_callback(lambda f, p=path: on_processed(p, f))
                    continue
                break
            pool.shutdown(wait=True)
            for f in list(pending_uploads):
                try:
                    f.result()
                except Exception:
                    pass


class ExportPipeline:
    """Offline mode: apply watermarks in parallel and write copies to a local output folder."""

    def __init__(self, out_dir: Path, settings: RunSettings, workers: int | None = None,
                 max_pending: int = 8, on_event=lambda e: None, pool_factory=ProcessPoolExecutor):
        self.out_dir = Path(out_dir)
        self.s = settings
        self.workers = workers or min(max(1, (os.cpu_count() or 2) - 1), 4)
        self.max_pending = max_pending
        self.emit = on_event
        self.pool_factory = pool_factory

    def _unique_dest(self, src: Path, out_ext: str, reserved: set[str]) -> Path:
        stem = src.stem
        candidate = self.out_dir / f"{stem}{out_ext}"
        n = 2
        while os.path.normcase(str(candidate)) in reserved or candidate.exists():
            candidate = self.out_dir / f"{stem}_{n}{out_ext}"
            n += 1
        reserved.add(os.path.normcase(str(candidate)))
        return candidate

    def run(self, files: list[Path], stop: threading.Event) -> Summary:
        summary = Summary(total=len(files), output_dir=str(self.out_dir))
        started = time.monotonic()
        self.out_dir.mkdir(parents=True, exist_ok=True)
        lock = threading.Lock()
        slots = threading.Semaphore(self.max_pending)
        reserved: set[str] = set()

        def progress():
            n = summary.uploaded + len(summary.failed)
            self.emit(Event(
                "progress", done=n, total=summary.total,
                uploaded=summary.uploaded, skipped=0,
                failed_count=len(summary.failed), elapsed=time.monotonic() - started,
            ))

        def fail(path: Path, message: str):
            with lock:
                summary.failed.append((str(path), message))
            self.emit(Event("failed", path=str(path), message=message))
            progress()

        try:
            with self.pool_factory(max_workers=self.workers) as pool:
                def on_done(path: Path, fut):
                    try:
                        data, out_ext = fut.result()
                        with lock:
                            dest = self._unique_dest(path, out_ext, reserved)
                        dest.write_bytes(data)
                        with lock:
                            summary.uploaded += 1
                        progress()
                    except BrokenProcessPool:
                        fail(path, POOL_DEAD_MSG)
                    except Exception as exc:
                        fail(path, f"ส่งออกไม่สำเร็จ: {exc}")
                    finally:
                        slots.release()

                for idx, path in enumerate(files):
                    while not slots.acquire(timeout=0.2):
                        if stop.is_set():
                            break
                    else:
                        if stop.is_set():
                            slots.release()
                            break
                        try:
                            fut = pool.submit(_work_export, str(path), self.s.logo, self.s.position, self.s.opacity, self.s.colour)
                        except BrokenProcessPool:
                            slots.release()
                            for rest in files[idx:]:
                                fail(rest, POOL_DEAD_MSG)
                            break
                        fut.add_done_callback(lambda f, p=path: on_done(p, f))
                        continue
                    break
                pool.shutdown(wait=True)
        finally:
            summary.stopped = stop.is_set()
            summary.seconds = time.monotonic() - started
            self.emit(Event(
                "finished", done=summary.uploaded, total=summary.total,
                uploaded=summary.uploaded, skipped=0,
                failed_count=len(summary.failed), elapsed=summary.seconds,
            ))
        return summary
