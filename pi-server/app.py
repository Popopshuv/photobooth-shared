"""Photobooth print server — runs on the Raspberry Pi.

Stripped-down sibling of the original kiosk server. The camera moved into
the browser (getUserMedia), so the Pi only does what only the Pi can do:
talk to the USB thermal printer.

Endpoints:
  GET  /health    -> {"ok": true, ...}
  GET  /stream    -> MJPEG (multipart/x-mixed-replace), aim the Pi camera
                     at the printer so users watch their receipt print live.
                     Auth via ?token= (img tags can't send Authorization).
  POST /print     -> multipart photos + brand + lines, sent to the printer

A shared bearer token (PHOTOBOOTH_PRINT_TOKEN) is required on /print and
/stream, and optional on /health. Without a token the server refuses to
start so a mis-configured deploy can't end up wide open behind a
Cloudflare Tunnel.

Run:
    python3 app.py            # binds 0.0.0.0:8000

Env (everything else mirrors the kiosk server):
    PHOTOBOOTH_PORT             default 8000
    PHOTOBOOTH_PRINT_TOKEN      REQUIRED. shared secret with the web app
    PHOTOBOOTH_ALLOW_ORIGIN     CORS allowlist, comma-sep. Default "*"
    PHOTOBOOTH_RATE_PER_MIN     soft per-IP /print cap. Default 6
    PHOTOBOOTH_PRINTER_VID      USB vendor id (hex). Default 0x6868
    PHOTOBOOTH_PRINTER_PID      USB product id (hex). Default 0x0200
    PHOTOBOOTH_PRINTER_FEED     trailing blank-line feeds. Default 6
    PHOTOBOOTH_PRINTER_HEAD_DOTS print-head width. Default 384 (58mm)
    PHOTOBOOTH_BRAND_FONT_PX    brand wordmark size. Default 13
    PHOTOBOOTH_BODY_FONT_PX     receipt body size. Default 13
    PHOTOBOOTH_PHOTO_BRIGHTNESS default 1.4
    PHOTOBOOTH_PHOTO_GAMMA      default 2.4
    PHOTOBOOTH_PHOTO_SHARPNESS  default 2.0
    PHOTOBOOTH_PHOTO_CONTRAST   default 0.9
    PHOTOBOOTH_STREAM_ENABLED   1 to expose /stream, 0 to disable. Default 1
    PHOTOBOOTH_STREAM_WIDTH     capture width.  Default 640
    PHOTOBOOTH_STREAM_HEIGHT    capture height. Default 480
    PHOTOBOOTH_STREAM_FPS       broadcast fps.  Default 8
    PHOTOBOOTH_STREAM_QUALITY   JPEG quality 1-95. Default 70
"""

from __future__ import annotations

import hmac
import io
import json
import os
import random
import threading
import time
from collections import defaultdict, deque
from typing import Optional

from flask import Flask, Response, jsonify, request
from flask_cors import CORS
from PIL import Image, ImageDraw, ImageEnhance, ImageFont


# ---------- config ------------------------------------------------------------

PRINT_TOKEN = os.environ.get("PHOTOBOOTH_PRINT_TOKEN", "").strip()
if not PRINT_TOKEN:
    raise SystemExit(
        "PHOTOBOOTH_PRINT_TOKEN is required. Generate one with "
        "`openssl rand -hex 32` and set it in the systemd unit."
    )

_allow_origin_raw = os.environ.get("PHOTOBOOTH_ALLOW_ORIGIN", "*").strip()
# flask-cors accepts a string ("*" or one origin) or a list. Comma-split
# so multi-origin allowlists like "https://a.com,https://b.com" work.
if "," in _allow_origin_raw:
    ALLOW_ORIGIN: object = [o.strip() for o in _allow_origin_raw.split(",") if o.strip()]
else:
    ALLOW_ORIGIN = _allow_origin_raw
RATE_PER_MIN = int(os.environ.get("PHOTOBOOTH_RATE_PER_MIN", "6"))

