"""IE-PHOTO Uploader window."""
from __future__ import annotations

import hashlib
import os
import queue
import subprocess
import sys
import threading
import webbrowser
from pathlib import Path
import tkinter as tk
from tkinter import filedialog, messagebox

import customtkinter as ctk
from tkinterdnd2 import DND_FILES, TkinterDnD
from PIL import Image, ImageOps

from . import __version__, updater, watermark
from .pipeline import (
    ExportPipeline,
    Pipeline,
    RunSettings,
    Summary,
    count_seen,
    scan_paths,
)
from .settings import Settings
from .state import State, state_path
from .uploader import (
    AUTH_MESSAGES,
    PUBLIC_URL,
    AuthError,
    Client,
    TransientError,
    explain_bad_link,
    parse_credential,
    pick_base_url,
)

PREVIEW_SOURCE_PX = 1600      # longest side of the cached preview source
PREVIEW_DEBOUNCE_MS = 220
LOGO_MISMATCH = "โลโก้จากเซิร์ฟเวอร์ไม่ตรงกัน ลองเชื่อมต่อใหม่"

# --- look & feel: IE-PHOTO Studio palette ---
BG = "#fcf8f5"
CARD = "#ffffff"
LINE = "#eadfd9"
SOFT = "#f4ece8"
INK = "#2d2937"
MUTED = "#6f6880"
PINK = "#c93a62"
PINK_HOVER = "#b32f55"
PINK_PALE = "#fff0f4"
PINK_OFF = "#e6c3cd"
PEACH = "#ffcfa8"
MINT = "#c9ecdc"
MINT_INK = "#1f6b4a"
ERR_BG = "#fde7ec"
CONN_STYLES = {
    "idle": (SOFT, MUTED), "busy": (SOFT, INK), "ok": (MINT, MINT_INK), "error": (ERR_BG, PINK),
}


def thai_font_family(root) -> str:
    """First installed family that has good Thai glyphs; falls back to Tk's default."""
    from tkinter import font as tkfont
    wanted = {
        "win32": ("Leelawadee UI", "Tahoma", "Segoe UI"),
        "darwin": ("Thonburi", "Ayuthaya", "Helvetica Neue"),
    }.get(sys.platform, ("Noto Sans Thai", "Loma", "DejaVu Sans"))
    have = set(tkfont.families(root))
    return next((f for f in wanted if f in have), "TkDefaultFont")


def short_path(path, limit: int = 44) -> str:
    text = str(path)
    return text if len(text) <= limit else "…" + text[-(limit - 1):]


def format_bytes(total: int) -> str:
    if total < 1024:
        return f"{total} B"
    if total < 1024 * 1024:
        return f"{total / 1024:.1f} KB"
    if total < 1024 * 1024 * 1024:
        return f"{total / (1024 * 1024):.1f} MB"
    return f"{total / (1024 * 1024 * 1024):.2f} GB"


def format_eta(seconds: float) -> str:
    sec = max(1, int(round(seconds)))
    if sec < 60:
        return f"~{sec} วินาที"
    mins, rem = divmod(sec, 60)
    if mins < 60:
        return f"~{mins} นาที {rem} วินาที" if rem else f"~{mins} นาที"
    hrs, mins = divmod(mins, 60)
    return f"~{hrs} ชม. {mins} นาที"


def play_done_chime(root) -> None:
    try:
        if sys.platform == "win32":
            import winsound
            winsound.MessageBeep(winsound.MB_ICONASTERISK)
        else:
            root.bell()
    except Exception:
        pass


def open_local_folder(path: str) -> None:
    try:
        if sys.platform == "win32":
            os.startfile(path)
        elif sys.platform == "darwin":
            subprocess.Popen(["open", path])
        else:
            subprocess.Popen(["xdg-open", path])
    except Exception:
        pass


POS_LABELS = {
    "top-left": "ซ้ายบน", "top-center": "กลางบน", "top-right": "ขวาบน",
    "middle-left": "ซ้ายกลาง", "center": "กลาง", "middle-right": "ขวากลาง",
    "bottom-left": "ซ้ายล่าง", "bottom-center": "กลางล่าง", "bottom-right": "ขวาล่าง",
}


