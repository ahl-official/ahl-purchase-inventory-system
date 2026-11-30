"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Camera, RefreshCw, Upload, X, Check, AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";

export interface CapturedPhoto {
  /** data: URL, for preview only. Never sent to the backend. */
  dataUrl: string;
  /** Raw base64 with no data: prefix. This is what Apps Script decodes. */
  base64: string;
  mimeType: string;
  fileName: string;
  /** Decoded byte size after compression. */
  sizeBytes: number;
}

interface PhotoCaptureProps {
  onCapture: (photo: CapturedPhoto | null) => void;
  /** Longest edge in px after downscaling. 1280 keeps printed bill text sharp while uploading fast. */
  maxEdge?: number;
  /** Compression target. Keeping under 300KB makes uploads instant and reliable. */
  targetBytes?: number;
  /** Pass "" when the surrounding panel already carries the heading. */
  label?: string;
  disabled?: boolean;
}

type Mode = "idle" | "live" | "captured";

/** Rough decoded size of a base64 string, without allocating a Buffer. */
function base64Bytes(b64: string): number {
  const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.floor((b64.length * 3) / 4) - padding;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Draws a source image onto a canvas scaled to fit maxEdge, then steps JPEG
 * quality down until the encoded result fits under targetBytes. Returns the
 * smallest acceptable result, or the lowest-quality attempt if none fit.
 */
function compressToDataUrl(
  source: CanvasImageSource,
  sourceWidth: number,
  sourceHeight: number,
  maxEdge: number,
  targetBytes: number
): { dataUrl: string; base64: string; sizeBytes: number } {
  if (!sourceWidth || !sourceHeight) {
    throw new Error("Invalid image dimensions.");
  }
  const scale = Math.min(1, maxEdge / Math.max(sourceWidth, sourceHeight));
  const width = Math.max(1, Math.round(sourceWidth * scale));
  const height = Math.max(1, Math.round(sourceHeight * scale));

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;

  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D context unavailable.");

  // Bills are photographed under poor light; a white base avoids
  // transparent-corner artifacts when the source has an alpha channel.
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(source, 0, 0, width, height);

  let dataUrl = "";
  let base64 = "";
  let sizeBytes = 0;

  for (const quality of [0.75, 0.65, 0.52, 0.42, 0.35]) {
    dataUrl = canvas.toDataURL("image/jpeg", quality);
    base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
    sizeBytes = base64Bytes(base64);
    if (sizeBytes <= targetBytes) break;
  }

  return { dataUrl, base64, sizeBytes };
}

async function processImageFile(
  file: File,
  maxEdge: number,
  targetBytes: number
): Promise<{ dataUrl: string; base64: string; sizeBytes: number }> {
  let source: CanvasImageSource | null = null;
  let sourceWidth = 0;
  let sourceHeight = 0;
  let cleanup = () => {};

  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
      source = bitmap;
      sourceWidth = bitmap.width;
      sourceHeight = bitmap.height;
      cleanup = () => bitmap.close();
    } catch {
      try {
        const bitmap = await createImageBitmap(file);
        source = bitmap;
        sourceWidth = bitmap.width;
        sourceHeight = bitmap.height;
        cleanup = () => bitmap.close();
      } catch {
        source = null;
      }
    }
  }

  if (!source) {
    const objectUrl = URL.createObjectURL(file);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(image);
        image.onerror = () => {
          URL.revokeObjectURL(objectUrl);
          reject(new Error("Could not read that image file."));
        };
        image.src = objectUrl;
      });
      source = img;
      sourceWidth = img.naturalWidth;
      sourceHeight = img.naturalHeight;
      cleanup = () => URL.revokeObjectURL(objectUrl);
    } catch (err) {
      URL.revokeObjectURL(objectUrl);
      throw err;
    }
  }

  try {
    return compressToDataUrl(source, sourceWidth, sourceHeight, maxEdge, targetBytes);
  } finally {
    cleanup();
  }
}