PRINTER_VID = int(os.environ.get("PHOTOBOOTH_PRINTER_VID", "0x6868"), 16)
PRINTER_PID = int(os.environ.get("PHOTOBOOTH_PRINTER_PID", "0x0200"), 16)
PRINTER_FEED_LINES = int(os.environ.get("PHOTOBOOTH_PRINTER_FEED", "6"))
PRINTER_HEAD_DOTS = int(os.environ.get("PHOTOBOOTH_PRINTER_HEAD_DOTS", "384"))

BRAND_FONT_PX = int(os.environ.get("PHOTOBOOTH_BRAND_FONT_PX", "13"))
BODY_FONT_PX = int(os.environ.get("PHOTOBOOTH_BODY_FONT_PX", "13"))

# Same tone-mapping defaults as the kiosk server. Thermal heads threshold
# at ~50% gray so faces collapse to black blobs unless we lift mids hard.
PHOTO_BRIGHTNESS = float(os.environ.get("PHOTOBOOTH_PHOTO_BRIGHTNESS", "1.4"))
PHOTO_GAMMA = float(os.environ.get("PHOTOBOOTH_PHOTO_GAMMA", "2.4"))
PHOTO_SHARPNESS = float(os.environ.get("PHOTOBOOTH_PHOTO_SHARPNESS", "2.0"))
PHOTO_CONTRAST = float(os.environ.get("PHOTOBOOTH_PHOTO_CONTRAST", "0.9"))

STREAM_ENABLED = os.environ.get("PHOTOBOOTH_STREAM_ENABLED", "1").strip() not in (
    "0",
    "false",
    "False",
    "",
)
STREAM_WIDTH = int(os.environ.get("PHOTOBOOTH_STREAM_WIDTH", "640"))
STREAM_HEIGHT = int(os.environ.get("PHOTOBOOTH_STREAM_HEIGHT", "480"))
STREAM_FPS = max(1, int(os.environ.get("PHOTOBOOTH_STREAM_FPS", "8")))
STREAM_QUALITY = max(1, min(95, int(os.environ.get("PHOTOBOOTH_STREAM_QUALITY", "70"))))


# ---------- flask app ---------------------------------------------------------

app = Flask(__name__)
CORS(app, resources={r"/*": {"origins": ALLOW_ORIGIN}})


# In-memory token-bucket per remote IP. Not durable, not strict — just
# enough to slow down accidental loops or someone walking through the
# token. Reset on process restart.
_rate_bucket: dict[str, deque] = defaultdict(deque)
_rate_lock = threading.Lock()


def _client_ip() -> str:
    # Trust the first hop in X-Forwarded-For when behind cloudflared.
    fwd = request.headers.get("X-Forwarded-For")
    if fwd:
        return fwd.split(",")[0].strip()
    return request.remote_addr or "unknown"


def _rate_limited(ip: str) -> bool:
    now = time.time()
    cutoff = now - 60.0
    with _rate_lock:
        q = _rate_bucket[ip]
        while q and q[0] < cutoff:
            q.popleft()
        if len(q) >= RATE_PER_MIN:
            return True
        q.append(now)
    return False


def _check_auth() -> Optional[Response]:
    header = request.headers.get("Authorization", "")
    expected = f"Bearer {PRINT_TOKEN}"
    if not hmac.compare_digest(header, expected):
        return jsonify(ok=False, error="unauthorized"), 401
    return None


def _check_stream_auth() -> Optional[Response]:
    # Browsers can't attach Authorization headers to <img src>, so /stream
    # also accepts ?token=. Same secret, leakier surface — that's why the
    # token is already public-by-design (NEXT_PUBLIC_PRINTER_TOKEN).
    token = request.args.get("token", "")
    if not token:
        header = request.headers.get("Authorization", "")
        if header.startswith("Bearer "):
            token = header[len("Bearer "):]
    if not hmac.compare_digest(token, PRINT_TOKEN):
        return jsonify(ok=False, error="unauthorized"), 401
    return None


# ---------- mjpeg broadcaster -------------------------------------------------

