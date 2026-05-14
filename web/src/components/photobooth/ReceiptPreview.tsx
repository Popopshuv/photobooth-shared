"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import gsap from "gsap";
import { Spinner } from "@/components/Spinner";
import { RECEIPT } from "@/lib/photoboothConfig";
import { prefersReducedMotion } from "@/lib/prefersReducedMotion";
import { LivePrinter } from "./LivePrinter";

type ReceiptLine = string | null | readonly [string, string];

interface ReceiptPreviewProps {
  photos: Blob[];
  brand: string;
  lines: ReadonlyArray<ReceiptLine>;
  onRetake: () => void;
  /**
   * checking — health probe in flight, auto-print pending
   * printing — POST /print is in flight
   * printed  — confirmation tick before reset
   * offline  — printer unreachable; user can still save the digital copy
   */
  status: "checking" | "printing" | "printed" | "offline";
  error?: string | null;
}

// Layout constants — kept aligned with the Pi server's defaults so the
// preview matches the printed output as closely as a non-thermal display
// can. If you change BODY/BRAND font px on the Pi, mirror it here.
const HEAD_DOTS = RECEIPT.printerHeadDots;
const BRAND_PX = 13;
const BODY_PX = 13;
const PHOTO_GAP_PX = 6;
const SECTION_GAP_PX = 10;
const VERTICAL_PAD = 14;

interface LoadedPhoto {
  img: HTMLImageElement;
  w: number;
  h: number;
}

async function loadPhoto(blob: Blob): Promise<LoadedPhoto> {
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("photo decode failed"));
      el.src = url;
    });
    // Scale the photo so it fits the print-head width preserving aspect.
    const scale = HEAD_DOTS / img.naturalWidth;
    return {
      img,
      w: HEAD_DOTS,
      h: Math.max(1, Math.round(img.naturalHeight * scale)),
    };
  } finally {
    // Don't revoke yet — drawImage may be async on some browsers when the
    // ref is still in flight. We revoke after the canvas finishes rendering.
    queueMicrotask(() => URL.revokeObjectURL(url));
  }
}

function lineHeight(fontPx: number): number {
  return fontPx + Math.max(2, Math.floor(fontPx / 4));
}

function renderText(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  fontPx: number,
  align: CanvasTextAlign = "left",
) {
  ctx.font = `300 ${fontPx}px ABCMonumentGrotesk, ui-monospace, Menlo, monospace`;
  ctx.textAlign = align;
  ctx.textBaseline = "top";
  ctx.fillStyle = "#000";
  ctx.fillText(text.toLowerCase(), x, y);
}

