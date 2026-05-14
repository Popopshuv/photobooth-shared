"use client";

import { useRef, useState } from "react";
import { Spinner } from "@/components/Spinner";
import { streamUrl } from "@/lib/photoboothConfig";

interface LivePrinterProps {
  /** When false the <img> is unmounted, releasing the camera on the Pi. */
  active: boolean;
  /** Status label rendered below the feed. */
  label?: string;
}

/**
 * Renders the Pi camera's MJPEG feed via a plain <img> tag. The src is
 * only set when `active` so navigating away tears the connection down
 * and the Pi releases the camera (last consumer triggers the broadcaster
 * to stop).
 */
export function LivePrinter({ active, label }: LivePrinterProps) {
  const imgRef = useRef<HTMLImageElement>(null);
  const [loaded, setLoaded] = useState(false);
  const [errored, setErrored] = useState(false);
  // Resolved once on mount — token + base are set at build time.
  const [src] = useState<string | null>(() => streamUrl());

  if (!active) return null;
  if (!src) {
    return (
      <div style={fallbackStyle}>
        <span style={muted}>stream unavailable — printer url or token not set</span>
      </div>
    );
  }

  return (
    <div
      style={{
        position: "relative",
        background: "#000",
        width: "min(80vw, 720px)",
        aspectRatio: "4 / 3",
        boxShadow: "0 8px 40px rgba(0,0,0,0.6)",
        overflow: "hidden",
        display: "grid",
        placeItems: "center",
      }}
    >
      {/* eslint-disable-next-line @next/next/no-img-element -- MJPEG can't go through next/image */}
      <img
        ref={imgRef}
        src={src}
        alt="live view of the printer"
        onLoad={() => setLoaded(true)}
        onError={() => setErrored(true)}
        style={{
          width: "100%",
          height: "100%",
          objectFit: "cover",
          opacity: loaded && !errored ? 1 : 0,
          transition: "opacity 200ms ease-out",
        }}
      />

      {!loaded && !errored && (
        <div style={overlayStyle}>
          <Spinner size={20} />
          <span style={muted}>connecting…</span>
        </div>
      )}

      {errored && (
        <div style={overlayStyle}>
          <span style={muted}>live feed unavailable</span>
        </div>
      )}

      {label && loaded && !errored && (
        <div
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            bottom: 0,
            padding: "0.6rem 0.8rem",
            background: "linear-gradient(to top, rgba(0,0,0,0.65), transparent)",
            color: "var(--white)",
            fontFamily: "var(--font-abc)",
            fontSize: "var(--text-xs)",
            letterSpacing: "0.3em",
            textTransform: "uppercase",
            display: "flex",
            alignItems: "center",
            gap: "0.6rem",
          }}
        >
          <span
            aria-hidden
            style={{
              width: 8,
              height: 8,
              borderRadius: "50%",
              background: "var(--red, #e23)",
              boxShadow: "0 0 0 0 rgba(238,34,51,0.7)",
              animation: "livePulse 1.6s ease-out infinite",
            }}
          />
          {label}
          <style>{`@keyframes livePulse {
            0%   { box-shadow: 0 0 0 0 rgba(238,34,51,0.7); }
            70%  { box-shadow: 0 0 0 10px rgba(238,34,51,0); }
            100% { box-shadow: 0 0 0 0 rgba(238,34,51,0); }
          }`}</style>
        </div>
      )}
    </div>
  );
}

const overlayStyle: React.CSSProperties = {
  position: "absolute",
  inset: 0,
  display: "grid",
  placeItems: "center",
  gap: "0.75rem",
  gridAutoFlow: "column",
  color: "var(--white)",
};

const muted: React.CSSProperties = {
  fontSize: "var(--text-xs)",
  letterSpacing: "0.3em",
  textTransform: "uppercase",
  opacity: 0.75,
};

const fallbackStyle: React.CSSProperties = {
  width: "min(80vw, 720px)",
  aspectRatio: "4 / 3",
  background: "#000",
  display: "grid",
  placeItems: "center",
  color: "var(--white)",
};
