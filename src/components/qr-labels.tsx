"use client";

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import QRCode from "qrcode";
import { Printer, Search } from "lucide-react";
import { Panel, Select, TextInput } from "@/components/ui/field";
import { Button } from "@/components/ui/button";
import { norm, type Product } from "@/lib/catalogue";

// Label sizes in millimetres and points: tubes are small, bottles medium, tubs and cans large.
// The QR itself stays small relative to the label -- most products here are small tubes/bottles,
// and the code only needs to be big enough for a phone camera to read at arm's length.
const SIZES = {
  S: { label: "Small 30 × 20 mm", w: 30, h: 20, qr: 11, name: 5.5, id: 5 },
  M: { label: "Medium 50 × 30 mm", w: 50, h: 30, qr: 16, name: 8, id: 7 },
  L: { label: "Large 70 × 40 mm", w: 70, h: 40, qr: 22, name: 10, id: 8 },
} as const;
type Size = keyof typeof SIZES;

/** Suggest a size from how much one pack holds; the person can change it. */
const suggest = (p: Product): Size => (p.conversion <= 100 ? "S" : p.conversion <= 500 ? "M" : "L");

interface Label { productId: string; code: string; name: string; copies: number; size: Size; dataUrl: string }

/** One QR per product, printed once per physical tube or bottle. The copy count is editable --
 * it starts prefilled with how many are in stock right now as a convenient guess, but any
 * product can be printed in any quantity (e.g. printing extra ahead of a delivery). The QR
 * encodes the product's SKU (its human-readable code, e.g. AOS-250), not the internal
 * ProductID -- every scanner in the app matches on SKU first and falls back to ProductID, so
 * labels already printed before this change keep working. */
export function QrLabels({ products, preset, balanceOf }: { products: Product[]; preset: { id: string; n: number } | null; balanceOf: (productId: string) => number }) {
  const [search, setSearch] = useState(""), [type, setType] = useState("");
  const [copies, setCopies] = useState<Record<string, number>>(preset ? { [preset.id]: preset.n } : {});
  const [sizes, setSizes] = useState<Record<string, Size>>({});
  const [labels, setLabels] = useState<Label[] | null>(null), [generating, setGenerating] = useState(false);

  const sizeOf = (p: Product) => sizes[p.id] ?? suggest(p);
  const packsOf = (p: Product) => Math.max(0, Math.round(balanceOf(p.id) / (p.conversion || 1)));
  const copiesOf = (p: Product) => copies[p.id] ?? packsOf(p);
  const shown = products
    .filter((p) => (!type || p.productType === type) && norm(p.name).includes(norm(search)))
    .sort((a, b) => Number(b.id === preset?.id) - Number(a.id === preset?.id) || a.name.localeCompare(b.name));
  const total = shown.reduce((s, p) => s + (copiesOf(p) || 0), 0);

  const generate = async () => {
    setGenerating(true);
    const next = await Promise.all(products.filter((p) => copiesOf(p) > 0).map(async (p) => {
      const code = p.sku || p.id;
      return { productId: p.id, code, name: p.name, copies: copiesOf(p), size: sizeOf(p), dataUrl: await QRCode.toDataURL(code, { margin: 0, width: 400 }) };
    }));
    setGenerating(false);
    setLabels(next);
  };

  // Print only after the code images have decoded; otherwise the labels come out with empty squares.
  useEffect(() => {
    if (!labels?.length) return;
    let live = true;
    void Promise.all([...document.querySelectorAll<HTMLImageElement>("#qr-print-root img")].map((i) => i.decode().catch(() => undefined)))
      .then(() => { if (live) window.print(); });
    return () => { live = false; };
  }, [labels]);

  return <>
    <Panel>
      <div className="border-b p-5"><h2 className="font-semibold">QR labels</h2><p className="mt-1 max-w-lg text-xs leading-relaxed text-muted-foreground">Print a code once per product, then stick a copy on every tube or bottle that arrives. Copies start prefilled with how many are in stock, but any product can be printed in any quantity -- pick a label size that fits the pack, set the count, then print.</p></div>
      <div className="grid gap-3 border-b p-5 sm:grid-cols-[1fr_160px]">
        <label className="relative"><Search className="absolute left-3 top-3.5 size-4 text-muted-foreground" /><TextInput aria-label="Search products" placeholder="Search products…" className="pl-9" value={search} onChange={(e) => setSearch(e.target.value)} /></label>
        <Select aria-label="Product type" value={type} onChange={(e) => setType(e.target.value)}><option value="">All types</option>{["Consumable", "Retail", "Both"].map((t) => <option key={t}>{t}</option>)}</Select>
      </div>
      <ul className="divide-y">
        {shown.map((p) => { const packs = packsOf(p); return <li key={p.id} className="flex flex-wrap items-center gap-3 p-4 sm:px-5">
          <div className="min-w-0 flex-1 basis-56"><p className="break-words text-sm font-medium">{p.name}</p><p className="mt-1 text-xs text-muted-foreground">{p.productType} · {p.uom} · {p.sku || p.id} · {packs} {p.purchaseUom.toLowerCase()} in stock</p></div>
          <Select aria-label={`Label size for ${p.name}`} className="w-44" value={sizeOf(p)} onChange={(e) => setSizes({ ...sizes, [p.id]: e.target.value as Size })}>{(Object.keys(SIZES) as Size[]).map((k) => <option key={k} value={k}>{SIZES[k].label}</option>)}</Select>
          <TextInput type="number" min={0} step={1} aria-label={`Copies of ${p.name}`} className="w-20 text-right" placeholder="0" value={copiesOf(p)} onChange={(e) => setCopies({ ...copies, [p.id]: Math.max(0, Math.floor(Number(e.target.value)) || 0) })} />
        </li>; })}
        {!shown.length && <li className="px-6 py-12 text-center text-sm text-muted-foreground">No matching products.</li>}
      </ul>
      <div className="sticky bottom-0 flex items-center justify-between gap-3 rounded-b-2xl border-t bg-card p-4 sm:p-5">
        <p className="text-sm text-muted-foreground">{total} label{total === 1 ? "" : "s"} selected</p>
        <Button type="button" className="min-h-11" disabled={!total || generating} onClick={() => void generate()}><Printer className="size-4" />{generating ? "Generating…" : "Generate & print"}</Button>
      </div>
    </Panel>
    {/* Printing exactly one label (one product, one copy): make the printed page itself that
        small, instead of one tiny label lost in the middle of a full A4/Letter sheet. */}
    {labels && labels.length === 1 && labels[0].copies === 1 && createPortal(
      <style>{`@media print { @page { size: ${SIZES[labels[0].size].w}mm ${SIZES[labels[0].size].h}mm; margin: 0; } }`}</style>,
      document.head
    )}
    {/* Rendered straight into <body> so printing can hide everything else without leaving blank pages. */}
    {labels && createPortal(
      <div id="qr-print-root">
        {labels.flatMap((l) => Array.from({ length: l.copies }, (_, i) => {
          const s = SIZES[l.size];
          return (
            <div key={`${l.productId}-${i}`} className="qr-label" style={{ width: `${s.w}mm`, height: `${s.h}mm` }}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={l.dataUrl} alt={`QR code for ${l.name}`} style={{ width: `${s.qr}mm`, height: `${s.qr}mm` }} />
              <div className="qr-label-text">
                <p style={{ fontSize: `${s.name}pt` }}>{l.name}</p>
                <p style={{ fontSize: `${s.id}pt` }}>{l.code}</p>
              </div>
            </div>
          );
        }))}
      </div>,
      document.body
    )}
  </>;
}