export function PhotoCapture({
  onCapture,
  maxEdge = 1280,
  targetBytes = 250 * 1024,
  label = "Photo of the physical bill",
  disabled = false,
}: PhotoCaptureProps) {
  const [mode, setMode] = useState<Mode>("idle");
  const [photo, setPhoto] = useState<CapturedPhoto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [processing, setProcessing] = useState(false);

  const videoRef = useRef<HTMLVideoElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const streamRef = useRef<MediaStream | null>(null);

  const stopStream = useCallback(() => {
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
  }, []);

  // Release the camera if the component unmounts mid-capture (e.g. tab switch).
  useEffect(() => stopStream, [stopStream]);

  const startCamera = useCallback(async () => {
    setError(null);
    setStarting(true);
    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error("NO_CAMERA_API");
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        // "environment" = rear camera on a phone; desktops fall back to the only one.
        video: { facingMode: { ideal: "environment" } },
        audio: false,
      });
      streamRef.current = stream;
      setMode("live");
      // The video element only exists after the mode flip, so attach next frame.
      requestAnimationFrame(() => {
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          void videoRef.current.play().catch(() => undefined);
        }
      });
    } catch (err) {
      stopStream();
      // Fall back to the captured photo if there was one (e.g. a failed
      // "Retake") rather than idle — losing the preview here would make it
      // look like the photo was discarded when it is actually still attached.
      setMode((current) => (current === "captured" ? current : "idle"));
      const name = err instanceof Error ? err.name : "";
      setError(
        name === "NotAllowedError"
          ? "Camera permission denied. Allow it in your browser settings, or use Upload."
          : name === "NotFoundError"
            ? "No camera on this device. Use Upload instead."
            : "Could not start the camera. Use Upload instead."
      );
    } finally {
      setStarting(false);
    }
  }, [stopStream]);

  const commit = useCallback(
    (next: CapturedPhoto) => {
      setPhoto(next);
      setMode("captured");
      setError(null);
      onCapture(next);
    },
    [onCapture]
  );

  const takePhoto = useCallback(() => {
    const video = videoRef.current;
    if (!video || !video.videoWidth) {
      setError("The camera is still warming up. Try again in a moment.");
      return;
    }
    setProcessing(true);
    setTimeout(() => {
      try {
        const { dataUrl, base64, sizeBytes } = compressToDataUrl(
          video,
          video.videoWidth,
          video.videoHeight,
          maxEdge,
          targetBytes
        );
        stopStream();
        commit({
          dataUrl,
          base64,
          sizeBytes,
          mimeType: "image/jpeg",
          fileName: `bill-${Date.now()}.jpg`,
        });
      } catch {
        setError("Could not capture the frame. Try again.");
      } finally {
        setProcessing(false);
      }
    }, 16);
  }, [commit, maxEdge, stopStream, targetBytes]);

  const handleFile = useCallback(
    (file: File | undefined) => {
      if (!file) return;
      if (!file.type.startsWith("image/")) {
        setError("That file is not an image.");
        return;
      }
      setError(null);
      setProcessing(true);

      void (async () => {
        try {
          const { dataUrl, base64, sizeBytes } = await processImageFile(
            file,
            maxEdge,
            targetBytes
          );
          commit({
            dataUrl,
            base64,
            sizeBytes,
            mimeType: "image/jpeg",
            fileName: file.name
              ? `bill-${Date.now()}-${file.name.replace(/[^a-zA-Z0-9.-]/g, "_")}`
              : `bill-${Date.now()}.jpg`,
          });
        } catch {
          setError("Could not process that image.");
        } finally {
          setProcessing(false);
        }
      })();
    },
    [commit, maxEdge, targetBytes]
  );

  const reset = useCallback(() => {
    stopStream();
    setPhoto(null);
    setError(null);
    setProcessing(false);
    setMode("idle");
    if (fileInputRef.current) fileInputRef.current.value = "";
    onCapture(null);
  }, [onCapture, stopStream]);

  return (
    <div className="space-y-3">
      {label && (
        <div className="flex items-center justify-between">
          <span className="text-sm font-medium text-foreground">{label}</span>
          {photo && (
            <span className="flex items-center gap-1.5 text-xs font-medium text-success">
              <Check className="size-3.5" />
              {formatSize(photo.sizeBytes)}
            </span>
          )}
        </div>
      )}

      {/* Hidden fallback input. capture="environment" opens the camera app directly
          on mobile; on desktop it is an ordinary file picker. */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (fileInputRef.current) fileInputRef.current.value = "";
          handleFile(file);
        }}
      />

      {processing && (
        <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-border bg-muted/40 px-5 py-8 text-center">
          <RefreshCw className="mb-2 size-6 animate-spin text-brand" />
          <p className="text-sm font-medium text-foreground">Processing bill photo…</p>
          <p className="mt-1 text-xs text-muted-foreground">Compressing and optimizing image for fast upload</p>
        </div>
      )}

      {mode === "idle" && !processing && (
        <div className="rounded-lg border border-dashed border-border bg-muted/40 px-5 py-8 text-center">
          <Camera className="mx-auto mb-3 size-8 text-muted-foreground/60" />
          <p className="mx-auto mb-5 max-w-sm text-sm text-muted-foreground">
            Photograph the delivery bill. It is compressed on this device before
            upload, so a weak connection still works.
          </p>
          <div className="flex flex-col justify-center gap-2 sm:flex-row">
            <Button
              type="button"
              size="lg"
              onClick={startCamera}
              disabled={disabled || starting || processing}
              className="h-11 px-5"
            >
              <Camera className="size-4" />
              {starting ? "Starting camera…" : "Open camera"}
            </Button>
            <Button
              type="button"
              size="lg"
              variant="outline"
              onClick={() => fileInputRef.current?.click()}
              disabled={disabled || processing}
              className="h-11 px-5"
            >
              <Upload className="size-4" />
              Upload a file
            </Button>
          </div>
        </div>
      )}

      {mode === "live" && !processing && (
        <div className="space-y-3">
          <div className="relative overflow-hidden rounded-lg border border-border bg-foreground">
            <video
              ref={videoRef}
              playsInline
              muted
              autoPlay
              className="max-h-[60vh] w-full object-contain"
            />
            <button
              type="button"
              onClick={reset}
              aria-label="Close camera"
              className="absolute top-3 right-3 grid size-8 place-items-center rounded-full bg-black/55 text-white backdrop-blur-sm transition-colors hover:bg-black/75"
            >
              <X className="size-4" />
            </button>
          </div>
          <Button
            type="button"
            size="lg"
            onClick={takePhoto}
            className="h-12 w-full text-[0.9375rem] font-semibold"
          >
            <Camera className="size-4" />
            Capture bill
          </Button>
        </div>
      )}

      {mode === "captured" && photo && !processing && (
        <div className="space-y-3">
          <div className="overflow-hidden rounded-lg border border-border bg-muted/40">
            {/* Local canvas output, not a remote asset: next/image adds nothing here. */}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={photo.dataUrl}
              alt="Captured delivery bill"
              className="max-h-[50vh] w-full object-contain"
            />
          </div>
          <div className="flex items-center justify-between gap-3">
            <span className="text-xs text-muted-foreground tabular">
              {formatSize(photo.sizeBytes)} · compressed JPEG
            </span>
            <div className="flex gap-2">
              <Button
                type="button"
                variant="outline"
                onClick={startCamera}
                disabled={disabled}
                className="h-9"
              >
                <RefreshCw className="size-3.5" />
                Retake
              </Button>
              <Button
                type="button"
                variant="ghost"
                onClick={reset}
                disabled={disabled}
                className="h-9 text-danger hover:bg-danger-subtle hover:text-danger"
              >
                Remove
              </Button>
            </div>
          </div>
        </div>
      )}

      {error && (
        <div className="flex items-start gap-2 rounded-lg border border-warning/25 bg-warning-subtle px-3.5 py-3 text-sm text-warning">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}
    </div>
  );
}

export default PhotoCapture;
