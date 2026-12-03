"use client";

import { useEffect, useRef, useState } from "react";
import jsQR from "jsqr";
import { AlertTriangle, X } from "lucide-react";
import { Button } from "@/components/ui/button";

interface QrScannerProps {
  onDecode: (text: string) => void;
  onClose: () => void;
  /** Keep the camera running after a decode instead of closing it -- for scanning a stack of
   * items one after another (count-by-scan), not just picking a single product once. */
  continuous?: boolean;
}

/** After a continuous-mode decode, how long to ignore further reads -- the same code is still
 * sitting in frame for several video frames in a row; without this one physical scan would
 * count several times before the person moves to the next item. */
const RESCAN_COOLDOWN_MS = 1200;

/** Long edge of the offscreen decode canvas. Bigger than the old 480px so a small printed
 * label still has enough pixels-per-module to decode from further away or at an angle --
 * jsQR runs once per animation frame regardless, so this costs a bit of CPU, not scan speed. */
const DECODE_EDGE = 900;

/** The browser's own barcode reader (Chrome/Android, hardware accelerated) is markedly more
 * sensitive than jsQR's pure-JS decoder, especially on a small or angled code -- use it when
 * the device has it and fall back to jsQR (works everywhere, including iOS Safari) otherwise. */
interface DetectedBarcode { rawValue: string }
interface BarcodeDetectorLike { detect(source: CanvasImageSource): Promise<DetectedBarcode[]> }
declare global {
  interface Window { BarcodeDetector?: { new (opts?: { formats: string[] }): BarcodeDetectorLike } }
}

/** A code that's genuinely too small/far in the raw frame still often decodes fine once we
 * digitally crop to the middle and blow it up -- the same trick a dedicated scanner app's
 * "auto-zoom" does, just done in software instead of waiting for the person to move closer. */
const ZOOM_CROP_FRACTION = 0.45;