class _CameraBroadcaster:
    """Single-camera, many-consumer JPEG fan-out.

    The first /stream request spins up the picamera2 capture thread. The
    last one to disconnect tears it down so the camera frees up between
    sessions. Frames are tagged with a monotonic seq so consumers can
    block-wait for the next one without busy-polling.
    """

    def __init__(self) -> None:
        self._cond = threading.Condition()
        self._jpeg: Optional[bytes] = None
        self._seq = 0
        self._refs = 0
        self._running = False
        self._thread: Optional[threading.Thread] = None
        self._error: Optional[str] = None

    @property
    def error(self) -> Optional[str]:
        with self._cond:
            return self._error

    def attach(self) -> None:
        with self._cond:
            self._refs += 1
            if self._running:
                return
            self._error = None
            self._running = True
            self._thread = threading.Thread(target=self._loop, daemon=True)
            self._thread.start()

    def detach(self) -> None:
        with self._cond:
            if self._refs > 0:
                self._refs -= 1
            if self._refs == 0:
                self._running = False
                self._cond.notify_all()

    def _loop(self) -> None:
        try:
            from picamera2 import Picamera2  # type: ignore
        except Exception as exc:
            with self._cond:
                self._error = f"picamera2 unavailable: {exc}"
                self._running = False
                self._cond.notify_all()
            print(f"[stream] {self._error}", flush=True)
            return

        cam = None
        try:
            cam = Picamera2()
            cfg = cam.create_video_configuration(
                main={"size": (STREAM_WIDTH, STREAM_HEIGHT), "format": "RGB888"}
            )
            cam.configure(cfg)
            cam.start()
            interval = 1.0 / STREAM_FPS
            print(
                f"[stream] camera up {STREAM_WIDTH}x{STREAM_HEIGHT} @ {STREAM_FPS}fps",
                flush=True,
            )
            while True:
                with self._cond:
                    if not self._running:
                        break
                t0 = time.time()
                try:
                    arr = cam.capture_array()
                    img = Image.fromarray(arr)
                    buf = io.BytesIO()
                    img.save(buf, format="JPEG", quality=STREAM_QUALITY)
                    data = buf.getvalue()
                except Exception as exc:
                    print(f"[stream] capture skipped: {exc}", flush=True)
                    time.sleep(0.25)
                    continue
                with self._cond:
                    self._jpeg = data
                    self._seq += 1
                    self._cond.notify_all()
                dt = time.time() - t0
                if dt < interval:
                    time.sleep(interval - dt)
        except Exception as exc:
            with self._cond:
                self._error = f"camera init failed: {exc}"
            print(f"[stream] {self._error}", flush=True)
        finally:
            if cam is not None:
                try:
                    cam.stop()
                except Exception:
                    pass
                try:
                    cam.close()
                except Exception:
                    pass
            with self._cond:
                self._running = False
                self._jpeg = None
                self._cond.notify_all()
            print("[stream] camera down", flush=True)

    def iter_frames(self):
        seen = 0
        while True:
            with self._cond:
                while self._running and self._seq == seen:
                    # Bail after a brief idle if the camera died on init so
                    # the HTTP response can close cleanly.
                    self._cond.wait(timeout=5.0)
                if not self._running and self._jpeg is None:
                    return
                if self._seq == seen:
                    continue
                seen = self._seq
                data = self._jpeg
            if data is not None:
                yield data


_CAMERA = _CameraBroadcaster()


# ---------- bitmap text rendering --------------------------------------------

_FONT_CACHE: dict[int, ImageFont.FreeTypeFont] = {}


def _load_mono_font(size: int) -> ImageFont.FreeTypeFont:
    if size in _FONT_CACHE:
        return _FONT_CACHE[size]
    candidates = [
        "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf",
        "/usr/share/fonts/truetype/freefont/FreeMono.ttf",
        "/Library/Fonts/Menlo.ttc",
        "/System/Library/Fonts/Menlo.ttc",
    ]
    for path in candidates:
        if os.path.exists(path):
            try:
                font = ImageFont.truetype(path, size)
                _FONT_CACHE[size] = font
                return font
            except Exception:
                continue
    return ImageFont.load_default()


