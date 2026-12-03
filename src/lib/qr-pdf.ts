/**
 * Builds a single-page PDF for one product's QR label -- the canonical, stored copy that lives
 * in Drive (see qr-drive.ts) and whose link is written into PRODUCTS' "QR Code" column. Printing
 * from the web app still renders its own QR images client-side (so printing several products
 * and counts at once stays fast and flexible), but it encodes the exact same code (the
 * product's SKU, falling back to its ProductID) as this stored PDF, so the two always match.
 *
 * The label carries no product name -- just the QR and its SKU code, small, underneath. The
 * file itself (named "<Product Name> QR.pdf", see qr-drive.ts) is how a product is identified
 * off the label, not printed text on it.
 *
 * SERVER ONLY -- uses Node's Buffer-returning QRCode.toBuffer, not the browser canvas path.
 */
import QRCode from "qrcode";
import { PDFDocument, rgb, StandardFonts } from "pdf-lib";

const MM_TO_PT = 2.834645669;

/** Mirrors qr-labels.tsx's own suggest(): tubes are small, bottles medium, tubs/cans large. */
export function suggestLabelSize(conversion: number): "S" | "M" | "L" {
  return conversion <= 100 ? "S" : conversion <= 500 ? "M" : "L";
}

const LABEL_SIZES = {
  S: { w: 12, h: 12, qr: 8, codeSize: 4 },
  M: { w: 18, h: 20, qr: 15, codeSize: 5.5 },
  L: { w: 24, h: 27, qr: 20, codeSize: 6.5 },
} as const;

export interface QrLabelInput { code: string; conversion: number }

/** QR centered near the top, SKU code centered below it in small text -- matches the on-screen
 * .qr-label layout (0.8mm padding, ~0.8mm gap between QR and code). */
export async function buildQrLabelPdf({ code, conversion }: QrLabelInput): Promise<Uint8Array> {
  const size = LABEL_SIZES[suggestLabelSize(conversion)];
  // A quiet (white) border and high error correction are what let a phone camera's scanner
  // actually lock onto a tiny printed code -- margin: 0 strips the border a scanner hunts for.
  const qrPng = await QRCode.toBuffer(code, { type: "png", margin: 2, width: 400, errorCorrectionLevel: "H" });

  const doc = await PDFDocument.create();
  const pageW = size.w * MM_TO_PT, pageH = size.h * MM_TO_PT;
  const page = doc.addPage([pageW, pageH]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const qrImage = await doc.embedPng(qrPng);

  const pad = 0.8 * MM_TO_PT, gap = 0.8 * MM_TO_PT, qrPt = size.qr * MM_TO_PT;
  const lineH = size.codeSize * 1.15;
  const blockH = qrPt + gap + lineH;
  const top = (pageH + blockH) / 2;

  page.drawImage(qrImage, { x: (pageW - qrPt) / 2, y: top - qrPt, width: qrPt, height: qrPt });

  // Shrink the font rather than let a long SKU overflow the label's width.
  let codeSize = size.codeSize;
  const maxTextWidth = pageW - pad * 2;
  while (codeSize > 3 && font.widthOfTextAtSize(code, codeSize) > maxTextWidth) codeSize -= 0.25;
  const textWidth = font.widthOfTextAtSize(code, codeSize);
  page.drawText(code, { x: (pageW - textWidth) / 2, y: top - qrPt - gap - codeSize, size: codeSize, font, color: rgb(0, 0, 0) });

  return doc.save();
}
