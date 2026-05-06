"use client";

import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import gsap from "gsap";
import { prefersReducedMotion } from "@/lib/prefersReducedMotion";
import { type CameraStatus } from "@/lib/useCamera";

export interface StageHandle {
  /** Trigger the shutter flash. Resolves once the white animation finishes. */
  flash: () => Promise<void>;
}

interface StageProps {
  videoRef: React.RefObject<HTMLVideoElement | null>;
  status: CameraStatus;
  error: string | null;
}

/**
 * Full-bleed live camera view from getUserMedia. CSS-mirrored so the
 * preview behaves like a mirror; the shutter flash overlay sits on top.
 */
export const Stage = forwardRef<StageHandle, StageProps>(function Stage(
  { videoRef, status, error },
  ref,
) {
  const flashRef = useRef<HTMLDivElement>(null);

  useImperativeHandle(ref, () => ({
    flash() {
      return new Promise<void>((resolve) => {
        const el = flashRef.current;
        if (!el || prefersReducedMotion()) {
          resolve();
          return;
        }
        const tl = gsap.timeline({ onComplete: () => resolve() });
        tl.set(el, { opacity: 0, display: "block" })
          .to(el, { opacity: 1, duration: 0.05, ease: "power2.out" })
          .to(el, { opacity: 0, duration: 0.6, ease: "power2.inOut" })
          .set(el, { display: "none" });
      });
    },
  }));

  // Force playsinline + muted for iOS autoplay compliance. Without these,
  // mobile Safari will refuse to render the stream inline.
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    v.playsInline = true;
    v.muted = true;
  }, [videoRef]);

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        background: "var(--black)",
        overflow: "hidden",
        zIndex: 0,
      }}
    >
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted
        style={{
          position: "absolute",
          inset: 0,
          width: "100%",
          height: "100%",
          objectFit: "cover",
          // CSS mirror to match capture (which mirrors the canvas too).
          transform: "scaleX(-1)",
          opacity: status === "ready" ? 1 : 0,
          transition: "opacity 0.4s ease",
        }}
      />

      {(status === "denied" || status === "error" || status === "requesting") && (
        <div
          style={{
            position: "absolute",
            inset: 0,
            display: "grid",
            placeItems: "center",
            color: "var(--gray-3)",
            fontSize: "var(--text-sm)",
            letterSpacing: "0.15em",
            textTransform: "uppercase",
            padding: "var(--page-pad)",
            textAlign: "center",
          }}
        >
          {status === "requesting" && "requesting camera…"}
          {status === "denied" && "camera permission denied — check browser settings"}
          {status === "error" && (error ?? "camera unavailable")}
        </div>
      )}

      <div
        ref={flashRef}
        style={{
          position: "absolute",
          inset: 0,
          background: "var(--white)",
          opacity: 0,
          display: "none",
          pointerEvents: "none",
          zIndex: 5,
        }}
      />
    </div>
  );
});
