/**
 * Where the Pi server lives.
 *
 * The Pi runs `pi-server/app.py` and exposes it publicly via Cloudflare
 * Tunnel — see `pi-server/README.md`. The web frontend is hosted (Vercel
 * etc.) and POSTs prints to that public URL with a shared bearer token.
 *
 * Both env vars are required at build time. There is no localhost
 * fallback: the web app does not run on the Pi.
 */
export function getPrinterBaseUrl(): string {
  const url = process.env.NEXT_PUBLIC_PRINTER_URL?.replace(/\/$/, "");
  if (!url) {
    if (typeof window !== "undefined") {
      // eslint-disable-next-line no-console
      console.warn(
        "[photobooth] NEXT_PUBLIC_PRINTER_URL is not set — /print will fail.",
      );
    }
    return "";
  }
  return url;
}

export function getPrinterToken(): string {
  return process.env.NEXT_PUBLIC_PRINTER_TOKEN ?? "";
}

export const printUrl = () => `${getPrinterBaseUrl()}/print`;
export const healthUrl = () => `${getPrinterBaseUrl()}/health`;

/**
 * MJPEG stream URL for the Pi camera. `<img>` tags can't set Authorization
 * headers, so the shared token rides as a query param. The token is
 * already `NEXT_PUBLIC_*` (in the client bundle), so this surface isn't
 * meaningfully weaker — just don't paste prod URLs into chat logs.
 *
 * Returns null if either the base URL or token is missing, so callers
 * can short-circuit rendering instead of pointing an <img> at "".
 */
export function streamUrl(): string | null {
  const base = getPrinterBaseUrl();
  const token = getPrinterToken();
  if (!base || !token) return null;
  return `${base}/stream?token=${encodeURIComponent(token)}`;
}

/**
 * Standard request headers for the Pi server. Bearer auth is the only
 * thing protecting the printer from internet randos — keep the token
 * out of source control.
 */
export function printerHeaders(extra: HeadersInit = {}): HeadersInit {
  const token = getPrinterToken();
  return {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...extra,
  };
}

/**
 * Receipt copy. The browser composes the receipt locally for the live
 * preview, then POSTs the same fields plus the captured photos to the
 * Pi which re-renders them through the native ESC/POS pipeline. Edit
 * the strings below to change what prints.
 */
export const RECEIPT = {
  brand: "groupdynamics.net",
  /**
   * Lines in the receipt body, in print order.
   *   - `string`              → renders full-width
   *   - `[label, value]`      → two-column row (label left, value right)
   *   - `null`                → blank-line spacer
   * The server auto-appends `DATE` and `TICKET` rows at the end.
   */
  lines: [
    "GROUP DYNAMICS",
    "SALT LAKE CITY, UTAH",
    "EST. 2026",
    null,
    ["ITEM", "1x PORTRAIT"],
    ["FORMAT", "THERMAL RECEIPT"],
    null,
    "THANK YOU FOR SITTING.",
  ] as ReadonlyArray<string | null | readonly [string, string]>,
  feedLines: 6,
  /** Number of photos per session — stacked vertically in the receipt strip. */
  photoCount: 4,
  /** Pause between flash and next countdown (ms). */
  betweenPhotosMs: 600,
  /**
   * Print-head dot width. 384 = standard 58mm thermal (203 DPI × 48mm
   * printable). Bump to 576 for 80mm printers. Used by the on-screen
   * preview only — the server has its own copy for the actual print.
   */
  printerHeadDots: 384,
} as const;
