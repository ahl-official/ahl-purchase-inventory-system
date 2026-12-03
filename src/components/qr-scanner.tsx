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

    // A hoisted function declaration (not a hook-tracked callback) so it can
    // call itself for the next frame without a stale-closure lint concern.
    function tick() {
      if (stopped) return;
      const video = videoRef.current;
      const canvas = canvasRef.current;
      if (video && canvas && video.videoWidth && Date.now() >= pausedUntil) {
        const scale = Math.min(1, DECODE_EDGE / Math.max(video.videoWidth, video.videoHeight));
        const width = Math.round(video.videoWidth * scale);
        const height = Math.round(video.videoHeight * scale);
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (ctx) {
          ctx.drawImage(video, 0, 0, width, height);
          const imageData = ctx.getImageData(0, 0, width, height);
          const result = jsQR(imageData.data, width, height);
          if (result?.data) {
            if (!continuousRef.current) {
              stopped = true;
              stream?.getTracks().forEach((track) => track.stop());
              onDecodeRef.current(result.data);
              return;
            }
            // Keep the camera running -- count this one hit, then ignore the same
            // still-in-frame code for a bit before the next physical item can register.
            pausedUntil = Date.now() + RESCAN_COOLDOWN_MS;
            setJustScanned(true);
            setTimeout(() => setJustScanned(false), 350);
            onDecodeRef.current(result.data);
          }
        }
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
          // higher requested resolution gives jsQR more pixels per QR module to work with on
          // a small printed label -- the browser clamps to whatever the camera actually has.
          video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } },
          audio: false,
        });
        if (stopped) {
          opened.getTracks().forEach((track) => track.stop());
          return;
        }
        stream = opened;
        // Push the camera into continuous autofocus where the device supports it, so it keeps
        // hunting for focus instead of locking once and leaving a close-up label blurry.
        const [track] = opened.getVideoTracks();
        if (track && "applyConstraints" in track) {
          void track.applyConstraints({ advanced: [{ focusMode: "continuous" } as MediaTrackConstraintSet] }).catch(() => undefined);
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
