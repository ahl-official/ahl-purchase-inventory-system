"use client";

import { useEffect, useRef, useState } from "react";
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

/** How long the green "scanned" flash holds before a single (non-continuous) scan actually
 * closes the camera and hands the code back -- long enough to register as a flash, short
 * enough not to feel like a delay. */
const FLASH_MS = 220;

/** zxing-wasm (loaded from a CDN, like the phone's own BarcodeDetector it backs up) reads a QR
 * code the pure-JS jsQR decoder used to miss -- small, tilted, slightly blurred, held further
 * from the camera. Loaded once per page, shared by every scanner instance. */
interface ZxingReadResult { text: string }
interface ZxingWasmGlobal {
  readBarcodes(source: ImageData, opts: { formats: string[]; tryHarder: boolean; maxNumberOfSymbols: number }): Promise<ZxingReadResult[]>;
  prepareZXingModule(opts: { fireImmediately: boolean }): void;
}
interface DetectedBarcode { rawValue: string }
interface BarcodeDetectorLike { detect(source: CanvasImageSource): Promise<DetectedBarcode[]> }
declare global {
  interface Window {
    ZXingWASM?: ZxingWasmGlobal;
    BarcodeDetector?: { new (opts?: { formats: string[] }): BarcodeDetectorLike };
  }
}

const ZXING_SCRIPT_SRC = "https://cdn.jsdelivr.net/npm/zxing-wasm@3.1.6/dist/iife/reader/index.js";

let zxingPromise: Promise<ZxingWasmGlobal> | null = null;
/** Starts loading zxing-wasm the moment any scanner mounts (not when the first frame needs it),
 * so by the time a frame actually needs decoding the module is already warm. */
function loadZxing(): Promise<ZxingWasmGlobal> {
  if (window.ZXingWASM) return Promise.resolve(window.ZXingWASM);
  if (zxingPromise) return zxingPromise;
  zxingPromise = new Promise((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(`script[src="${ZXING_SCRIPT_SRC}"]`);
    const onReady = () => {
      if (!window.ZXingWASM) { reject(new Error("ZXingWASM did not load")); return; }
      window.ZXingWASM.prepareZXingModule({ fireImmediately: true });
      resolve(window.ZXingWASM);
    };
    if (existing) {
      if (window.ZXingWASM) onReady();
      else existing.addEventListener("load", onReady, { once: true });
      return;
    }
    const script = document.createElement("script");
    script.src = ZXING_SCRIPT_SRC;
    script.onload = onReady;
    script.onerror = () => reject(new Error("Failed to load zxing-wasm"));
    document.head.appendChild(script);
  });
  return zxingPromise;
}

export function QrScanner({ onDecode, onClose, continuous }: QrScannerProps) {
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(true);
  const [justScanned, setJustScanned] = useState(false);

  const videoRef = useRef<HTMLVideoElement>(null);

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

  // Start warming up zxing-wasm as soon as a scanner appears on screen, in parallel with the
  // camera permission prompt, instead of waiting until the first frame needs decoding.
  useEffect(() => {
    void loadZxing().catch(() => undefined);
  }, []);

  useEffect(() => {
    let stream: MediaStream | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    let pausedUntil = 0;
    let frameCount = 0;
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const native = window.BarcodeDetector ? new window.BarcodeDetector({ formats: ["qr_code"] }) : null;

    function stop() {
      stopped = true;
      clearTimeout(timer);
      stream?.getTracks().forEach((track) => track.stop());
    }

    // The full-size picture is checked, not a shrunk one, so small or slightly blurred codes
    // are read too -- zxing-wasm's tryHarder mode is built for exactly this.
    async function readWithZxing(video: HTMLVideoElement): Promise<string | null> {
      const zxing = window.ZXingWASM;
      if (!zxing || !ctx) return null;
      const w = video.videoWidth, h = video.videoHeight;
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
      ctx.drawImage(video, 0, 0);
      const found = await zxing.readBarcodes(ctx.getImageData(0, 0, w, h), { formats: ["QRCode"], tryHarder: true, maxNumberOfSymbols: 1 });
      return found[0]?.text || null;
    }

    async function tick() {
      if (stopped) return;
      const video = videoRef.current;
      if (video && video.readyState >= 2 && video.videoWidth && Date.now() >= pausedUntil) {
        try {
          const f = frameCount++;
          let text: string | null = null;
          if (native) {
            const hit = await native.detect(video);
            text = hit[0]?.rawValue || null;
          }
          // With a native reader, zxing is the second opinion on every 3rd frame (it's the
          // slower of the two); without one, it checks every frame on its own.
          if (!text && (!native || f % 3 === 2)) text = await readWithZxing(video);

          if (text && !stopped) {
            if (navigator.vibrate) navigator.vibrate(80);
            setJustScanned(true);
            if (!continuousRef.current) {
              // Stop decoding right away, but hold the camera open for one more beat so the
              // green flash is actually visible before the view closes -- closing instantly
              // (as this used to) gave no visual confirmation the scan even worked.
              stopped = true;
              clearTimeout(timer);
              setTimeout(() => {
                stream?.getTracks().forEach((track) => track.stop());
                onDecodeRef.current(text);
              }, FLASH_MS);
              return;
            }
            // Keep the camera running -- count this one hit, then ignore the same
            // still-in-frame code for a bit before the next physical item can register.
            pausedUntil = Date.now() + RESCAN_COOLDOWN_MS;
            setTimeout(() => setJustScanned(false), 350);
            onDecodeRef.current(text);
          }
        } catch {
          // Try again on the next frame.
        }
      }
      if (!stopped) timer = setTimeout(tick, 10);
    }

    (async () => {
      try {
        if (!navigator.mediaDevices?.getUserMedia) {
          throw new Error("NO_CAMERA_API");
        }
        const opened = await navigator.mediaDevices.getUserMedia({
          // "environment" = rear camera on a phone; desktops fall back to the only one. Full HD
          // + continuous focus is what makes this quick, same as a dedicated scanner app.
          video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } },
          audio: false,
        });
        if (stopped) {
          opened.getTracks().forEach((track) => track.stop());
          return;
        }
        stream = opened;
        const [track] = opened.getVideoTracks();
        if (track && "applyConstraints" in track) {
          void track.applyConstraints({ advanced: [{ focusMode: "continuous" } as MediaTrackConstraintSet] }).catch(() => undefined);
        }
        if (videoRef.current) {
          videoRef.current.srcObject = opened;
          await videoRef.current.play().catch(() => undefined);
        }
        setStarting(false);
        tick();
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
      stop();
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
