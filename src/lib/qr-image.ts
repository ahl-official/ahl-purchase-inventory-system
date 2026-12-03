/**
 * Builds a single JPEG image for one product's QR label -- the canonical, stored copy that lives
 * in Drive (see qr-drive.ts) and whose link is written into PRODUCTS' "QR Code" column.
 *
 * Same sizes and spacing as the on-screen print layout (qr-labels.tsx). Text is drawn with a
 * font bundled via the `dejavu-fonts-ttf` package and registered explicitly, rather than relying
 * on whatever fonts happen to be installed on the server -- that's what makes this render
 * identically on any host.
 *
 * SERVER ONLY -- uses @napi-rs/canvas and Node's Buffer-returning QRCode.toBuffer.
 */
import path from "node:path";
import QRCode from "qrcode";
import { GlobalFonts, createCanvas, Image } from "@napi-rs/canvas";

const FONT_FAMILY = "AHL Flow Label";
let fontRegistered = false;
function ensureFont() {
  if (fontRegistered) return;
  // Resolved via the package's package.json (a plain .json the bundler can trace normally)
  // rather than require.resolve()-ing the .ttf path directly -- a raw font file isn't a module
  // Node or the bundler knows how to resolve/trace, so the path is built at runtime instead.
  const pkgPath = require.resolve("dejavu-fonts-ttf/package.json");
  const fontPath = path.join(path.dirname(pkgPath), "ttf", "DejaVuSans.ttf");
  GlobalFonts.registerFromPath(fontPath, FONT_FAMILY);
  fontRegistered = true;
}

/** Mirrors qr-labels.tsx's own suggest(): tubes are small, bottles medium, tubs/cans large. */
export function suggestLabelSize(conversion: number): "S" | "M" | "L" {
  return conversion <= 100 ? "S" : conversion <= 500 ? "M" : "L";
}

const LABEL_SIZES = {
  S: { w: 12, h: 12, qr: 8, codeSize: 4 },
  M: { w: 18, h: 20, qr: 15, codeSize: 5.5 },
  L: { w: 24, h: 27, qr: 20, codeSize: 6.5 },
} as const;

// Rendered at 300dpi so the stored JPEG prints crisply.
const PX_PER_MM = 300 / 25.4;
const PT_TO_MM = 0.352778;

export interface QrLabelInput { code: string; conversion: number }

/** QR centered near the top, SKU code centered below it in small text -- matches the on-screen
 * .qr-label layout (0.8mm padding, ~0.8mm gap between QR and code). */
export async function buildQrLabelJpeg({ code, conversion }: QrLabelInput): Promise<Buffer> {
  ensureFont();
  const size = LABEL_SIZES[suggestLabelSize(conversion)];
  // Same quiet zone + error correction as the printed/web QR so a stored label scans just as
  // reliably as a freshly printed one.
  const qrPng = await QRCode.toBuffer(code, { type: "png", margin: 2, width: 400, errorCorrectionLevel: "H" });
  const qrImage = new Image();
  qrImage.src = qrPng;

  const pageW = Math.round(size.w * PX_PER_MM), pageH = Math.round(size.h * PX_PER_MM);
  const canvas = createCanvas(pageW, pageH);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "white";
  ctx.fillRect(0, 0, pageW, pageH);

  const pad = 0.8 * PX_PER_MM, gap = 0.8 * PX_PER_MM, qrPx = size.qr * PX_PER_MM;
  const codeSizeMm = size.codeSize * PT_TO_MM;
  const lineHPx = codeSizeMm * PX_PER_MM * 1.15;
  const blockH = qrPx + gap + lineHPx;
  const top = (pageH - blockH) / 2;

  ctx.drawImage(qrImage, (pageW - qrPx) / 2, top, qrPx, qrPx);

  // Shrink the font rather than let a long SKU overflow the label's width.
  const maxTextWidth = pageW - pad * 2;
  let codeSizePx = codeSizeMm * PX_PER_MM;
  ctx.fillStyle = "black";
  ctx.textAlign = "center";
  ctx.textBaseline = "alphabetic";
  const minCodeSizePx = 3 * PT_TO_MM * PX_PER_MM;
  for (;;) {
    ctx.font = `${codeSizePx}px "${FONT_FAMILY}"`;
    if (ctx.measureText(code).width <= maxTextWidth || codeSizePx <= minCodeSizePx) break;
    codeSizePx -= 0.5;
  }
  ctx.fillText(code, pageW / 2, top + qrPx + gap + codeSizePx);

  return canvas.toBuffer("image/jpeg", 92);
}
