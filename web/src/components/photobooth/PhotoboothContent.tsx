"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import gsap from "gsap";
import { RevealText } from "@/components/RevealText";
import { useCamera } from "@/lib/useCamera";
import {
  healthUrl,
  printUrl,
  printerHeaders,
  RECEIPT,
} from "@/lib/photoboothConfig";
import { prefersReducedMotion } from "@/lib/prefersReducedMotion";
import { Stage, type StageHandle } from "./Stage";
import { Countdown } from "./Countdown";
import { ReceiptPreview } from "./ReceiptPreview";

type Phase =
  | "idle"        // camera live, shutter armed
  | "countdown"   // 4..1 running
  | "flashing"    // white flash + capturing in background
  | "preview"     // strip composed, auto-checking printer health
  | "printing"    // posting to /print
  | "printed"     // brief confirmation before resetting
  | "offline"     // printer unreachable — receipt + save / retake only
  | "error";

const PRINTED_HOLD_MS = 1600;
const HEALTH_TIMEOUT_MS = 3000;

export function PhotoboothContent() {
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState<string | null>(null);
  // Which photo of the strip we're currently working on (0-based).
  const [photoIndex, setPhotoIndex] = useState(0);
  // The accumulated strip — populated during the capture loop, frozen
  // when we hand off to the preview.
  const [strip, setStrip] = useState<Blob[]>([]);

  const { videoRef, status: cameraStatus, error: cameraError, capture } = useCamera({
    facingMode: "user",
    width: 1280,
    height: 720,
  });

  const stageRef = useRef<StageHandle>(null);
  const uiRef = useRef<HTMLDivElement>(null);
  // The capture and the flash race each other; we wait for both before
  // either kicking off the next countdown or showing the preview.
  const flashedRef = useRef(false);
  const pendingPhotoRef = useRef<Blob | null>(null);
  const stripRef = useRef<Blob[]>([]);

  // Hide the chrome any time the moment isn't "ready to capture" or "error".
  useEffect(() => {
    const el = uiRef.current;
    if (!el) return;
    const hidden = phase !== "idle" && phase !== "error";
    if (prefersReducedMotion()) {
      gsap.set(el, { autoAlpha: hidden ? 0 : 1 });
      return;
    }
    gsap.to(el, {
      autoAlpha: hidden ? 0 : 1,
      duration: hidden ? 0.3 : 0.5,
      ease: "power2.inOut",
    });
  }, [phase]);

  const tryAdvanceAfterCapture = useCallback(() => {
    if (!flashedRef.current || !pendingPhotoRef.current) return;
    const blob = pendingPhotoRef.current;
    pendingPhotoRef.current = null;
    flashedRef.current = false;

    stripRef.current.push(blob);
    const captured = stripRef.current.length;

    if (captured >= RECEIPT.photoCount) {
      // Last photo — freeze the strip and hand off to the preview.
      setStrip([...stripRef.current]);
      stripRef.current = [];
      setPhase("preview");
    } else {
      setPhotoIndex(captured);
      window.setTimeout(() => setPhase("countdown"), RECEIPT.betweenPhotosMs);
    }
  }, []);

  const startCountdown = useCallback(() => {
    if (phase !== "idle") return;
    if (cameraStatus !== "ready") return;
    setError(null);
    flashedRef.current = false;
    pendingPhotoRef.current = null;
    stripRef.current = [];
    setStrip([]);
    setPhotoIndex(0);
    setPhase("countdown");
  }, [phase, cameraStatus]);

  const onCountdownDone = useCallback(async () => {
    setPhase("flashing");
    // Fire the flash and capture in parallel — they race, both finishing
    // populates pendingPhotoRef + flashedRef and tryAdvance picks up.
    stageRef.current?.flash().then(() => {
      flashedRef.current = true;
      tryAdvanceAfterCapture();
    });
    try {
      const blob = await capture(true);
      pendingPhotoRef.current = blob;
      tryAdvanceAfterCapture();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setPhase("error");
    }
  }, [capture, tryAdvanceAfterCapture]);

  const sendToPrinter = useCallback(async (photos: Blob[]) => {
    setPhase("printing");
    setError(null);
    try {
      const form = new FormData();
      photos.forEach((blob) => form.append("photos", blob, "photo.jpg"));
      form.append("brand", RECEIPT.brand);
      form.append("lines", JSON.stringify(RECEIPT.lines));
      form.append("feed_lines", String(RECEIPT.feedLines));

      const res = await fetch(printUrl(), {
        method: "POST",
        body: form,
        headers: printerHeaders(),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(text || `print failed (${res.status})`);
      }

      setPhase("printed");
      window.setTimeout(() => {
        setStrip([]);
        setPhase("idle");
      }, PRINTED_HOLD_MS);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setPhase("offline");
    }
  }, []);

  // Once the strip is composed, see if the Pi answers. If yes, fire the
  // print automatically — no extra tap. If no, fall to the offline view
  // where the user can still save the digital copy or retake.
  const autoCheckedRef = useRef(false);
  useEffect(() => {
    if (phase !== "preview") {
      autoCheckedRef.current = false;
      return;
    }
    if (autoCheckedRef.current) return;
    autoCheckedRef.current = true;

    let cancelled = false;
    (async () => {
      const ctl = new AbortController();
      const timeout = window.setTimeout(() => ctl.abort(), HEALTH_TIMEOUT_MS);
      let healthy = false;
      try {
        const res = await fetch(healthUrl(), {
          headers: printerHeaders(),
          signal: ctl.signal,
          cache: "no-store",
        });
        healthy = res.ok;
      } catch {
        healthy = false;
      } finally {
        window.clearTimeout(timeout);
      }
      if (cancelled) return;
      if (healthy) {
        sendToPrinter(strip);
      } else {
        setError("currently the printer is offline");
        setPhase("offline");
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [phase, sendToPrinter, strip]);

  const handleRetake = useCallback(() => {
    setStrip([]);
    setError(null);
    setPhase("idle");
  }, []);

  const totalPhotos = RECEIPT.photoCount;
  const currentShot = Math.min(totalPhotos, photoIndex + 1);
  const showCounter = phase === "countdown" || phase === "flashing";

  return (
    <>
      <Stage
        ref={stageRef}
        videoRef={videoRef}
        status={cameraStatus}
        error={cameraError}
      />

      <Countdown active={phase === "countdown"} onDone={onCountdownDone} />

      {phase === "idle" && (
        <button
          type="button"
          onClick={startCountdown}
          aria-label="Take photos"
          disabled={cameraStatus !== "ready"}
          style={{
            position: "fixed",
            inset: 0,
            background: "transparent",
            border: "none",
            padding: 0,
            margin: 0,
            cursor: cameraStatus === "ready" ? "pointer" : "default",
            zIndex: 5,
          }}
        />
      )}

      {(phase === "preview" ||
        phase === "printing" ||
        phase === "printed" ||
        phase === "offline") && (
        <ReceiptPreview
          photos={strip}
          brand={RECEIPT.brand}
          lines={RECEIPT.lines}
          status={
            phase === "printing"
              ? "printing"
              : phase === "printed"
                ? "printed"
                : phase === "offline"
                  ? "offline"
                  : "checking"
          }
          error={error}
          onRetake={handleRetake}
        />
      )}

      <div
        ref={uiRef}
        style={{
          position: "fixed",
          inset: 0,
          padding: "var(--page-pad)",
          pointerEvents: "none",
          color: "var(--white)",
          zIndex: 10,
          display: "grid",
          gridTemplateRows: "auto 1fr auto",
        }}
      >
        <header
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "flex-start",
            gap: "1rem",
          }}
        >
          <RevealText
            as="span"
            triggerOnScroll={false}
            delay={0.2}
            style={{
              fontSize: "var(--text-sm)",
              letterSpacing: "0.2em",
              textTransform: "uppercase",
              mixBlendMode: "difference",
            }}
          >
            groupdynamics.net / photobooth
          </RevealText>
          <RevealText
            as="span"
            triggerOnScroll={false}
            delay={0.35}
            style={{
              fontSize: "var(--text-xs)",
              letterSpacing: "0.3em",
              textTransform: "uppercase",
              textAlign: "right",
              mixBlendMode: "difference",
            }}
          >
            {showCounter ? `${currentShot} / ${totalPhotos}` : "est. 2026"}
          </RevealText>
        </header>

        <div />

        <footer
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "flex-end",
            gap: "1rem",
          }}
        >
          <RevealText
            as="span"
            triggerOnScroll={false}
            delay={0.5}
            style={{
              fontSize: "var(--text-xs)",
              letterSpacing: "0.3em",
              textTransform: "uppercase",
              mixBlendMode: "difference",
            }}
          >
            salt lake city, ut 84105
          </RevealText>

          <button
            type="button"
            onClick={startCountdown}
            disabled={phase !== "idle" || cameraStatus !== "ready"}
            aria-label="Take photos"
            className="hover:opacity-50 transition-opacity"
            style={{
              appearance: "none",
              background: "transparent",
              border: "none",
              padding: "1.25rem 1.5rem",
              margin: "-1.25rem -1.5rem",
              fontFamily: "var(--font-abc)",
              fontSize: "var(--text-xs)",
              letterSpacing: "0.3em",
              textTransform: "uppercase",
              textAlign: "right",
              color: "var(--white)",
              mixBlendMode: "difference",
              cursor:
                phase === "idle" && cameraStatus === "ready"
                  ? "pointer"
                  : "default",
              pointerEvents: "auto",
            }}
          >
            [ press to capture ]
          </button>
        </footer>
      </div>

      {phase === "error" && error && (
        <div
          role="alert"
          style={{
            position: "fixed",
            top: "var(--page-pad)",
            left: "50%",
            transform: "translateX(-50%)",
            padding: "0.75rem 1rem",
            border: "1px solid var(--red)",
            color: "var(--red)",
            background: "var(--white)",
            fontSize: "var(--text-xs)",
            letterSpacing: "0.2em",
            textTransform: "uppercase",
            zIndex: 50,
            cursor: "pointer",
          }}
          onClick={() => {
            setError(null);
            setPhase("idle");
          }}
        >
          {error} — tap to dismiss
        </div>
      )}
    </>
  );
}