export function QrScanner({ onDecode, onClose, continuous }: QrScannerProps) {
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(true);
  const [justScanned, setJustScanned] = useState(false);

  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  // Keep a stable ref to the latest onDecode so the camera-lifecycle effect
  // below can run exactly once (mount/unmount) instead of restarting the
  // camera whenever the parent re-renders with a new function identity.
  const onDecodeRef = useRef(onDecode);
  useEffect(() => {
    onDecodeRef.current = onDecode;
  }, [onDecode]);
  const continuousRef = useRef(continuous);
  useEffect(() => {
    continuousRef.current = continuous;
  }, [continuous]);

  useEffect(() => {
    let stream: MediaStream | null = null;
    let frame: number | null = null;
    let stopped = false;
    let pausedUntil = 0;
    let busy = false;
    const detector = typeof window !== "undefined" && window.BarcodeDetector
      ? new window.BarcodeDetector({ formats: ["qr_code"] })
      : null;

    async function decode(canvas: HTMLCanvasElement, width: number, height: number): Promise<string | null> {
      if (detector) {
        try {
          const found = await detector.detect(canvas);
          if (found[0]?.rawValue) return found[0].rawValue;
        } catch {
          // Fall through to jsQR below.
        }
      }
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) return null;
      const imageData = ctx.getImageData(0, 0, width, height);
      return jsQR(imageData.data, width, height)?.data ?? null;
    }

    // A hoisted function declaration (not a hook-tracked callback) so it can
    // call itself for the next frame without a stale-closure lint concern.
    function tick() {
      if (stopped) return;
      const video = videoRef.current;
      const canvas = canvasRef.current;
      if (video && canvas && video.videoWidth && Date.now() >= pausedUntil && !busy) {
        busy = true;
        (async () => {
          const scale = Math.min(1, DECODE_EDGE / Math.max(video.videoWidth, video.videoHeight));
          const width = Math.round(video.videoWidth * scale);
          const height = Math.round(video.videoHeight * scale);
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext("2d", { willReadFrequently: true });
          if (!ctx) { busy = false; return; }
          ctx.drawImage(video, 0, 0, width, height);

          let code = await decode(canvas, width, height);
          if (!code) {
            // Nothing in the full frame -- try a digitally zoomed-in center crop, the same
            // move a dedicated scanner's auto-zoom makes for a code that's small or far away.
            const cw = Math.round(video.videoWidth * ZOOM_CROP_FRACTION);
            const ch = Math.round(video.videoHeight * ZOOM_CROP_FRACTION);
            const cx = (video.videoWidth - cw) / 2, cy = (video.videoHeight - ch) / 2;
            canvas.width = width; canvas.height = height;
            ctx.drawImage(video, cx, cy, cw, ch, 0, 0, width, height);
            code = await decode(canvas, width, height);
          }

          if (code) {
            if (!continuousRef.current) {
              stopped = true;
              stream?.getTracks().forEach((track) => track.stop());
              onDecodeRef.current(code);
              return;
            }
            // Keep the camera running -- count this one hit, then ignore the same
            // still-in-frame code for a bit before the next physical item can register.
            pausedUntil = Date.now() + RESCAN_COOLDOWN_MS;
            setJustScanned(true);
            setTimeout(() => setJustScanned(false), 350);
            onDecodeRef.current(code);
          }
          busy = false;
        })();
      }
      frame = requestAnimationFrame(tick);
    }

    (async () => {
      try {
        if (!navigator.mediaDevices?.getUserMedia) {
          throw new Error("NO_CAMERA_API");
        }
        const opened = await navigator.mediaDevices.getUserMedia({
          // "environment" = rear camera on a phone; desktops fall back to the only one. A
          // higher requested resolution gives the decoder more pixels per QR module to work
          // with on a small printed label -- the browser clamps to whatever the camera has.
          video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } },
          audio: false,
        });
        if (stopped) {
          opened.getTracks().forEach((track) => track.stop());
          return;
        }
        stream = opened;
        const [track] = opened.getVideoTracks();
        if (track && "applyConstraints" in track) {
          // Continuous autofocus where supported, so it keeps hunting for focus instead of
          // locking once and leaving a close-up label blurry.
          void track.applyConstraints({ advanced: [{ focusMode: "continuous" } as MediaTrackConstraintSet] }).catch(() => undefined);
          // Nudge the hardware zoom in a bit by default, like a dedicated scanner framing in
          // on the code -- only where the device actually exposes a zoom range.
          const caps = "getCapabilities" in track ? (track.getCapabilities() as MediaTrackCapabilities & { zoom?: { min: number; max: number } }) : null;
          if (caps?.zoom) {
            const target = caps.zoom.min + (caps.zoom.max - caps.zoom.min) * 0.3;
            void track.applyConstraints({ advanced: [{ zoom: target } as MediaTrackConstraintSet] }).catch(() => undefined);
          }
        }
        if (videoRef.current) {
          videoRef.current.srcObject = opened;
          await videoRef.current.play().catch(() => undefined);
        }
        setStarting(false);
        frame = requestAnimationFrame(tick);
      } catch (err) {
        if (stopped) return;
        const name = err instanceof Error ? err.name : "";
        setError(
          name === "NotAllowedError"
            ? "Camera permission denied. Allow it in your browser settings, or select the product from the list below."
            : name === "NotFoundError"
              ? "No camera on this device. Select the product from the list below."
              : "Could not start the camera. Select the product from the list below."
        );
        setStarting(false);
      }
    })();

    // Release the camera on unmount (e.g. Cancel, or the parent closing this
    // view) or if the effect re-runs.
    return () => {
      stopped = true;
      if (frame !== null) cancelAnimationFrame(frame);
      stream?.getTracks().forEach((track) => track.stop());
    };
  }, []);

  return (
    <div className="space-y-3 rounded-xl border border-border bg-muted/40 p-4">
      <div className="flex items-center justify-between">
        <p className="text-sm font-medium text-foreground">Scan product code</p>
        <button
          type="button"
          onClick={onClose}
          aria-label="Cancel scan"
          className="grid size-8 place-items-center rounded-full text-muted-foreground hover:bg-muted"
        >
          <X className="size-4" />
        </button>
      </div>

      {!error && (
        <div className="relative overflow-hidden rounded-lg border border-border bg-foreground">
          <video
            ref={videoRef}
            playsInline
            muted
            autoPlay
            className="max-h-[50vh] w-full object-contain"
          />
          {starting && (
            <div className="absolute inset-0 grid place-items-center bg-black/40 text-sm text-white">
              Starting camera…
            </div>
          )}
          <div className={`pointer-events-none absolute inset-8 rounded-lg border-2 transition-colors ${justScanned ? "border-success bg-success/20" : "border-white/70"}`} />
        </div>
      )}
      <canvas ref={canvasRef} className="hidden" />

      {error && (
        <div className="flex items-start gap-2 rounded-lg border border-warning/25 bg-warning-subtle px-3.5 py-3 text-sm text-warning">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      <Button type="button" variant="outline" onClick={onClose} className="w-full">
        Cancel
      </Button>
    </div>
  );
}

export default QrScanner;
