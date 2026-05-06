# photobooth-shared

A two-piece photobooth: a hosted web app for capture + preview, and a
Raspberry Pi server for thermal printing. The web app lives anywhere
(Vercel, Netlify, your own hosting). The Pi sits on your home network
and exposes `/print` to the internet via a Cloudflare Tunnel.

```
                     getUserMedia                  bearer-token POST /print
  user's phone  ─────────────────►  web/        ──────────────────────────►   pi-server/
  or laptop      live preview        (Vercel)    https://printer.yourdomain     (Pi @ home)
                                                  via cloudflared tunnel
```

## Layout

- **`web/`** — Next.js 16 + React 19 + GSAP. Captures from `getUserMedia`,
  composes a receipt preview on a canvas, and either downloads the PNG
  or POSTs the strip to the Pi server. Read `web/README.md`.
- **`pi-server/`** — Flask app. Two endpoints: `GET /health`, `POST /print`.
  Bearer-token auth, basic per-IP rate limit, ESC/POS over USB to a
  thermal printer. Read `pi-server/README.md`.

## How they connect

The web app lives on the public internet; the Pi sits on residential
NAT. To bridge them:

1. **Cloudflare Tunnel** (`cloudflared`) runs as a daemon on the Pi.
   It opens an outbound connection to Cloudflare and gives you a
   stable public hostname (e.g. `https://printer.yourdomain.com`)
   that proxies to `localhost:8000` on the Pi. No port forwarding,
   no dynamic DNS, no exposed home IP.
2. **Bearer token** (`PHOTOBOOTH_PRINT_TOKEN`) gates every `/print`
   request. The same value is set as `NEXT_PUBLIC_PRINTER_TOKEN` in
   the web app. Anyone who finds the URL but not the token gets a 401.
3. **Rate limit** in the Pi server (`PHOTOBOOTH_RATE_PER_MIN`) caps
   accidental loops or someone walking through tokens.

If the Pi is offline, prints just fail with an error in the preview —
the user can still save the PNG locally.

## First-time setup

```bash
# 1. generate the shared secret
openssl rand -hex 32   # save this, you'll paste it into both .env files

# 2. set up the Pi (see pi-server/README.md for the cloudflared bits)
cd pi-server
cp .env.example .env   # paste the token, fill in your printer's USB ids

# 3. set up the web app
cd ../web
cp .env.example .env.local   # paste the same token + your tunnel URL
npm install
npm run dev
```

## Roadmap / nice-to-haves

- `@imgly/background-removal` in the browser to bring back the cutout
  look without needing rembg on the Pi.
- A queue endpoint so prints survive a brief Pi reboot.
- Optional Turnstile / hCaptcha on the web app to stop someone who
  finds the URL from spamming the printer (the rate limit is the
  current line of defense).
