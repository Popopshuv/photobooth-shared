"use client";

import { useCallback, useEffect, useRef, useState } from "react";

export type CameraStatus = "idle" | "requesting" | "ready" | "denied" | "error";

interface UseCameraOptions {
  /** "user" = front camera (selfie), "environment" = back camera. */
  facingMode?: "user" | "environment";
  /** Ideal capture width in pixels. Browser picks the closest the camera supports. */
  width?: number;
  /** Ideal capture height. */
  height?: number;
}

/**
 * Acquire a camera stream from getUserMedia and bind it to a <video> ref.
 *
 * Captures the current frame via a private canvas → JPEG blob. The mirror
 * flip is applied at capture time (not just CSS), so the saved image
 * matches what the user sees on screen.
 */
export function useCamera({
  facingMode = "user",
  width = 1280,
  height = 720,
}: UseCameraOptions = {}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const [status, setStatus] = useState<CameraStatus>("idle");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!navigator.mediaDevices?.getUserMedia) {
      setStatus("error");
      setError("getUserMedia not supported in this browser");
      return;
    }

    let cancelled = false;
    setStatus("requesting");
    navigator.mediaDevices
      .getUserMedia({
        video: {
          facingMode,
          width: { ideal: width },
          height: { ideal: height },
        },
        audio: false,
      })
      .then((stream) => {
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;
        const video = videoRef.current;
        if (video) {
          video.srcObject = stream;
          video.play().catch(() => {
            /* iOS sometimes rejects autoplay until user gesture — tolerable. */
          });
        }
        setStatus("ready");
      })
      .catch((err: DOMException) => {
        if (cancelled) return;
        if (err.name === "NotAllowedError" || err.name === "PermissionDeniedError") {
          setStatus("denied");
          setError("camera permission denied");
        } else {
          setStatus("error");
          setError(`${err.name}: ${err.message}`);
        }
      });

    return () => {
      cancelled = true;
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    };
  }, [facingMode, width, height]);

  /**
   * Snap the current frame to a JPEG blob. Mirrors horizontally so the
   * saved still matches the (CSS-flipped) preview the user just saw.
   */
  const capture = useCallback(async (mirror = true): Promise<Blob> => {
    const video = videoRef.current;
    if (!video || video.readyState < 2) {
      throw new Error("camera not ready");
    }
    const w = video.videoWidth;
    const h = video.videoHeight;
    if (!w || !h) throw new Error("camera frame has no dimensions");

    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("could not acquire 2D context");

    if (mirror) {
      ctx.translate(w, 0);
      ctx.scale(-1, 1);
    }
    ctx.drawImage(video, 0, 0, w, h);

    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (blob) => (blob ? resolve(blob) : reject(new Error("toBlob returned null"))),
        "image/jpeg",
        0.92,
      );
    });
  }, []);

  return { videoRef, status, error, capture };
}
