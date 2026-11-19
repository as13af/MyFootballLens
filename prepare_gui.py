"""Window for prepare.py: pick match videos with a file picker, watch progress and the full log.

    prepare.bat                      (or: pythonw prepare_gui.py)
    prepare.bat "a.mp4" "b.mp4"      (dragging videos onto prepare.bat adds them to the list)

Uses only the Python standard library (tkinter) plus ffmpeg/ffprobe, like prepare.py.
"""
import ctypes
import os
import queue
import shutil
import subprocess
import sys
import threading
import time
import tkinter as tk
from pathlib import Path
from tkinter import filedialog, messagebox, ttk
from tkinter.scrolledtext import ScrolledText
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parent))
import prepare as P  # noqa: E402

VIDEO_TYPES = [("Video files", "*.mp4 *.mkv *.mov *.avi *.ts *.m4v *.webm *.mts *.m2ts *.wmv *.flv"),
               ("All files", "*.*")]
SIZES = {"Keep original": 0, "1080p": 1080, "720p (lighter)": 720, "540p (lightest)": 540}
ENCODERS = {"Auto (best this PC has)": None, "Intel QuickSync (h264_qsv)": "h264_qsv",
            "NVIDIA (h264_nvenc)": "h264_nvenc", "CPU only (libx264, slowest)": "libx264"}
SUFFIX = " - fixed"
REDO = ("Waiting", "Failed", "Stopped")  # rows that Start will (re)process


def keep_awake(on: bool):
    """Stop Windows sleeping in the middle of a long encode (per thread; cleared when off or the thread ends)."""
    if os.name == "nt":
        ctypes.windll.kernel32.SetThreadExecutionState(0x80000000 | (0x00000001 if on else 0))


