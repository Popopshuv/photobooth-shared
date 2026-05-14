# web

Next.js 16 photobooth frontend. Lives on the public internet, captures
from the user's camera (laptop or phone) via `getUserMedia`, shows a
receipt preview, and POSTs the strip to a remote Pi over a Cloudflare
Tunnel.

## Local dev

```bash
cp .env.example .env.local
# fill in NEXT_PUBLIC_PRINTER_URL and NEXT_PUBLIC_PRINTER_TOKEN
npm install
npm run dev
# open http://localhost:3000
```

`getUserMedia` works on `localhost` over HTTP. On any other host —
including LAN IPs like `192.168.1.x` — browsers require HTTPS.
Run `next dev --experimental-https` if you need to test from a phone
on your LAN, or just deploy to Vercel and use a preview URL.

## Environment variables

- `NEXT_PUBLIC_PRINTER_URL` — public origin of the Pi server, no
  trailing slash. e.g. `https://printer.yourdomain.com`.
- `NEXT_PUBLIC_PRINTER_TOKEN` — shared bearer secret. Same value as
  `PHOTOBOOTH_PRINT_TOKEN` on the Pi.

Both are `NEXT_PUBLIC_*` because they ship to the browser. The token
is *not* a true secret in the cryptographic sense — it's the printer's
front door. Treat it like a Wi-Fi password: rotate if it leaks. The
real defense against abuse is the per-IP rate limit on the Pi.

## Deploying

Set both env vars in your host (Vercel project settings). The Pi
server's `PHOTOBOOTH_ALLOW_ORIGIN` should be the deployed origin
(e.g. `https://photobooth.yourdomain.com`) so the browser's CORS
preflight passes.

## What's where

- `src/components/photobooth/Stage.tsx` — getUserMedia surface
- `src/lib/useCamera.ts` — stream lifecycle + JPEG capture
- `src/components/photobooth/ReceiptPreview.tsx` — canvas composition,
  save-as-PNG, print button
- `src/components/photobooth/LivePrinter.tsx` — MJPEG `<img>` viewer
  pointed at the Pi's `/stream` endpoint; overlays the receipt during
  printing so the user watches their copy come off the thermal head
- `src/lib/photoboothConfig.ts` — receipt copy + printer/stream URL
  helpers

The reveal/transition machinery, fonts, and design tokens come from
the upstream `group-d-system` starter and follow the same rules
(see the parent project's `CLAUDE.md`).