export function ReceiptPreview({
  photos,
  brand,
  lines,
  onRetake,
  status,
  error,
}: ReceiptPreviewProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState(false);

  // Auto-append DATE + TICKET to mirror the server. We freeze these on
  // first mount so the preview matches whatever the Pi will actually
  // stamp — give-or-take a few seconds of clock skew.
  const stamp = useMemo(() => {
    const date = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    return {
      date:
        `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
        `${pad(date.getHours())}:${pad(date.getMinutes())} UTC`,
      ticket: `#${Math.floor(1000 + Math.random() * 9000)}`,
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setReady(false);

    (async () => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      const loaded = await Promise.all(photos.map(loadPhoto));
      if (cancelled) return;

      const brandH = lineHeight(BRAND_PX);
      const bodyLines: ReceiptLine[] = [
        ...lines,
        null,
        ["DATE", stamp.date],
        ["TICKET", stamp.ticket],
      ];
      const bodyH = bodyLines.reduce<number>((acc, line) => {
        if (line === null) return acc + Math.floor(lineHeight(BODY_PX) / 2);
        return acc + lineHeight(BODY_PX);
      }, 0);

      const photosH = loaded.reduce(
        (acc, p, i) => acc + p.h + (i > 0 ? PHOTO_GAP_PX : 0),
        0,
      );

      const total =
        VERTICAL_PAD +
        brandH +
        SECTION_GAP_PX +
        (photosH > 0 ? photosH + SECTION_GAP_PX : 0) +
        bodyH +
        VERTICAL_PAD;

      canvas.width = HEAD_DOTS;
      canvas.height = total;

      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      let y = VERTICAL_PAD;
      renderText(ctx, brand, 0, y, BRAND_PX, "left");
      y += brandH + SECTION_GAP_PX;

      for (let i = 0; i < loaded.length; i += 1) {
        const p = loaded[i];
        const x = Math.max(0, Math.floor((HEAD_DOTS - p.w) / 2));
        // Grayscale preview — closer to the printed output than the raw
        // colour photo, without the cost of doing a real Floyd-Steinberg
        // dither in the browser. The server still does the real dither.
        ctx.save();
        ctx.filter = "grayscale(1) contrast(1.1) brightness(1.1)";
        ctx.drawImage(p.img, x, y, p.w, p.h);
        ctx.restore();
        y += p.h;
        if (i < loaded.length - 1) y += PHOTO_GAP_PX;
      }
      if (loaded.length > 0) y += SECTION_GAP_PX;

      for (const line of bodyLines) {
        if (line === null) {
          y += Math.floor(lineHeight(BODY_PX) / 2);
          continue;
        }
        if (Array.isArray(line)) {
          renderText(ctx, line[0], 0, y, BODY_PX, "left");
          renderText(ctx, line[1], HEAD_DOTS, y, BODY_PX, "right");
        } else {
          renderText(ctx, line as string, 0, y, BODY_PX, "left");
        }
        y += lineHeight(BODY_PX);
      }

      if (!cancelled) setReady(true);
    })();

    return () => {
      cancelled = true;
    };
  }, [photos, brand, lines, stamp]);

  // Mount-in motion — long, gentle. Standard system reveal duration.
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    if (prefersReducedMotion()) {
      gsap.set(el, { autoAlpha: 1 });
      return;
    }
    gsap.fromTo(
      el,
      { autoAlpha: 0, y: 12 },
      { autoAlpha: 1, y: 0, duration: 0.6, ease: "power2.out" },
    );
  }, []);

  const handleSave = () => {
    const canvas = canvasRef.current;
    if (!canvas || !ready) return;
    canvas.toBlob((blob) => {
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      const ts = new Date()
        .toISOString()
        .replace(/[-:]/g, "")
        .replace(/\..+$/, "")
        .replace("T", "-");
      a.href = url;
      a.download = `photobooth-${ts}.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    }, "image/png");
  };

  // "busy" disables both retake + save while the printer is mid-job so
  // the user can't yank the strip out from under sendToPrinter.
  const busy = status === "printing";
  const offline = status === "offline";

  return (
    <div
      ref={rootRef}
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(26,26,26,0.92)",
        backdropFilter: "blur(8px)",
        WebkitBackdropFilter: "blur(8px)",
        zIndex: 30,
        display: "grid",
        gridTemplateRows: "1fr auto",
        opacity: 0,
        visibility: "hidden",
        padding: "var(--page-pad)",
        gap: "1.5rem",
      }}
    >
      <div
        style={{
          position: "relative",
          display: "grid",
          placeItems: "center",
          minHeight: 0,
          overflow: "auto",
        }}
      >
        {/* Receipt canvas stays mounted at all times so [save image] keeps
            working through the printing/printed phases. The live feed
            overlays it during print — same screen real-estate, no DOM
            churn for the canvas. */}
        <div
          style={{
            background: "var(--white)",
            padding: "0.75rem",
            boxShadow: "0 8px 40px rgba(0,0,0,0.6)",
            visibility:
              status === "printing" || status === "printed"
                ? "hidden"
                : "visible",
          }}
        >
          <canvas
            ref={canvasRef}
            style={{
              display: "block",
              // Display at 2x the dot grid for legibility on screens. We
              // disable smoothing so the preview reads as a print, not
              // a fuzzy photo of one.
              width: `${HEAD_DOTS * 1.6}px`,
              maxWidth: "min(80vw, 540px)",
              height: "auto",
              imageRendering: "pixelated",
            }}
          />
        </div>

        {(status === "printing" || status === "printed") && (
          <div
            style={{
              position: "absolute",
              inset: 0,
              display: "grid",
              placeItems: "center",
              pointerEvents: "none",
            }}
          >
            <LivePrinter
              active
              label={status === "printing" ? "printing live" : "all yours"}
            />
          </div>
        )}
      </div>

      <footer
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          gap: "1rem",
          color: "var(--white)",
        }}
      >
        <button
          type="button"
          onClick={onRetake}
          disabled={busy}
          className="hover:opacity-50 transition-opacity"
          style={{
            appearance: "none",
            background: "transparent",
            border: "none",
            padding: "0.75rem 0",
            margin: 0,
            fontFamily: "var(--font-abc)",
            fontSize: "var(--text-xs)",
            letterSpacing: "0.3em",
            textTransform: "uppercase",
            color: "var(--white)",
            cursor: busy ? "default" : "pointer",
          }}
        >
          [ retake ]
        </button>

        {status === "checking" && (
          <span
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "0.75rem",
              fontSize: "var(--text-xs)",
              letterSpacing: "0.3em",
              textTransform: "uppercase",
            }}
          >
            <Spinner size={16} /> connecting…
          </span>
        )}

        {busy && (
          <span
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "0.75rem",
              fontSize: "var(--text-xs)",
              letterSpacing: "0.3em",
              textTransform: "uppercase",
            }}
          >
            <Spinner size={16} /> printing…
          </span>
        )}

        {status === "printed" && (
          <span
            style={{
              fontSize: "var(--text-xs)",
              letterSpacing: "0.3em",
              textTransform: "uppercase",
            }}
          >
            printed
          </span>
        )}

        {offline && (
          <span
            role="alert"
            style={{
              fontSize: "var(--text-xs)",
              letterSpacing: "0.2em",
              textTransform: "uppercase",
              color: "var(--red)",
              flex: 1,
              textAlign: "center",
            }}
          >
            {error || "sorry — the printer is currently offline"}
          </span>
        )}

        <button
          type="button"
          onClick={handleSave}
          disabled={!ready || busy}
          className="hover:opacity-50 transition-opacity"
          style={{
            appearance: "none",
            background: "var(--white)",
            border: "none",
            padding: "0.85rem 1.5rem",
            margin: 0,
            fontFamily: "var(--font-abc)",
            fontSize: "var(--text-xs)",
            letterSpacing: "0.3em",
            textTransform: "uppercase",
            color: "var(--black)",
            cursor: !ready || busy ? "default" : "pointer",
          }}
        >
          [ save image ]
        </button>
      </footer>
    </div>
  );
}