class PositionPicker(ctk.CTkFrame):
    """3x3 grid that looks like a photo: click where the watermark should go."""

    def __init__(self, master, labels: dict, command, font):
        super().__init__(master, fg_color=SOFT, border_width=1, border_color=LINE, corner_radius=12)
        self._command = command
        self._cells = {}
        self._value = next(iter(labels.values()))
        for i, label in enumerate(labels.values()):
            cell = ctk.CTkButton(self, text="", width=52, height=30, corner_radius=8, font=font,
                                 fg_color=CARD, hover_color=PEACH, border_width=1, border_color=LINE,
                                 command=lambda lab=label: self._pick(lab))
            cell.grid(row=i // 3, column=i % 3, padx=3, pady=3)
            self._cells[label] = cell
        self._paint()

    def _paint(self):
        for label, cell in self._cells.items():
            on = label == self._value
            cell.configure(fg_color=PINK if on else CARD, hover_color=PINK_HOVER if on else PEACH,
                           text="●" if on else "", text_color="#ffffff")

    def _pick(self, label):
        self._value = label
        self._paint()
        if self._command:
            self._command(label)

    def get(self) -> str:
        return self._value

    def set(self, label: str) -> None:
        if label in self._cells:
            self._value = label
            self._paint()


class App(ctk.CTk, TkinterDnD.DnDWrapper):
    def __init__(self):
        super().__init__()
        self.TkdndVersion = TkinterDnD._require(self)
        ctk.set_appearance_mode("light")
        self.title(f"IE-PHOTO Uploader {__version__}")
        self.geometry("1120x800")
        self.minsize(920, 720)
        self.configure(fg_color=BG)
        self.settings = Settings()
        self.events: queue.Queue = queue.Queue()
        self.stop = threading.Event()
        self._prescan_stop = threading.Event()
        self._prescan_token = 0
        self.client = None
        self.config_data = None
        self.logo: bytes | None = self.settings.load_offline_logo()
        self.sources: list[Path] = []
        self.files: list[Path] = []
        self.failed_paths: list[Path] = []
        self.last_run_mode: str = "upload"
        self.last_export_dir: str = ""
        self.running = False
        self._colour_choice: str = "black"
        self._colour_locked: bool = False
        self._zoom_watermark: bool = False
        self._preview_index: int = 0
        self._preview_src: Image.Image | None = None
        self._preview_src_path: Path | None = None
        self._preview_job = None
        self._preview_img = None
        self._recent_map: dict[str, str] = {}
        self._build()
        self.protocol("WM_DELETE_WINDOW", self._on_close)
        self.after(100, self._drain)
        threading.Thread(target=lambda: self.events.put(("update", updater.check(__version__))), daemon=True).start()
        if self.settings.code and self.settings.uploader:
            self.after(250, self._connect)

    # ---------- layout helpers ----------
    def _card(self, parent, step: int | str, title: str) -> ctk.CTkFrame:
        card = ctk.CTkFrame(parent, fg_color=CARD, border_width=1, border_color=LINE, corner_radius=16)
        head = ctk.CTkFrame(card, fg_color="transparent")
        head.pack(fill="x", padx=16, pady=(12, 4))
        if isinstance(step, int):
            ctk.CTkLabel(head, text=str(step), width=26, height=26, corner_radius=13, fg_color=PINK,
                         text_color="#ffffff", font=self.f_small_bold).pack(side="left")
            ctk.CTkLabel(head, text=title, text_color=INK, font=self.f_h2).pack(side="left", padx=10)
        else:
            ctk.CTkLabel(head, text=f"{step}  {title}", text_color=INK, font=self.f_h2).pack(side="left")
        return card

    def _field(self, parent, text: str):
        ctk.CTkLabel(parent, text=text, text_color=MUTED, font=self.f_small, anchor="w").pack(
            fill="x", padx=16, pady=(6, 2))

    def _entry(self, parent, var, secret: bool = False, pack: bool = True) -> ctk.CTkEntry:
        entry = ctk.CTkEntry(parent, textvariable=var, height=36, corner_radius=10,
                             fg_color=SOFT, border_color=LINE, text_color=INK,
                             font=self.f_body, show="•" if secret else "")
        if pack:
            entry.pack(fill="x", padx=16)
        self._enable_clipboard(entry)
        return entry

    @staticmethod
    def _enable_clipboard(entry: ctk.CTkEntry) -> None:
        """Ctrl+C/V/X/A that also work with a Thai keyboard layout, plus a right-click menu."""
        inner = entry._entry
        actions = {86: "<<Paste>>", 67: "<<Copy>>", 88: "<<Cut>>"}      # V, C, X

        def ctrl_key(ev):
            if ev.keycode in actions:
                inner.event_generate(actions[ev.keycode])
                return "break"
            if ev.keycode == 65:                                        # A
                inner.select_range(0, "end")
                inner.icursor("end")
                return "break"
            return None

        if sys.platform != "darwin":
            inner.bind("<Control-KeyPress>", ctrl_key)

        menu = tk.Menu(inner, tearoff=0)
        menu.add_command(label="วาง", command=lambda: inner.event_generate("<<Paste>>"))
        menu.add_command(label="คัดลอก", command=lambda: inner.event_generate("<<Copy>>"))
        menu.add_command(label="ตัด", command=lambda: inner.event_generate("<<Cut>>"))
        menu.add_separator()
        menu.add_command(label="เลือกทั้งหมด", command=lambda: (inner.select_range(0, "end"), inner.icursor("end")))

        def popup(ev):
            inner.focus_set()
            menu.tk_popup(ev.x_root, ev.y_root)
            return "break"

        inner.bind("<Button-3>", popup)
        if sys.platform == "darwin":
            inner.bind("<Button-2>", popup)

    def _build(self):
        family = thai_font_family(self)

        def mk(size, weight="normal"):
            return ctk.CTkFont(family=family, size=size, weight=weight)

        self.f_title, self.f_h2 = mk(24, "bold"), mk(16, "bold")
        self.f_body, self.f_small, self.f_small_bold = mk(14), mk(13), mk(13, "bold")
        self.f_big = mk(16, "bold")

        self.grid_columnconfigure(1, weight=1)
        self.grid_rowconfigure(1, weight=1)

        # --- header ---
        header = ctk.CTkFrame(self, fg_color="transparent")
        header.grid(row=0, column=0, columnspan=2, sticky="ew", padx=24, pady=(14, 8))
        ctk.CTkLabel(header, text="◆", text_color=PINK, font=mk(28, "bold")).pack(side="left")
        titles = ctk.CTkFrame(header, fg_color="transparent")
        titles.pack(side="left", padx=10)
        ctk.CTkLabel(titles, text="IE-PHOTO Uploader", text_color=INK, font=self.f_title, anchor="w").pack(anchor="w")
        ctk.CTkLabel(titles, text="ใส่ลายน้ำบนเครื่องของคุณ แล้วส่งขึ้นคลังภาพ หรือเซฟลงเครื่องแบบ Offline",
                     text_color=MUTED, font=self.f_small, anchor="w").pack(anchor="w")
        ctk.CTkLabel(header, text=f"v{__version__}", text_color=MUTED, font=self.f_small).pack(side="right")
        self.update_btn = ctk.CTkButton(header, text="", height=32, corner_radius=16, fg_color=PEACH,
                                        hover_color="#ffbf8a", text_color=INK, font=self.f_small_bold,
                                        command=self._open_update)
        self._update = None
        self._updating = False

        # --- left column: 1 connect, 2 watermark, summary card ---
        left = ctk.CTkFrame(self, fg_color="transparent", width=390)
        left.grid(row=1, column=0, sticky="nsew", padx=(24, 12), pady=(0, 20))
        left.grid_propagate(False)

        # Card 1: Connect
        c1 = self._card(left, 1, "เชื่อมต่องาน")
        c1.pack(fill="x", pady=(0, 10))
        self._field(c1, "ลิงก์งาน ลิงก์แชร์ (/s/) หรือ รหัสงาน")
        code_row = ctk.CTkFrame(c1, fg_color="transparent")
        code_row.pack(fill="x", padx=16)
        self.code_var = ctk.StringVar(value=self.settings.code)
        self.code_entry = self._entry(code_row, self.code_var, pack=False)
        self.code_entry.pack(side="left", fill="x", expand=True)
        self.paste_btn = ctk.CTkButton(code_row, text="วาง", width=56, height=36, corner_radius=10,
                                       font=self.f_small_bold, fg_color=SOFT, hover_color=PEACH,
                                       text_color=INK, border_width=1, border_color=LINE,
                                       command=self._paste_code)
        self.paste_btn.pack(side="left", padx=(6, 0))

        # Recent events picker (shown when recent history exists)
        self.recent_wrap = ctk.CTkFrame(c1, fg_color="transparent")
        ctk.CTkLabel(self.recent_wrap, text="งานล่าสุด", text_color=MUTED, font=self.f_small, anchor="w").pack(
            fill="x", pady=(6, 2))
        self.recent_menu = ctk.CTkOptionMenu(self.recent_wrap, values=["—"], command=self._pick_recent,
                                             height=32, corner_radius=10, font=self.f_small, dropdown_font=self.f_small,
                                             fg_color=SOFT, button_color=LINE, button_hover_color=PEACH,
                                             text_color=INK, dropdown_fg_color=CARD, dropdown_text_color=INK,
                                             dropdown_hover_color=PINK_PALE, anchor="w")
        self.recent_menu.pack(fill="x")
        self._refresh_recent_menu()

        self._field(c1, "ชื่อช่างภาพ (ชื่อโฟลเดอร์ที่รูปจะไปอยู่ เช่น สมชาย ใจดี)")
        self.name_var = ctk.StringVar(value=self.settings.uploader)
        self._entry(c1, self.name_var)
        self.connect_btn = ctk.CTkButton(c1, text="เชื่อมต่อ", height=38, corner_radius=10, font=self.f_body,
                                         fg_color=CARD, hover_color=PINK_PALE, text_color=PINK,
                                         border_width=2, border_color=PINK, command=self._connect)
        self.connect_btn.pack(fill="x", padx=16, pady=(10, 6))
        self.event_label = ctk.CTkLabel(c1, text="", font=self.f_small, corner_radius=10,
                                        wraplength=330, justify="left", anchor="w")
        self.event_label.pack(fill="x", padx=16, pady=(0, 12))
        self._set_connection("ยังไม่ได้เชื่อมต่อ (หรือใช้โหมดเซฟลงเครื่อง Offline ได้เลย)", "idle")

        # Card 2: Watermark
        c2 = self._card(left, 2, "ตั้งค่าลายน้ำ")
        c2.pack(fill="x", pady=(0, 10))
        self._field(c2, "กีฬา / ปลายทาง")
        self.sport_menu = ctk.CTkOptionMenu(c2, values=["— (โหมด Offline)"], command=lambda _: self._on_sport_change(),
                                            height=36, corner_radius=10, font=self.f_body, dropdown_font=self.f_body,
                                            fg_color=SOFT, button_color=PEACH, button_hover_color=PINK_OFF,
                                            text_color=INK, dropdown_fg_color=CARD, dropdown_text_color=INK,
                                            dropdown_hover_color=PINK_PALE, anchor="w")
        self.sport_menu.pack(fill="x", padx=16)

        # Dedicated Black / White colour toggle
        colour_head = ctk.CTkFrame(c2, fg_color="transparent")
        colour_head.pack(fill="x", padx=16, pady=(8, 3))
        ctk.CTkLabel(colour_head, text="สีลายน้ำ", text_color=MUTED, font=self.f_small).pack(side="left")
        self.colour_label = ctk.CTkLabel(colour_head, text="เลือกเองได้", text_color=MUTED, font=self.f_small)
        self.colour_label.pack(side="right")

        colour_row = ctk.CTkFrame(c2, fg_color="transparent")
        colour_row.pack(fill="x", padx=16)
        self.btn_black = ctk.CTkButton(colour_row, text="● สีดำ", height=34, corner_radius=10,
                                       font=self.f_small_bold, command=lambda: self._pick_colour("black"))
        self.btn_black.pack(side="left", fill="x", expand=True, padx=(0, 4))
        self.btn_white = ctk.CTkButton(colour_row, text="○ สีขาว", height=34, corner_radius=10,
                                       font=self.f_small_bold, command=lambda: self._pick_colour("white"))
        self.btn_white.pack(side="left", fill="x", expand=True, padx=(4, 0))
        self._paint_colour_buttons()

        pos_row = ctk.CTkFrame(c2, fg_color="transparent")
        pos_row.pack(fill="x", padx=16, pady=(8, 0))
        pos_left = ctk.CTkFrame(pos_row, fg_color="transparent")
        pos_left.pack(side="left")
        ctk.CTkLabel(pos_left, text="ตำแหน่งลายน้ำ", text_color=MUTED, font=self.f_small, anchor="w").pack(anchor="w", pady=(0, 3))
        self.pos_menu = PositionPicker(pos_left, POS_LABELS, lambda _: self._refresh_preview(), self.f_body)
        self.pos_menu.set(POS_LABELS.get(self.settings.position, "ซ้ายบน"))
        self.pos_menu.pack(anchor="w")

        op_right = ctk.CTkFrame(pos_row, fg_color="transparent")
        op_right.pack(side="left", fill="x", expand=True, padx=(14, 0))
        op_head = ctk.CTkFrame(op_right, fg_color="transparent")
        op_head.pack(fill="x")
        ctk.CTkLabel(op_head, text="ความเข้ม", text_color=MUTED, font=self.f_small).pack(side="left")
        self.opacity_label = ctk.CTkLabel(op_head, text=f"{self.settings.opacity}%", text_color=INK,
                                          font=self.f_small_bold)
        self.opacity_label.pack(side="right")
        self.opacity = ctk.CTkSlider(op_right, from_=10, to=100, number_of_steps=18, height=18,
                                     progress_color=PINK, button_color=PINK, button_hover_color=PINK_HOVER,
                                     fg_color=SOFT, command=self._on_opacity)
        self.opacity.set(self.settings.opacity)
        self.opacity.pack(fill="x", pady=(10, 4))
        ctk.CTkLabel(op_right, text="ปรับแล้วดูตัวอย่าง\nได้ทันทีทางขวา", text_color=MUTED,
                     font=self.f_small, justify="left", anchor="w").pack(anchor="w", pady=(4, 0))
        ctk.CTkFrame(c2, fg_color="transparent", height=12).pack()

        # Card 3 (Left bottom): Batch & Connection Summary
        c3 = self._card(left, "📊", "สรุปคิวรูปภาพ")
        c3.pack(fill="both", expand=True)
        self.summary_count = ctk.CTkLabel(c3, text="ยังไม่ได้เลือกรูป", text_color=INK,
                                          font=self.f_body, anchor="w", justify="left")
        self.summary_count.pack(fill="x", padx=16, pady=(4, 2))
        self.summary_prescan = ctk.CTkLabel(c3, text="ลากโฟลเดอร์หรือเลือกหลายไฟล์มาวางได้เลย",
                                            text_color=MUTED, font=self.f_small, anchor="w",
                                            wraplength=340, justify="left")
        self.summary_prescan.pack(fill="x", padx=16, pady=(0, 6))
        self.summary_lane = ctk.CTkLabel(c3, text="ช่องทาง: รอเชื่อมต่อ (พร้อมใช้งานโหมด Offline)",
                                         text_color=MUTED, font=self.f_small, anchor="w",
                                         wraplength=340, justify="left")
        self.summary_lane.pack(fill="x", padx=16, pady=(0, 12))

        # --- right column: Step 3 photos + preview + upload/export ---
        right = self._card(self, 3, "รูปของคุณ")
        right.grid(row=1, column=1, sticky="nsew", padx=(8, 24), pady=(0, 20))

        # Drop zone with dual pick + queue controls
        self.drop_zone = ctk.CTkFrame(right, fg_color=PINK_PALE, border_width=2, border_color=PEACH,
                                      corner_radius=14)
        self.drop_zone.pack(fill="x", padx=16, pady=(4, 10))
        self.drop = ctk.CTkLabel(self.drop_zone, text="ลากโฟลเดอร์ หรือหลายรูปมาวางที่นี่", text_color=INK, font=self.f_big)
        self.drop.pack(pady=(12, 2))
        self.drop_sub = ctk.CTkLabel(self.drop_zone, text="รองรับการลากหลายโฟลเดอร์พร้อมกัน หรือเลือกเฉพาะบางรูป (JPG, PNG, WebP)",
                                     text_color=MUTED, font=self.f_small)
        self.drop_sub.pack()

        pick_bar = ctk.CTkFrame(self.drop_zone, fg_color="transparent")
        pick_bar.pack(pady=(8, 12))
        self.btn_pick_folder = ctk.CTkButton(pick_bar, text="📁 เลือกโฟลเดอร์", height=34, corner_radius=9,
                                             font=self.f_small_bold, fg_color=CARD, hover_color=SOFT,
                                             text_color=INK, border_width=1, border_color=LINE,
                                             command=lambda: self._choose_folder(append=False))
        self.btn_pick_folder.pack(side="left", padx=4)
        self.btn_pick_files = ctk.CTkButton(pick_bar, text="🖼️ เลือกรูปบางใบ", height=34, corner_radius=9,
                                            font=self.f_small_bold, fg_color=CARD, hover_color=SOFT,
                                            text_color=INK, border_width=1, border_color=LINE,
                                            command=lambda: self._choose_files(append=False))
        self.btn_pick_files.pack(side="left", padx=4)
        self.btn_add_queue = ctk.CTkButton(pick_bar, text="＋ เพิ่มโฟลเดอร์เข้าคิว", height=34, corner_radius=9,
                                           font=self.f_small_bold, fg_color=CARD, hover_color=PEACH,
                                           text_color=PINK, border_width=1, border_color=PINK_OFF,
                                           command=lambda: self._choose_folder(append=True))
        self.btn_add_queue.pack(side="left", padx=4)
        self.btn_clear_queue = ctk.CTkButton(pick_bar, text="ล้าง", width=64, height=34, corner_radius=9,
                                             font=self.f_small, fg_color=CARD, hover_color=ERR_BG,
                                             text_color=MUTED, border_width=1, border_color=LINE,
                                             command=self._clear_queue)
        self.btn_clear_queue.pack(side="left", padx=4)

        for w in (self.drop_zone, self.drop, self.drop_sub, pick_bar):
            for target in (w, getattr(w, "_canvas", None), getattr(w, "_label", None)):
                if target is not None:
                    target.drop_target_register(DND_FILES)
                    target.dnd_bind("<<Drop>>", self._on_drop)

        # Preview stage with multi-photo navigation & 100% watermark zoom
        stage = self.stage = ctk.CTkFrame(right, fg_color=SOFT, corner_radius=14, border_width=1, border_color=LINE)
        self._stage_size = (0, 0)

        self.preview_bar = ctk.CTkFrame(stage, fg_color=CARD, corner_radius=10, height=38)
        self.btn_prev = ctk.CTkButton(self.preview_bar, text="◀", width=36, height=28, corner_radius=8,
                                      font=self.f_small_bold, fg_color=SOFT, hover_color=PEACH,
                                      text_color=INK, command=lambda: self._step_preview(-1))
        self.btn_prev.pack(side="left", padx=(6, 4), pady=5)
        self.btn_next = ctk.CTkButton(self.preview_bar, text="▶", width=36, height=28, corner_radius=8,
                                      font=self.f_small_bold, fg_color=SOFT, hover_color=PEACH,
                                      text_color=INK, command=lambda: self._step_preview(1))
        self.btn_next.pack(side="left", padx=(0, 8), pady=5)
        self.preview_caption = ctk.CTkLabel(self.preview_bar, text="", text_color=INK, font=self.f_small, anchor="w")
        self.preview_caption.pack(side="left", fill="x", expand=True)
        self.btn_zoom = ctk.CTkButton(self.preview_bar, text="🔍 ซูมลายน้ำ 100%", width=136, height=28,
                                      corner_radius=8, font=self.f_small_bold, fg_color=SOFT,
                                      hover_color=PEACH, text_color=INK, border_width=1, border_color=LINE,
                                      command=self._toggle_zoom)
        self.btn_zoom.pack(side="right", padx=6, pady=5)

        self.preview = ctk.CTkLabel(stage, text="ตัวอย่างลายน้ำจะแสดงที่นี่\nหลังเลือกโฟลเดอร์หรือรูปภาพ",
                                    text_color=MUTED, font=self.f_body, justify="center")
        self.preview.pack(fill="both", expand=True, padx=8, pady=8)

        # Action bar: Upload + Offline Export + Stop
        bar = ctk.CTkFrame(right, fg_color="transparent")
        self.start_btn = ctk.CTkButton(bar, text="เริ่มใส่ลายน้ำ + อัปโหลด", height=46, corner_radius=12,
                                       font=self.f_big, fg_color=PINK, hover_color=PINK_HOVER,
                                       text_color="#ffffff", text_color_disabled="#ffffff",
                                       command=self._start, state="disabled")
        self.start_btn.pack(side="left", fill="x", expand=True)
        self.export_btn = ctk.CTkButton(bar, text="💾 เซฟลงเครื่อง", width=155, height=46, corner_radius=12,
                                        font=self.f_body, fg_color=CARD, hover_color=PINK_PALE,
                                        text_color=PINK, border_width=2, border_color=PINK,
                                        text_color_disabled=PINK_OFF, command=self._start_export, state="disabled")
        self.export_btn.pack(side="left", padx=(10, 0))
        self.stop_btn = ctk.CTkButton(bar, text="หยุด", width=86, height=46, corner_radius=12, font=self.f_body,
                                      fg_color=CARD, hover_color=SOFT, text_color=MUTED, border_width=1,
                                      border_color=LINE, text_color_disabled=PINK_OFF, command=self.stop.set,
                                      state="disabled")
        self.stop_btn.pack(side="left", padx=(10, 0))
        self._set_start_look(False, False)

        # Progress & status bar + post-completion quick open button
        prog = ctk.CTkFrame(right, fg_color="transparent")
        self.progress = ctk.CTkProgressBar(prog, height=11, corner_radius=6, progress_color=PINK, fg_color=SOFT)
        self.progress.set(0)
        self.progress.pack(fill="x")
        info = ctk.CTkFrame(prog, fg_color="transparent")
        info.pack(fill="x", pady=(6, 4))
        self.status = ctk.CTkLabel(info, text="พร้อมใช้งาน — เลือกรูปเพื่อเริ่มอัปโหลดหรือเซฟลงเครื่อง",
                                   text_color=MUTED, font=self.f_small, anchor="w")
        self.status.pack(side="left", fill="x", expand=True)
        self.open_result_btn = ctk.CTkButton(info, text="", height=28, corner_radius=8, font=self.f_small_bold,
                                             fg_color=MINT, hover_color="#b3e3cc", text_color=MINT_INK,
                                             command=self._open_result)
        self.percent_label = ctk.CTkLabel(info, text="0%", text_color=INK, font=self.f_small_bold)
        self.percent_label.pack(side="right", padx=(8, 0))

        # Smart failed panel (auto-hidden when 0 errors!)
        self.failed_panel = ctk.CTkFrame(right, fg_color=ERR_BG, corner_radius=12, border_width=1, border_color=PINK_OFF)
        failed_head = ctk.CTkFrame(self.failed_panel, fg_color="transparent")
        failed_head.pack(fill="x", padx=12, pady=(8, 4))
        self.failed_title = ctk.CTkLabel(failed_head, text="ส่งไม่สำเร็จ", text_color=PINK,
                                         font=self.f_small_bold, anchor="w")
        self.failed_title.pack(side="left")
        self.retry_failed_btn = ctk.CTkButton(failed_head, text="↻ ลองส่งเฉพาะรูปที่พลาด", height=28,
                                              corner_radius=8, font=self.f_small_bold, fg_color=PINK,
                                              hover_color=PINK_HOVER, text_color="#ffffff",
                                              command=self._retry_failed)
        self.retry_failed_btn.pack(side="right")
        self.failed_box = ctk.CTkTextbox(self.failed_panel, height=74, corner_radius=8, fg_color=CARD,
                                         border_width=1, border_color=LINE, text_color=PINK, font=self.f_small)
        self.failed_box.pack(fill="x", padx=12, pady=(0, 10))

        prog.pack(side="bottom", fill="x", padx=16, pady=(0, 14))
        bar.pack(side="bottom", fill="x", padx=16, pady=(0, 10))
        stage.pack(fill="both", expand=True, padx=16, pady=(0, 10))
        stage.bind("<Configure>", self._on_stage_resize)

    # ---------- UI state helpers ----------
    def _set_connection(self, text: str, kind: str) -> None:
        bg, fg = CONN_STYLES[kind]
        self.event_label.configure(text=f"  {text}  ", fg_color=bg, text_color=fg)

    def _set_start_look(self, can_upload: bool, can_export: bool) -> None:
        self.start_btn.configure(state="normal" if can_upload else "disabled",
                                 fg_color=PINK if can_upload else PINK_OFF)
        self.export_btn.configure(state="normal" if can_export else "disabled",
                                  border_color=PINK if can_export else LINE,
                                  text_color=PINK if can_export else PINK_OFF)

    def _paint_colour_buttons(self) -> None:
        is_black = self._colour_choice != "white"
        state = "disabled" if self._colour_locked else "normal"
        self.btn_black.configure(
            state=state,
            fg_color=INK if is_black else SOFT,
            hover_color="#3e394b" if is_black else PEACH,
            text_color="#ffffff" if is_black else MUTED,
            border_width=1,
            border_color=INK if is_black else LINE,
        )
        self.btn_white.configure(
            state=state,
            fg_color=PINK if not is_black else SOFT,
            hover_color=PINK_HOVER if not is_black else PEACH,
            text_color="#ffffff" if not is_black else MUTED,
            border_width=1,
            border_color=PINK if not is_black else LINE,
        )
        self.colour_label.configure(
            text=("ล็อกตามสนาม" if self._colour_locked else "เลือกเองได้")
            + f" · {'○ ขาว' if not is_black else '● ดำ'}"
        )

    def _refresh_recent_menu(self) -> None:
        self._recent_map.clear()
        items = self.settings.recent_events
        if not items:
            self.recent_wrap.pack_forget()
            return
        labels = ["— เลือกงานล่าสุด —"]
        for item in items:
            lab = item["label"]
            if lab in self._recent_map:
                lab = f"{lab} ({item['id'][:4]})"
            self._recent_map[lab] = item["id"]
            labels.append(lab)
        self.recent_menu.configure(values=labels)
        self.recent_menu.set(labels[0])
        self.recent_wrap.pack(fill="x", padx=16, after=self.code_entry.master)

    def _pick_recent(self, label: str) -> None:
        eid = self._recent_map.get(label)
        if not eid or self.running:
            return
        code = self.settings.get_recent_code(eid)
        if code:
            self.code_var.set(code)
            self._connect()

    def _paste_code(self) -> None:
        if self.running:
            return
        try:
            text = self.clipboard_get().strip()
        except tk.TclError:
            return
        if text:
            self.code_var.set(text)

    def _on_opacity(self, value) -> None:
        self.opacity_label.configure(text=f"{int(float(value))}%")
        self._refresh_preview()

    def _pick_colour(self, colour: str) -> None:
        if self._colour_locked:
            return
        self._colour_choice = "white" if colour == "white" else "black"
        # Sync sport dropdown if connected to a share link that lists black/white variants
        if self.config_data:
            for s in self.config_data.get("sports", []):
                if s.get("colour") == self._colour_choice:
                    self.sport_menu.set(s.get("label") or s["name"])
                    break
        self._paint_colour_buttons()
        self._refresh_preview()

    def _on_sport_change(self) -> None:
        if self.config_data:
            for s in self.config_data.get("sports", []):
                if (s.get("label") or s["name"]) == self.sport_menu.get():
                    self._colour_choice = s.get("colour", "black")
                    break
        self._paint_colour_buttons()
        self._refresh_preview()

    def _position(self) -> str:
        label = self.pos_menu.get()
        return next(k for k, v in POS_LABELS.items() if v == label)

    def _colour(self) -> str:
        return "white" if self._colour_choice == "white" else "black"

    def _selected_sport_name(self) -> str:
        if self.config_data:
            for s in self.config_data.get("sports", []):
                if (s.get("label") or s["name"]) == self.sport_menu.get():
                    return s["name"]
        return self.sport_menu.get()

    def _on_close(self):
        if self.running:
            if not messagebox.askyesno("IE-PHOTO", "ยังทำงานไม่เสร็จ ปิดโปรแกรมแล้วหยุดหรือไม่? (เปิดใหม่แล้วส่งต่อได้)"):
                return
            self.stop.set()
        self._prescan_stop.set()
        self.destroy()

    # ---------- connect ----------
    def _connect(self):
        if self.running:
            return
        code = parse_credential(self.code_var.get())
        if not code or not self.name_var.get().strip():
            messagebox.showwarning("IE-PHOTO", "ใส่ลิงก์งานหรือรหัสงาน และชื่อช่างภาพก่อน")
            return
        bad = explain_bad_link(self.code_var.get())
        if bad:
            self._set_connection(bad, "error")
            return
        self._set_connection("กำลังเชื่อมต่อ…", "busy")

        def work():
            try:
                client = Client(pick_base_url(), code)
                cfg = client.config()
                logo = client.logo(cfg["logoUrl"])
                expected = str(cfg.get("logoSha256") or "").strip().lower()
                if expected and hashlib.sha256(logo).hexdigest() != expected:
                    self.events.put(("logo_mismatch",))
                    return
                self.events.put(("connected", client, cfg, logo, code))
            except AuthError as exc:
                self.events.put(("error", AUTH_MESSAGES.get(str(exc), "ลิงก์หรือรหัสงานไม่ถูกต้องหรือหมดอายุ ขอใหม่จากแอดมิน")))
            except (TransientError, Exception) as exc:
                self.events.put(("error", f"เชื่อมต่อเซิร์ฟเวอร์ไม่ได้: {exc}"))
        threading.Thread(target=work, daemon=True).start()

    # ---------- file / folder queue ----------
    def _choose_folder(self, append: bool = False):
        if self.running:
            return
        chosen = filedialog.askdirectory()
        if chosen:
            self._add_sources([Path(chosen)], append=append)

    def _choose_files(self, append: bool = False):
        if self.running:
            return
        chosen = filedialog.askopenfilenames(
            title="เลือกรูปภาพ",
            filetypes=[("รูปภาพที่รองรับ", "*.jpg *.jpeg *.png *.webp"), ("ทุกไฟล์", "*.*")],
        )
        if chosen:
            self._add_sources([Path(p) for p in chosen], append=append)

    def _on_drop(self, event):
        if self.running:
            return
        raw_paths = [Path(p) for p in self.tk.splitlist(event.data)]
        if raw_paths:
            self._add_sources(raw_paths, append=False)

    def _clear_queue(self):
        if self.running:
            return
        self.sources = []
        self.files = []
        self.failed_paths = []
        self._preview_src = None
        self._preview_src_path = None
        self._preview_index = 0
        self.preview_bar.pack_forget()
        self.failed_panel.pack_forget()
        self.open_result_btn.pack_forget()
        self.drop.configure(text="ลากโฟลเดอร์ หรือหลายรูปมาวางที่นี่")
        self.drop_sub.configure(text="รองรับการลากหลายโฟลเดอร์พร้อมกัน หรือเลือกเฉพาะบางรูป (JPG, PNG, WebP)")
        self.summary_count.configure(text="ยังไม่ได้เลือกรูป")
        self.summary_prescan.configure(text="ลากโฟลเดอร์หรือเลือกหลายไฟล์มาวางได้เลย")
        self.preview.configure(image="", text="ตัวอย่างลายน้ำจะแสดงที่นี่\nหลังเลือกโฟลเดอร์หรือรูปภาพ")
        self._update_start()

    def _add_sources(self, new_paths: list[Path], append: bool = False):
        if append and self.sources:
            self.sources.extend(new_paths)
        else:
            self.sources = list(new_paths)
        self.files = scan_paths(self.sources)
        self.failed_paths = []
        self.failed_panel.pack_forget()
        self.open_result_btn.pack_forget()

        total_bytes = 0
        for p in self.files:
            try:
                total_bytes += p.stat().st_size
            except OSError:
                pass

        if self.files:
            if len(self.sources) == 1 and self.sources[0].is_dir():
                title = f"📁 {self.sources[0].name or short_path(self.sources[0])}  ·  {len(self.files):,} รูป"
                sub = f"{short_path(self.sources[0].parent)}  ·  ขนาดรวม {format_bytes(total_bytes)}"
            else:
                title = f"🖼️ เลือกแล้ว {len(self.files):,} รูป (จาก {len(self.sources)} รายการ)"
                sub = f"ขนาดรวม {format_bytes(total_bytes)}  ·  กด ＋ เพื่อเพิ่มโฟลเดอร์เข้าคิวได้"
            self.drop.configure(text=title)
            self.drop_sub.configure(text=sub)
            self.summary_count.configure(text=f"พบทั้งหมด {len(self.files):,} รูป ({format_bytes(total_bytes)})")
            self._set_preview_index(0)
            self._start_prescan()
        else:
            self.drop.configure(text="ไม่พบรูปที่รองรับ (JPG, PNG, WebP)")
            self.drop_sub.configure(text="ลองลากโฟลเดอร์อื่น หรือเลือกไฟล์ใหม่")
            self.summary_count.configure(text="ไม่พบรูปในรายการที่เลือก")
            self.summary_prescan.configure(text="รองรับเฉพาะ .jpg, .jpeg, .png, .webp")
            self._preview_src = None
            self._preview_src_path = None
            self.preview_bar.pack_forget()
            self.preview.configure(image="", text="ไม่พบรูปภาพในโฟลเดอร์ที่เลือก")
        self._update_start()

    def _start_prescan(self):
        self._prescan_stop.set()
        if not self.files:
            return
        if not self.client:
            self.summary_prescan.configure(text="เชื่อมต่อเพื่อเช็กรูปที่เคยส่งแล้ว หรือกดเซฟลงเครื่องแบบ Offline")
            return
        self._prescan_stop = threading.Event()
        stop_ev = self._prescan_stop
        self._prescan_token += 1
        token = self._prescan_token
        files = list(self.files)
        code = self.client.code
        self.summary_prescan.configure(text="กำลังตรวจเช็กรูปที่เคยส่งแล้ว…")

        def work():
            st = State(state_path(self.settings.dir, code))
            already, pending = count_seen(files, st, stop_ev)
            if not stop_ev.is_set():
                self.events.put(("prescan", token, already, pending))
        threading.Thread(target=work, daemon=True).start()

    # ---------- preview & 100% watermark zoom ----------
    def _set_preview_index(self, idx: int):
        if not self.files:
            return
        self._preview_index = idx % len(self.files)
        path = self.files[self._preview_index]
        self._preview_src_path = path
        self._preview_src = self._load_preview_source(path)
        self.preview_caption.configure(
            text=f"รูปที่ {self._preview_index + 1:,} / {len(self.files):,}  ·  {short_path(path.name, 36)}"
        )
        if not self.preview_bar.winfo_ismapped():
            self.preview_bar.pack(side="top", fill="x", padx=8, pady=(8, 0), before=self.preview)
        self._refresh_preview()

    def _step_preview(self, delta: int):
        if self.files:
            self._set_preview_index(self._preview_index + delta)

    def _toggle_zoom(self):
        self._zoom_watermark = not self._zoom_watermark
        self.btn_zoom.configure(
            fg_color=PINK if self._zoom_watermark else SOFT,
            hover_color=PINK_HOVER if self._zoom_watermark else PEACH,
            text_color="#ffffff" if self._zoom_watermark else INK,
            text="🔍 มุมมองเต็มรูป" if self._zoom_watermark else "🔍 ซูมลายน้ำ 100%",
        )
        self._refresh_preview()

    @staticmethod
    def _load_preview_source(path: Path) -> Image.Image | None:
        """Downscaled, EXIF-oriented RGB copy of the selected image."""
        try:
            with Image.open(path) as im:
                if im.format == "JPEG":
                    im.draft("RGB", (PREVIEW_SOURCE_PX, PREVIEW_SOURCE_PX))
                img = ImageOps.exif_transpose(im)
                img.load()
            img = img.convert("RGB") if img.mode != "RGB" else img
            img.thumbnail((PREVIEW_SOURCE_PX, PREVIEW_SOURCE_PX), Image.LANCZOS)
            return img
        except Exception:
            return None

    def _refresh_preview(self):
        if self._preview_job is not None:
            self.after_cancel(self._preview_job)
        self._preview_job = self.after(PREVIEW_DEBOUNCE_MS, self._render_preview)

    def _on_stage_resize(self, event) -> None:
        w, h = event.width, event.height
        if abs(w - self._stage_size[0]) > 6 or abs(h - self._stage_size[1]) > 6:
            self._stage_size = (w, h)
            if self._preview_src is not None:
                self._refresh_preview()

    def _render_preview(self):
        self._preview_job = None
        if not (self._preview_src is not None and self.logo):
            return
        try:
            pos = self._position()
            op = int(self.opacity.get())
            col = self._colour()
            img = watermark.apply_image(self._preview_src, self.logo, pos, op, col, keep_alpha=False)
            box_w = max(240, self.stage.winfo_width() - 28)
            box_h = max(160, self.stage.winfo_height() - 68)
            if self._zoom_watermark:
                # Crop a tight studio loupe around the watermark corner so sharpness & contrast are crystal clear
                logo_w = max(1, watermark.php_round(img.width * watermark.WIDTH_RATIO))
                logo_h = max(1, int(logo_w * 0.65))
                x, y = watermark.logo_box(img.width, img.height, logo_w, logo_h, pos)
                pad_x = max(logo_w, 80)
                pad_y = max(logo_h, 60)
                cx = x + logo_w // 2
                cy = y + logo_h // 2
                crop_w = min(img.width, max(logo_w + pad_x * 2, int(img.width * 0.28)))
                crop_h = min(img.height, max(logo_h + pad_y * 2, int(crop_w * (box_h / max(1, box_w)))))
                left = max(0, min(img.width - crop_w, cx - crop_w // 2))
                top = max(0, min(img.height - crop_h, cy - crop_h // 2))
                img = img.crop((left, top, left + crop_w, top + crop_h))
                scale = min(box_w / max(1, img.width), box_h / max(1, img.height), 2.5)
                img = img.resize((max(1, int(img.width * scale)), max(1, int(img.height * scale))), Image.LANCZOS)
            else:
                img.thumbnail((box_w, box_h), Image.LANCZOS)
        except Exception:
            return
        self._preview_img = ctk.CTkImage(img, size=img.size)
        self.preview.configure(image=self._preview_img, text="")

    # ---------- run upload / offline export / retry ----------
    def _update_start(self):
        has_files = len(self.files) > 0
        can_upload = self.client is not None and has_files and not self.running
        can_export = self.logo is not None and has_files and not self.running
        self._set_start_look(can_upload, can_export)
        for btn in (self.btn_pick_folder, self.btn_pick_files, self.btn_add_queue, self.btn_clear_queue, self.paste_btn):
            btn.configure(state="disabled" if self.running else "normal")

    def _begin_run_ui(self, label_text: str):
        self.stop.clear()
        self.running = True
        self.failed_paths = []
        self.failed_box.delete("1.0", "end")
        self.failed_panel.pack_forget()
        self.open_result_btn.pack_forget()
        self._set_start_look(False, False)
        self.start_btn.configure(text=label_text)
        self.connect_btn.configure(state="disabled")
        self.stop_btn.configure(state="normal")
        self.progress.set(0)
        self.percent_label.configure(text="0%")
        self._update_start()

    def _start(self, override_files: list[Path] | None = None):
        if self.running or not self.client or not self.logo:
            return
        files = list(override_files) if override_files is not None else list(self.files)
        if not files:
            return
        self.last_run_mode = "upload"
        self.settings.save(parse_credential(self.code_var.get()), self.name_var.get(), self._position(), int(self.opacity.get()))
        state = State(state_path(self.settings.dir, self.settings.code))
        run = RunSettings(uploader=self.name_var.get().strip(), sport=self._selected_sport_name(),
                          position=self._position(), opacity=int(self.opacity.get()),
                          colour=self._colour(), logo=self.logo)
        self._begin_run_ui("กำลังใส่ลายน้ำ + อัปโหลด…")
        pipe = Pipeline(self.client, state, run, on_event=self.events.put)

        def work():
            try:
                summary = pipe.run(files, self.stop)
            except Exception as exc:
                summary = Summary(total=len(files), error=f"{type(exc).__name__}: {exc}")
            self.events.put(("done", summary))
        threading.Thread(target=work, daemon=True).start()

    def _start_export(self, override_files: list[Path] | None = None):
        if self.running or not self.logo:
            return
        files = list(override_files) if override_files is not None else list(self.files)
        if not files:
            return
        out_dir = filedialog.askdirectory(title="เลือกโฟลเดอร์ปลายทางสำหรับเซฟรูปติดลายน้ำ (ไฟล์ต้นฉบับไม่ถูกแก้ไข)")
        if not out_dir:
            return
        self.last_run_mode = "export"
        self.last_export_dir = out_dir
        self.settings.save(self.settings.code, self.name_var.get(), self._position(), int(self.opacity.get()))
        run = RunSettings(uploader=self.name_var.get().strip(), sport="",
                          position=self._position(), opacity=int(self.opacity.get()),
                          colour=self._colour(), logo=self.logo)
        self._begin_run_ui("กำลังใส่ลายน้ำเซฟลงเครื่อง…")
        pipe = ExportPipeline(Path(out_dir), run, on_event=self.events.put)

        def work():
            try:
                summary = pipe.run(files, self.stop)
            except Exception as exc:
                summary = Summary(total=len(files), error=f"{type(exc).__name__}: {exc}", output_dir=out_dir)
            self.events.put(("done", summary))
        threading.Thread(target=work, daemon=True).start()

    def _retry_failed(self):
        if self.running or not self.failed_paths:
            return
        retry_list = list(self.failed_paths)
        if self.last_run_mode == "export" and self.last_export_dir:
            self._start_export(override_files=retry_list)
        else:
            self._start(override_files=retry_list)

    def _open_result(self):
        if self.last_run_mode == "export" and self.last_export_dir:
            open_local_folder(self.last_export_dir)
            return
        raw = self.code_var.get().strip()
        if raw.startswith(("http://", "https://")):
            webbrowser.open(raw)
        else:
            webbrowser.open(PUBLIC_URL + "/apps/iephoto_watermark/home")

    # ---------- updates ----------
    def _show_update(self, upd) -> None:
        self._update = upd
        self.update_btn.configure(text=f"⬆ มีเวอร์ชันใหม่ {upd.version} · กดเพื่ออัปเดต")
        self.update_btn.pack(side="right", padx=(0, 12))
        if messagebox.askyesno(
                "IE-PHOTO",
                f"มีเวอร์ชันใหม่ {upd.version} (ตอนนี้ใช้ {__version__})\n"
                "ควรอัปเดตเพื่อให้ได้ฟีเจอร์และการแก้ไขล่าสุด\n\n"
                + ("อัปเดตเลยไหม? โปรแกรมจะปิด ติดตั้งให้เอง แล้วเปิดใหม่" if updater.can_self_update()
                   else "เปิดหน้าดาวน์โหลดเลยไหม?")):
            self._open_update()

    def _open_update(self) -> None:
        upd = self._update
        if upd is None or self._updating:
            return
        if not updater.can_self_update():
            webbrowser.open(upd.download)
            self.status.configure(text="ดาวน์โหลดตัวติดตั้งใหม่แล้วเปิดติดตั้งทับของเดิมได้เลย (ข้อมูลและรหัสที่ตั้งไว้ไม่หาย)")
            return
        if self.running and not messagebox.askyesno("IE-PHOTO", "ยังส่งรูปอยู่ อัปเดตตอนนี้จะหยุดการส่ง (เปิดใหม่แล้วส่งต่อได้) ทำต่อไหม?"):
            return
        self._updating = True
        self.stop.set()
        self.update_btn.configure(state="disabled", text="กำลังดาวน์โหลดอัปเดต… 0%")

        def work():
            try:
                def progress(done, total):
                    if total:
                        self.events.put(("update_progress", int(done * 100 / total)))
                path = updater.download(upd, progress)
                self.events.put(("update_ready", path))
            except updater.UpdateError as exc:
                self.events.put(("update_failed", str(exc)))
            except Exception as exc:
                self.events.put(("update_failed", f"อัปเดตไม่สำเร็จ: {exc}"))
        threading.Thread(target=work, daemon=True).start()

    def _finish_update(self, path) -> None:
        try:
            updater.launch_install(path)
        except Exception as exc:
            self._update_failed(f"เริ่มติดตั้งไม่สำเร็จ: {exc}")
            return
        self.update_btn.configure(text="กำลังติดตั้ง… โปรแกรมจะเปิดใหม่เอง")
        self.update()
        self.destroy()

    def _update_failed(self, message: str) -> None:
        self._updating = False
        self.stop = threading.Event()
        self.update_btn.configure(state="normal", text=f"⬆ มีเวอร์ชันใหม่ {self._update.version} · ลองอัปเดตอีกครั้ง")
        self.status.configure(text=message)
        if self._update is not None:
            messagebox.showwarning("IE-PHOTO", message + "\nกดปุ่มอัปเดตเพื่อลองใหม่ หรือโหลดเองจากหน้า GitHub Release")

    # ---------- event pump (UI thread) ----------
    def _drain(self):
        try:
            while True:
                self._handle(self.events.get_nowait())
        except queue.Empty:
            pass
        self.after(100, self._drain)

    def _handle(self, ev):
        if isinstance(ev, tuple):
            kind = ev[0]
            if kind == "connected":
                _, self.client, self.config_data, self.logo, raw_code = ev
                self.settings.save_logo_cache(self.logo)
                self.settings.add_recent(self.config_data.get("label", "งานล่าสุด"), self.code_var.get().strip() or raw_code)
                self._refresh_recent_menu()

                sports = self.config_data.get("sports") or []
                names = [s.get("label") or s["name"] for s in sports] or ["—"]
                self.sport_menu.configure(values=names)
                self.sport_menu.set(names[0])

                # Unlock colour toggle when server offers both colours for the same target (share links)
                colours = {s.get("colour") for s in sports}
                same_target = len({s.get("name") for s in sports}) <= 1
                self._colour_locked = not (same_target and colours == {"black", "white"})
                self._colour_choice = sports[0].get("colour", "black") if sports else "black"
                self._paint_colour_buttons()

                fast = self.client.base.startswith("http://100.")
                via = "ช่องทางด่วน (Tailscale)" if fast else "อินเทอร์เน็ต"
                self._set_connection(f"เชื่อมต่อแล้ว · งาน: {self.config_data['label']} · ผ่าน{via}", "ok")
                self.summary_lane.configure(text=f"ช่องทาง: {'⚡ ' if fast else '🌐 '}{via}")
                self._refresh_preview()
                self._start_prescan()
                self._update_start()
            elif kind == "prescan":
                _, token, already, pending = ev
                if token == self._prescan_token:
                    if already > 0:
                        self.summary_prescan.configure(text=f"เคยส่งแล้ว {already:,} รูป · รอส่งใหม่ {pending:,} รูป")
                    else:
                        self.summary_prescan.configure(text=f"รอส่งใหม่ทั้งหมด {pending:,} รูป (ยังไม่เคยส่ง)")
            elif kind == "update":
                if ev[1] is not None:
                    self._show_update(ev[1])
            elif kind == "update_progress":
                self.update_btn.configure(text=f"กำลังดาวน์โหลดอัปเดต… {ev[1]}%")
            elif kind == "update_ready":
                self._finish_update(ev[1])
            elif kind == "update_failed":
                self._update_failed(ev[1])
            elif kind == "error":
                self._set_connection(ev[1], "error")
            elif kind == "logo_mismatch":
                self.client = None
                self._set_connection(LOGO_MISMATCH, "error")
                self._update_start()
            elif kind == "done":
                s: Summary = ev[1]
                self.running = False
                self.stop_btn.configure(state="disabled")
                self.connect_btn.configure(state="normal")
                self.start_btn.configure(text="เริ่มใส่ลายน้ำ + อัปโหลด")
                self._update_start()
                if s.error:
                    self.status.configure(text=f"เกิดข้อผิดพลาด: {s.error}")
                    return
                rate = s.uploaded / s.seconds if s.seconds else 0
                if not s.failed and not s.stopped:
                    self.progress.set(1)
                    self.percent_label.configure(text="100%")
                    play_done_chime(self)
                if self.last_run_mode == "export":
                    self.status.configure(
                        text=f"เซฟลงเครื่องเสร็จแล้ว: {s.uploaded:,} รูป · ไม่สำเร็จ {len(s.failed):,} · {rate:.1f} รูป/วินาที"
                    )
                    if s.uploaded > 0:
                        self.open_result_btn.configure(text="📂 เปิดโฟลเดอร์ผลลัพธ์")
                        self.open_result_btn.pack(side="right", padx=(8, 0))
                else:
                    self.status.configure(
                        text=f"เสร็จ: ส่ง {s.uploaded:,} · ข้าม (เคยส่งแล้ว) {s.skipped:,} · ไม่สำเร็จ {len(s.failed):,} · {rate:.1f} รูป/วินาที"
                    )
                    if s.uploaded > 0:
                        self.open_result_btn.configure(text="🌐 เปิดดูคลังภาพ")
                        self.open_result_btn.pack(side="right", padx=(8, 0))
                    self._start_prescan()
                if s.auth_error:
                    messagebox.showerror("IE-PHOTO", "ลิงก์หรือรหัสงานไม่ถูกต้องหรือหมดอายุ ขอใหม่จากแอดมิน")
            return
        if ev.kind == "progress":
            frac = ev.done / max(1, ev.total)
            self.progress.set(frac)
            self.percent_label.configure(text=f"{int(frac * 100)}%")
            verb = "เซฟแล้ว" if self.last_run_mode == "export" else "ส่งแล้ว"
            extra = ""
            if ev.elapsed > 0.5 and ev.uploaded > 0:
                rate = ev.uploaded / ev.elapsed
                rem = max(0, ev.total - ev.done)
                eta = f" · เหลือ {format_eta(rem / rate)}" if rem > 0 and rate > 0.05 else ""
                extra = f" · {rate:.1f} รูป/วินาที{eta}"
            self.status.configure(text=f"{verb} {ev.done:,} / {ev.total:,} รูป{extra}")
        elif ev.kind == "failed":
            p = Path(ev.path)
            self.failed_paths.append(p)
            self.failed_title.configure(text=f"ไม่สำเร็จ ({len(self.failed_paths)} รูป)")
            self.failed_box.insert("end", f"{p.name}: {ev.message}\n")
            if not self.failed_panel.winfo_ismapped():
                self.failed_panel.pack(side="bottom", fill="x", padx=16, pady=(0, 14), before=self.progress.master)
        elif ev.kind == "paused":
            self.status.configure(text=ev.message)


def main():
    App().mainloop()
