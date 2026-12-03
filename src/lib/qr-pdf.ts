/**
 * Builds a single-page PDF for one product's QR label -- the canonical, stored copy that lives
 * in Drive (see qr-drive.ts) and whose link is written into PRODUCTS' "QR Code" column. Printing
 * from the web app still renders its own QR images client-side (so printing several products
 * and counts at once stays fast and flexible), but it encodes the exact same code (the
 * product's SKU, falling back to its ProductID) as this stored PDF, so the two always match.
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
  S: { w: 30, h: 20, qr: 11, nameSize: 5.5, codeSize: 5 },
  M: { w: 50, h: 30, qr: 16, nameSize: 8, codeSize: 7 },
  L: { w: 70, h: 40, qr: 22, nameSize: 10, codeSize: 8 },
} as const;

/** Word-wraps into as many lines as fit a max width at a given font size, truncating with an
 * ellipsis rather than overflowing the label -- same 3-line clamp the on-screen label applies. */
function wrapLines(text: string, font: { widthOfTextAtSize(t: string, s: number): number }, size: number, maxWidth: number, maxLines: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = "";
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (font.widthOfTextAtSize(next, size) <= maxWidth || !line) {
      line = next;
    } else {
      lines.push(line);
      line = word;
      if (lines.length === maxLines) break;
    }
  }
  if (line && lines.length < maxLines) lines.push(line);
  if (lines.length === maxLines) {
    let last = lines[maxLines - 1];
    while (last.length > 1 && font.widthOfTextAtSize(`${last}…`, size) > maxWidth) last = last.slice(0, -1);
    lines[maxLines - 1] = `${last}…`;
  }
  return lines;
}

export interface QrLabelInput { code: string; name: string; conversion: number }

/** Renders the label at its suggested size: QR on the left, name + code on the right, matching
 * the on-screen .qr-label layout (1.5mm padding/gap, bold wrapped name, smaller code below it). */
export async function buildQrLabelPdf({ code, name, conversion }: QrLabelInput): Promise<Uint8Array> {
  const size = LABEL_SIZES[suggestLabelSize(conversion)];
  const qrPng = await QRCode.toBuffer(code, { type: "png", margin: 0, width: 400 });

  const doc = await PDFDocument.create();
  const page = doc.addPage([size.w * MM_TO_PT, size.h * MM_TO_PT]);
  const font = await doc.embedFont(StandardFonts.HelveticaBold);
  const regular = await doc.embedFont(StandardFonts.Helvetica);
  const qrImage = await doc.embedPng(qrPng);

  const pad = 1.5 * MM_TO_PT, gap = 1.5 * MM_TO_PT, qrPt = size.qr * MM_TO_PT;
  const pageH = size.h * MM_TO_PT;
  page.drawImage(qrImage, { x: pad, y: (pageH - qrPt) / 2, width: qrPt, height: qrPt });

  const textX = pad + qrPt + gap;
  const textWidth = size.w * MM_TO_PT - textX - pad;
  const nameLines = wrapLines(name, font, size.nameSize, textWidth, 3);
  const lineGap = size.nameSize * 1.15;
  const blockH = nameLines.length * lineGap + size.codeSize * 1.15;
  let y = (pageH + blockH) / 2 - size.nameSize * 0.85;
  for (const line of nameLines) {
    page.drawText(line, { x: textX, y, size: size.nameSize, font, color: rgb(0, 0, 0) });
    y -= lineGap;
  }
  page.drawText(code, { x: textX, y, size: size.codeSize, font: regular, color: rgb(0, 0, 0) });

  return doc.save();
}