def _render_lines_to_bitmap(
    lines: list,
    width_dots: int,
    font_size: int,
    align: str = "left",
) -> Image.Image:
    """Render a list of receipt rows as a 1-bit bitmap (black on white).

    Each item:
      - str             — single full-width line
      - [label, value]  — two-column row (label flush left, value flush right)
      - None            — half-height blank-line spacer

    Strings are lowercased at render time. align controls plain string
    alignment ("left" | "center"); two-column rows always do label-left,
    value-right.
    """
    font = _load_mono_font(font_size)
    bbox = font.getbbox("Mg")
    line_h = bbox[3] - bbox[1] + max(2, font_size // 4)

    total_h = 0
    for line in lines:
        if line is None:
            total_h += line_h // 2
        else:
            total_h += line_h
    total_h = max(total_h, line_h)

    img = Image.new("L", (width_dots, total_h), 255)
    draw = ImageDraw.Draw(img)
    draw.fontmode = "1"  # disable AA — looks like dot noise after threshold

    y = 0
    for line in lines:
        if line is None:
            y += line_h // 2
            continue
        if isinstance(line, (list, tuple)) and len(line) == 2:
            label = str(line[0]).lower()
            value = str(line[1]).lower()
            draw.text((0, y), label, fill=0, font=font)
            vbox = draw.textbbox((0, 0), value, font=font)
            value_w = vbox[2] - vbox[0]
            draw.text((width_dots - value_w, y), value, fill=0, font=font)
        else:
            text = str(line).lower()
            if align == "center":
                tbox = draw.textbbox((0, 0), text, font=font)
                tw = tbox[2] - tbox[0]
                draw.text(((width_dots - tw) // 2, y), text, fill=0, font=font)
            else:
                draw.text((0, y), text, fill=0, font=font)
        y += line_h

    return img.convert("1", dither=Image.NONE)


def _prep_photo_for_thermal(img: Image.Image) -> Image.Image:
    """Convert a captured photo into a 1-bit bitmap that prints with as
    much detail as a 1-bit thermal head can carry."""
    if img.mode != "L":
        img = img.convert("L")
    img = ImageEnhance.Brightness(img).enhance(PHOTO_BRIGHTNESS)
    img = ImageEnhance.Sharpness(img).enhance(PHOTO_SHARPNESS)
    img = ImageEnhance.Contrast(img).enhance(PHOTO_CONTRAST)

    inv = 1.0 / max(0.1, PHOTO_GAMMA)
    lut = [min(255, int(255 * ((i / 255) ** inv))) for i in range(256)]
    img = img.point(lut)

    if img.width != PRINTER_HEAD_DOTS:
        ratio = PRINTER_HEAD_DOTS / img.width
        new_h = max(1, int(round(img.height * ratio)))
        img = img.resize((PRINTER_HEAD_DOTS, new_h), Image.LANCZOS)
    return img.convert("1", dither=Image.FLOYDSTEINBERG)


def _stack_photos_vertical(
    photos: list,
    width_dots: int,
    gap_px: int = 6,
) -> Optional[Image.Image]:
    if not photos:
        return None
    if len(photos) == 1:
        return photos[0]
    total_h = sum(p.height for p in photos) + gap_px * (len(photos) - 1)
    strip = Image.new("1", (width_dots, total_h), 1)
    y = 0
    for i, p in enumerate(photos):
        if i > 0:
            y += gap_px
        x = max(0, (width_dots - p.width) // 2)
        strip.paste(p, (x, y))
        y += p.height
    return strip


def _print_receipt_escpos(
    photo: Optional[Image.Image],
    brand: str,
    lines: list,
    feed_lines: int,
) -> None:
    from escpos.printer import Usb

    printer = Usb(PRINTER_VID, PRINTER_PID, profile="default")
    try:
        brand_img = _render_lines_to_bitmap(
            [brand],
            width_dots=PRINTER_HEAD_DOTS,
            font_size=BRAND_FONT_PX,
            align="left",
        )
        printer.image(brand_img, impl="bitImageRaster")
        printer._raw(b"\n")

        if photo is not None:
            printer.image(photo, impl="bitImageRaster")
        printer._raw(b"\n")

        body_rows: list = list(lines)
        body_rows.append(None)
        date_str = time.strftime("%Y-%m-%d %H:%M") + " UTC"
        ticket_str = f"#{random.randint(1000, 9999)}"
        body_rows.append(["DATE", date_str])
        body_rows.append(["TICKET", ticket_str])

        body_img = _render_lines_to_bitmap(
            body_rows,
            width_dots=PRINTER_HEAD_DOTS,
            font_size=BODY_FONT_PX,
            align="left",
        )
        printer.image(body_img, impl="bitImageRaster")

        for _ in range(feed_lines):
            printer._raw(b"\n")
    finally:
        try:
            printer.close()
        except Exception:
            pass


# ---------- routes ------------------------------------------------------------


@app.route("/health")
def health():
    return jsonify(
        ok=True,
        printer_vid=hex(PRINTER_VID),
        printer_pid=hex(PRINTER_PID),
        head_dots=PRINTER_HEAD_DOTS,
        rate_per_min=RATE_PER_MIN,
        stream_enabled=STREAM_ENABLED,
        stream_error=_CAMERA.error,
    )


@app.route("/stream")
def stream():
    if not STREAM_ENABLED:
        return jsonify(ok=False, error="stream disabled"), 404
    auth_err = _check_stream_auth()
    if auth_err is not None:
        return auth_err

    _CAMERA.attach()
    boundary = b"frame"

    def gen():
        try:
            for jpg in _CAMERA.iter_frames():
                yield (
                    b"--" + boundary + b"\r\n"
                    b"Content-Type: image/jpeg\r\n"
                    b"Content-Length: " + str(len(jpg)).encode() + b"\r\n\r\n"
                    + jpg + b"\r\n"
                )
        finally:
            _CAMERA.detach()

    resp = Response(gen(), mimetype=f"multipart/x-mixed-replace; boundary={boundary.decode()}")
    # Defeat any intermediary buffering — frames need to flush immediately.
    resp.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
    resp.headers["Pragma"] = "no-cache"
    resp.headers["X-Accel-Buffering"] = "no"
    return resp


@app.route("/print", methods=["POST"])
def print_image():
    auth_err = _check_auth()
    if auth_err is not None:
        return auth_err

    ip = _client_ip()
    if _rate_limited(ip):
        return jsonify(ok=False, error="rate limited"), 429

    photo_files = request.files.getlist("photos")
    if not photo_files and "photo" in request.files:
        photo_files = [request.files["photo"]]
    if not photo_files:
        return jsonify(ok=False, error="no photos in request"), 400

    try:
        prepped = []
        for pf in photo_files:
            img = Image.open(pf.stream)
            if img.mode in ("RGBA", "LA"):
                # Flatten transparency onto white before tone-mapping —
                # otherwise the alpha channel renders as black on the print.
                flat = Image.new("RGB", img.size, (255, 255, 255))
                flat.paste(img, mask=img.split()[-1])
                img = flat
            prepped.append(_prep_photo_for_thermal(img))
    except Exception as exc:
        return jsonify(ok=False, error=f"photo decode failed: {exc}"), 400

    photo_img = _stack_photos_vertical(prepped, PRINTER_HEAD_DOTS)

    brand = (request.form.get("brand") or "").strip() or "groupdynamics.net"
    try:
        lines = json.loads(request.form.get("lines", "[]"))
    except Exception:
        lines = []
    try:
        feed_lines = int(request.form.get("feed_lines", PRINTER_FEED_LINES))
    except ValueError:
        feed_lines = PRINTER_FEED_LINES

    print(
        f"[print] ip={ip} brand={brand!r} body={len(lines)} "
        f"photos={len(photo_files)} strip={photo_img.size if photo_img else None}",
        flush=True,
    )

    try:
        _print_receipt_escpos(photo_img, brand, lines, feed_lines)
        return jsonify(ok=True, method="escpos-native")
    except Exception as exc:
        print(f"[print] FAILED: {exc}", flush=True)
        return jsonify(ok=False, method="escpos-native", error=str(exc)), 500


# ---------- entrypoint --------------------------------------------------------

if __name__ == "__main__":
    port = int(os.environ.get("PHOTOBOOTH_PORT", "8000"))
    app.run(host="0.0.0.0", port=port, threaded=True, debug=False)
