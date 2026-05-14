# pi-server

Flask print daemon for the photobooth. Runs on a Raspberry Pi (or any
Linux box with the thermal printer plugged into USB). Exposes:

- `GET /health` — liveness check
- `GET /stream` — MJPEG live feed (point the Pi camera at the printer so
  users can watch their receipt come out). Auth via `?token=` since
  `<img>` tags can't send Authorization headers.
- `POST /print` — multipart photos + receipt copy → ESC/POS over USB

Public access is via a Cloudflare Tunnel (free, no port forwarding,
no static IP needed).

## Hardware assumptions

- A 58mm thermal printer using ESC/POS over USB (vendor 0x6868 default,
  override with `PHOTOBOOTH_PRINTER_VID`/`_PID`).
- The Pi user can talk to the USB device. On Raspberry Pi OS that
  usually means a udev rule or running with `sudo` — see the
  python-escpos docs.

## Install

```bash
# system deps
sudo apt update
sudo apt install -y libusb-1.0-0 fonts-dejavu-core

# camera stack — picamera2 is NOT pip-installable, only apt. Skip if
# you don't need /stream.
sudo apt install -y python3-picamera2 python3-libcamera

# project
cd ~/
git clone <your-fork> photobooth-shared
cd photobooth-shared/pi-server

# IMPORTANT: pass --system-site-packages so the venv can see the
# apt-installed picamera2/libcamera modules. Without this flag /stream
# will return "picamera2 unavailable".
python3 -m venv --system-site-packages .venv
source .venv/bin/activate
pip install -r requirements.txt
```

If you don't want a live stream, set `PHOTOBOOTH_STREAM_ENABLED=0` in
`.env` and skip the camera apt step.

## Configure

```bash
cp .env.example .env
# generate the shared token (paste into both this .env and web/.env.local)
openssl rand -hex 32 >> .env   # then edit .env to put the value on the right side of =
# fill in PHOTOBOOTH_PRINTER_VID/PID from `lsusb`
```

## Run (foreground, for testing)

```bash
set -a; source .env; set +a
python3 app.py
# in another terminal:
curl -i http://localhost:8000/health
```

## Run (systemd, for production)

`/etc/systemd/system/photobooth-print.service`:

```ini
[Unit]
Description=Photobooth print server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=pi
WorkingDirectory=/home/pi/photobooth-shared/pi-server
EnvironmentFile=/home/pi/photobooth-shared/pi-server/.env
ExecStart=/home/pi/photobooth-shared/pi-server/.venv/bin/python3 app.py
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now photobooth-print
journalctl -u photobooth-print -f
```

## Expose to the internet via Cloudflare Tunnel

You'll need a Cloudflare account and a domain on Cloudflare DNS.

```bash
# 1. install cloudflared
curl -L https://pkg.cloudflare.com/install.sh | sudo bash
sudo apt install -y cloudflared

# 2. log in (opens a browser, pick your domain)
cloudflared tunnel login

# 3. create a named tunnel
cloudflared tunnel create photobooth
# note the tunnel UUID it prints

# 4. wire a hostname to the tunnel
cloudflared tunnel route dns photobooth printer.yourdomain.com

# 5. config file
sudo mkdir -p /etc/cloudflared
sudo tee /etc/cloudflared/config.yml >/dev/null <<'EOF'
tunnel: photobooth
credentials-file: /home/pi/.cloudflared/<TUNNEL-UUID>.json
ingress:
  - hostname: printer.yourdomain.com
    service: http://localhost:8000
  - service: http_status:404
EOF

# 6. install + start as a service
sudo cloudflared service install
sudo systemctl enable --now cloudflared
sudo systemctl status cloudflared
```

Verify from a different network (e.g. your phone on cellular):

```bash
curl -i https://printer.yourdomain.com/health
# should return 200 with the same JSON as the local /health call
```

Then plug `https://printer.yourdomain.com` into the web app's
`NEXT_PUBLIC_PRINTER_URL` and you're live.

## Hardening notes

- `PHOTOBOOTH_ALLOW_ORIGIN` should be the deployed web app's origin.
  Default `*` works but means any page on the internet can call your
  printer if they have the token.
- `PHOTOBOOTH_RATE_PER_MIN` (default 6) is a soft cap per IP. Behind
  Cloudflare, every request will look like it comes from a Cloudflare
  edge IP unless you trust `X-Forwarded-For` (the server already
  reads it). Cloudflare can add an additional rate-limit rule in the
  dashboard if needed.
- For an extra layer, put a Cloudflare Access policy in front of the
  hostname (one-time email codes, Google login, etc.) — only users
  who clear Access ever reach the Flask app.
- `/stream` accepts the token in the URL (`?token=...`) because `<img>`
  tags can't set headers. The token is already public-by-design (it
  ships in the web bundle as `NEXT_PUBLIC_PRINTER_TOKEN`), so the
  surface is the same — just be aware the URL may end up in logs,
  browser history, or `Referer` headers. Don't paste prod URLs into
  shared chats.

## Live stream tuning

The MJPEG broadcaster is a single-camera, many-consumer fan-out. The
first viewer triggers picamera2 to start; the last to disconnect tears
it down so the camera frees up between sessions. Defaults aim for
"watch the printer chug" — low fps, low resolution, low bandwidth.

```bash
PHOTOBOOTH_STREAM_ENABLED=1        # set to 0 to disable /stream entirely
PHOTOBOOTH_STREAM_WIDTH=640
PHOTOBOOTH_STREAM_HEIGHT=480
PHOTOBOOTH_STREAM_FPS=8            # bump for smoother motion, costs CPU + bandwidth
PHOTOBOOTH_STREAM_QUALITY=70       # JPEG quality 1-95
```

The web app at `/print` keeps the receipt canvas mounted underneath the
live feed so `[save image]` keeps working through the print phase.
