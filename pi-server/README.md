# pi-server

Flask print daemon for the photobooth. Runs on a Raspberry Pi (or any
Linux box with the thermal printer plugged into USB). Exposes:

- `GET /health` — liveness check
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

# project
cd ~/
git clone <your-fork> photobooth-shared
cd photobooth-shared/pi-server

python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
```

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