class App:
    def __init__(self, root: tk.Tk, files):
        self.root = root
        self.q = queue.Queue()
        self.stop = threading.Event()
        self.worker = None
        self.closing = False
        self.found_encoder = None  # result of the Auto check, kept for later runs
        self.paths = {}     # tree row id -> source Path
        self.outputs = {}   # tree row id -> finished output Path
        self.last_dir = str(Path.home() / "Videos")

        root.title("Prepare match videos - MyFootballLens")
        root.geometry("900x680")
        root.minsize(720, 520)
        root.protocol("WM_DELETE_WINDOW", self.on_close)
        pad = {"padx": 8, "pady": 4}

        # ---- videos list -------------------------------------------------------------------------------------
        box = ttk.LabelFrame(root, text=" 1. Videos ")
        box.pack(fill="x", **pad)
        self.tree = ttk.Treeview(box, columns=("name", "status", "folder"), show="headings", height=6,
                                 selectmode="extended")
        for col, text, w, stretch in (("name", "File", 300, True), ("status", "Status", 150, False),
                                      ("folder", "Folder", 300, True)):
            self.tree.heading(col, text=text, anchor="w")
            self.tree.column(col, width=w, stretch=stretch, anchor="w")
        self.tree.pack(side="left", fill="both", expand=True, padx=(6, 0), pady=6)
        self.tree.bind("<Double-1>", self.open_row)
        self.tree.bind("<Delete>", lambda e: self.remove())
        side = ttk.Frame(box)
        side.pack(side="right", fill="y", padx=6, pady=6)
        self.add_btn = ttk.Button(side, text="Add videos...", command=self.add_dialog)
        self.add_btn.pack(fill="x")
        self.remove_btn = ttk.Button(side, text="Remove selected", command=self.remove)
        self.remove_btn.pack(fill="x", pady=4)
        self.clear_btn = ttk.Button(side, text="Clear list", command=self.clear)
        self.clear_btn.pack(fill="x")
        ttk.Label(side, text="Double-click a\nfinished video to\nopen its folder.",
                  foreground="#666").pack(fill="x", pady=(10, 0))

        # ---- settings ----------------------------------------------------------------------------------------
        opt = ttk.LabelFrame(root, text=" 2. Settings (the defaults are fine) ")
        opt.pack(fill="x", **pad)
        self.size = tk.StringVar(value="Keep original")
        self.quality = tk.IntVar(value=25)
        self.keyframe = tk.DoubleVar(value=1.0)
        self.encoder = tk.StringVar(value="Auto (best this PC has)")
        self.force = tk.BooleanVar(value=False)
        self.controls = []

        def field(row, col, label, widget, hint=""):
            ttk.Label(opt, text=label).grid(row=row, column=col, sticky="w", padx=(8, 4), pady=3)
            widget.grid(row=row, column=col + 1, sticky="w", pady=3)
            if hint:
                ttk.Label(opt, text=hint, foreground="#666").grid(row=row, column=col + 2, sticky="w", padx=(4, 12))
            self.controls.append(widget)

        field(0, 0, "Size", ttk.Combobox(opt, textvariable=self.size, values=list(SIZES), state="readonly", width=18))
        field(0, 3, "Encoder", ttk.Combobox(opt, textvariable=self.encoder, values=list(ENCODERS),
                                             state="readonly", width=28))
        field(1, 0, "Quality", ttk.Spinbox(opt, from_=15, to=35, textvariable=self.quality, width=6),
              "lower = sharper, bigger file (25)")
        field(1, 3, "Keyframe every", ttk.Spinbox(opt, from_=0.5, to=5, increment=0.5, textvariable=self.keyframe,
                                                  width=6, format="%.1f"), "seconds (1)")
        over = ttk.Checkbutton(opt, text=f'Redo videos that already have a "{SUFFIX.strip()}" copy', variable=self.force)
        over.grid(row=2, column=0, columnspan=6, sticky="w", padx=8, pady=(2, 6))
        self.controls.append(over)

        # ---- run + progress ----------------------------------------------------------------------------------
        run = ttk.LabelFrame(root, text=" 3. Run ")
        run.pack(fill="x", **pad)
        btns = ttk.Frame(run)
        btns.pack(fill="x", padx=6, pady=(6, 2))
        self.start_btn = ttk.Button(btns, text="Start", command=self.start)
        self.start_btn.pack(side="left")
        self.stop_btn = ttk.Button(btns, text="Stop", command=self.request_stop, state="disabled")
        self.stop_btn.pack(side="left", padx=6)
        ttk.Button(btns, text="Copy log", command=self.copy_log).pack(side="right")
        ttk.Button(btns, text="Open output folder", command=self.open_folder).pack(side="right", padx=6)
        self.now = tk.StringVar(value="Add your match videos, then press Start.")
        ttk.Label(run, textvariable=self.now, font=("Segoe UI", 10, "bold")).pack(fill="x", padx=8, pady=(4, 0))
        self.bar = ttk.Progressbar(run, maximum=100)
        self.bar.pack(fill="x", padx=8, pady=4)
        self.detail = tk.StringVar(value="")
        ttk.Label(run, textvariable=self.detail, foreground="#444").pack(fill="x", padx=8, pady=(0, 6))

        # ---- log ---------------------------------------------------------------------------------------------
        logf = ttk.LabelFrame(root, text=" Log ")
        logf.pack(fill="both", expand=True, **pad)
        self.log_box = ScrolledText(logf, height=10, font=("Consolas", 9), wrap="word", state="disabled")
        self.log_box.pack(fill="both", expand=True, padx=6, pady=6)
        self.log_box.tag_configure("bad", foreground="#b00020")
        self.log_box.tag_configure("good", foreground="#1b7f2a")
        self.log_box.tag_configure("head", font=("Consolas", 9, "bold"))

        self.log("Ready. Click 'Add videos...' to choose match videos. Each one is saved next to the original "
                 f'as "<name>{SUFFIX}.mp4"; the original is never changed.')
        if not (shutil.which("ffmpeg") and shutil.which("ffprobe")):
            self.log("ffmpeg / ffprobe were not found on PATH. Install ffmpeg first (see README).", "bad")
        self.add_files(files)
        self.root.after(100, self.poll)

    # ---- list ----------------------------------------------------------------------------------------------------
    def add_dialog(self):
        picked = filedialog.askopenfilenames(parent=self.root, title="Choose match videos",
                                             initialdir=self.last_dir, filetypes=VIDEO_TYPES)
        self.add_files(picked)

    def add_files(self, files):
        have = {p.resolve() for p in self.paths.values()}
        for f in files:
            p = Path(f)
            if p.resolve() in have:
                continue
            have.add(p.resolve())
            self.last_dir = str(p.parent)
            iid = self.tree.insert("", "end", values=(p.name, "Waiting", str(p.parent)))
            self.paths[iid] = p
            if p.stem.endswith(SUFFIX):
                self.log(f"Note: {p.name} already looks like a prepared copy.")

    def set_status(self, iid, text):
        if self.tree.exists(iid):
            self.tree.set(iid, "status", text)

    def remove(self):
        if self.worker:
            return
        for iid in self.tree.selection():
            self.tree.delete(iid)
            self.paths.pop(iid, None)
            self.outputs.pop(iid, None)

    def clear(self):
        if self.worker:
            return
        self.tree.delete(*self.tree.get_children())
        self.paths.clear()
        self.outputs.clear()

    def open_row(self, event):
        iid = self.tree.identify_row(event.y)
        if not iid:
            return
        target = self.outputs.get(iid) or self.paths.get(iid)
        if target and target.exists():
            subprocess.Popen(["explorer", "/select,", str(target)])

    def open_folder(self):
        sel = self.tree.selection() or self.tree.get_children()
        if sel:
            folder = (self.outputs.get(sel[0]) or self.paths[sel[0]]).parent
            if folder.exists():
                os.startfile(folder)

    # ---- log -----------------------------------------------------------------------------------------------------
    def log(self, msg: str, tag: str = ""):
        msg = msg.strip("\n")
        if not tag:
            low = msg.lower()
            tag = "bad" if ("failed" in low or "not found" in low) else "good" if low.lstrip().startswith("done") else ""
        self.log_box.configure(state="normal")
        self.log_box.insert("end", f"{time.strftime('%H:%M:%S')}  {msg}\n", tag)
        self.log_box.see("end")
        self.log_box.configure(state="disabled")

    def copy_log(self):
        self.root.clipboard_clear()
        self.root.clipboard_append(self.log_box.get("1.0", "end"))
        self.now.set("Log copied to the clipboard.")

    # ---- run -----------------------------------------------------------------------------------------------------
    def start(self):
        if self.worker:
            return
        jobs = [(iid, self.paths[iid]) for iid in self.tree.get_children() if self.tree.set(iid, "status") in REDO]
        if not jobs:
            if not self.paths:
                messagebox.showinfo("Nothing to do", "Click 'Add videos...' and choose your match videos first.",
                                    parent=self.root)
            else:
                messagebox.showinfo("Nothing to do", "Every video in the list is already finished.\n"
                                    "Add more videos, or clear the list.", parent=self.root)
            return
        try:
            opts = SimpleNamespace(height=SIZES[self.size.get()], quality=int(self.quality.get()),
                                   keyframe=float(self.keyframe.get()), suffix=SUFFIX, force=self.force.get())
        except (tk.TclError, ValueError):
            messagebox.showerror("Settings", "Quality and keyframe must be numbers.", parent=self.root)
            return
        self.stop.clear()
        self.busy(True)
        self.worker = threading.Thread(target=self.work, args=(jobs, opts, ENCODERS[self.encoder.get()]), daemon=True)
        self.worker.start()

    def busy(self, on: bool):
        state = "disabled" if on else "normal"
        for w in (self.start_btn, self.add_btn, self.remove_btn, self.clear_btn):
            w.configure(state=state)
        for w in self.controls:
            w.configure(state="disabled" if on else ("readonly" if isinstance(w, ttk.Combobox) else "normal"))
        self.stop_btn.configure(state="normal" if on else "disabled")

    def request_stop(self):
        self.stop.set()
        self.stop_btn.configure(state="disabled")
        self.now.set("Stopping...")

    def work(self, jobs, opts, enc):
        """Runs in a background thread; only talks to the window through self.q."""
        post = self.q.put
        counts = {}
        keep_awake(True)
        try:
            if not (shutil.which("ffmpeg") and shutil.which("ffprobe")):
                post(("log", "Cannot start: ffmpeg and ffprobe must be installed and on PATH.", "bad"))
                return
            if not enc and self.found_encoder:
                enc = self.found_encoder
            elif not enc:
                post(("now", "Checking which video encoder this PC can use..."))
                post(("log", "Checking which video encoder this PC can use..."))
                enc = self.found_encoder = P.pick_encoder()
            post(("log", f"Encoder: {enc}"))
            for n, (iid, src) in enumerate(jobs, 1):
                if self.stop.is_set():
                    break
                post(("begin", iid, n, len(jobs), src.name))
                try:
                    if not src.is_file():
                        post(("log", f"  not found: {src}"))
                        status = "failed"
                    else:
                        status = P.prepare(src, opts, enc,
                                           log=lambda m: post(("log", m, "")),
                                           on_progress=lambda *a, i=iid: post(("progress", i, *a)),
                                           should_stop=self.stop.is_set)
                except Exception as e:  # probe errors, disk full, etc. - keep going with the next video
                    post(("log", f"  FAILED: {e}", "bad"))
                    status = "failed"
                counts[status] = counts.get(status, 0) + 1
                out = src.with_name(f"{src.stem}{opts.suffix}.mp4")
                post(("end", iid, status, out))
        finally:
            keep_awake(False)
            post(("finished", counts))

    def poll(self):
        try:
            while True:
                self.handle(*self.q.get_nowait())
        except queue.Empty:
            pass
        self.root.after(100, self.poll)

    def handle(self, kind, *a):
        if kind == "log":
            self.log(a[0], a[1] if len(a) > 1 else "")
        elif kind == "now":
            self.now.set(a[0])
        elif kind == "begin":
            iid, n, total, name = a
            self.tree.selection_set(iid)
            self.tree.see(iid)
            self.set_status(iid, "Starting...")
            self.now.set(f"Video {n} of {total}: {name}")
            self.bar["value"] = 0
            self.detail.set("Reading the video...")
            self.log(f"[{n}/{total}] {self.paths[iid]}", "head")
        elif kind == "progress":
            iid, pct, done, total, speed, eta = a
            self.bar["value"] = pct
            self.set_status(iid, f"Working {pct:.0f}%")
            self.detail.set(f"{pct:.1f}%   {P.fmt(done)} / {P.fmt(total)}   speed {speed:.1f}x   "
                            f"about {P.fmt(eta)} left")
        elif kind == "end":
            iid, status, out = a
            label = {"done": "Done", "skipped": "Done (already there)", "failed": "Failed", "stopped": "Stopped"}
            self.set_status(iid, label[status])
            if status in ("done", "skipped"):
                self.outputs[iid] = out
                self.bar["value"] = 100
        elif kind == "finished":
            counts = a[0]
            self.worker = None
            self.busy(False)
            parts = [f"{v} {k}" for k, v in counts.items()]
            summary = "Finished: " + (", ".join(parts) if parts else "nothing processed")
            self.log(summary, "bad" if counts.get("failed") else "good")
            self.now.set(summary + ("" if not counts.get("failed") else "  (see the log)"))
            self.detail.set("Double-click a finished video to show it in its folder." if
                            counts.get("done") or counts.get("skipped") else "")
            if self.closing:
                self.root.destroy()

    def on_close(self):
        if not self.worker:
            self.root.destroy()
            return
        if messagebox.askyesno("Still working", "A video is still being processed.\n"
                               "Stop it and close? The unfinished file will be removed.", parent=self.root):
            self.closing = True
            self.request_stop()  # the window closes once ffmpeg is stopped and the partial file is gone


def main():
    if os.name == "nt":
        try:
            ctypes.windll.shcore.SetProcessDpiAwareness(1)  # sharp text on scaled displays
        except Exception:
            pass
    root = tk.Tk()
    App(root, [f for f in sys.argv[1:] if f])
    root.mainloop()


if __name__ == "__main__":
    main()
