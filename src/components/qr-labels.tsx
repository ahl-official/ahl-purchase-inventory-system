"use client";

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import QRCode from "qrcode";
import { Printer, Search } from "lucide-react";
import { Panel, Select, TextInput } from "@/components/ui/field";
import { Button } from "@/components/ui/button";
import { norm, type Product } from "@/lib/catalogue";
import { cn } from "@/lib/utils";

// Label sizes in millimetres and points: tubes are small, bottles medium, tubs and cans large.
const SIZES = {
  S: { label: "Small 30 × 20 mm", w: 30, h: 20, qr: 15, name: 5.5, id: 5 },
  M: { label: "Medium 50 × 30 mm", w: 50, h: 30, qr: 24, name: 8, id: 7 },
  L: { label: "Large 70 × 40 mm", w: 70, h: 40, qr: 34, name: 10, id: 8 },
} as const;
type Size = keyof typeof SIZES;

/** Suggest a size from how much one pack holds; the person can change it. */
const suggest = (p: Product): Size => (p.conversion <= 100 ? "S" : p.conversion <= 500 ? "M" : "L");

interface Label { productId: string; code: string; name: string; copies: number; size: Size; dataUrl: string }

/** One QR per product, printed once per physical tube or bottle -- so the count to print is
 * never typed in, it's exactly how many of that product are on hand right now (stock balance
 * converted down to whole packs/bottles, not the raw ml/gm figure). The QR encodes the
 * product's SKU (its human-readable code, e.g. AOS-250), not the internal ProductID -- every
 * scanner in the app matches on SKU first and falls back to ProductID, so labels already
 * printed before this change keep working. */
export function QrLabels({ products, preset, balanceOf }: { products: Product[]; preset: { id: string; n: number } | null; balanceOf: (productId: string) => number }) {
  const [search, setSearch] = useState(""), [type, setType] = useState("");
  const [selected, setSelected] = useState<Record<string, boolean>>(preset ? { [preset.id]: true } : {});
  const [sizes, setSizes] = useState<Record<string, Size>>({});
  const [labels, setLabels] = useState<Label[] | null>(null), [generating, setGenerating] = useState(false);

  const sizeOf = (p: Product) => sizes[p.id] ?? suggest(p);
  const packsOf = (p: Product) => Math.max(0, Math.round(balanceOf(p.id) / (p.conversion || 1)));
  const shown = products
    .filter((p) => (!type || p.productType === type) && norm(p.name).includes(norm(search)))
    .sort((a, b) => Number(b.id === preset?.id) - Number(a.id === preset?.id) || a.name.localeCompare(b.name));
  const total = shown.filter((p) => selected[p.id]).reduce((s, p) => s + packsOf(p), 0);

  const generate = async () => {
    setGenerating(true);
    const next = await Promise.all(products.filter((p) => selected[p.id] && packsOf(p) > 0).map(async (p) => {
      const code = p.sku || p.id;
      return { productId: p.id, code, name: p.name, copies: packsOf(p), size: sizeOf(p), dataUrl: await QRCode.toDataURL(code, { margin: 0, width: 400 }) };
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
      <div className="border-b p-5"><h2 className="font-semibold">QR labels</h2><p className="mt-1 max-w-lg text-xs leading-relaxed text-muted-foreground">Print a code once per product, then stick a copy on every tube or bottle that arrives. The number of copies is always exactly how many are in stock right now -- pick which products to print, pick a label size that fits the pack, then print.</p></div>
      <div className="grid gap-3 border-b p-5 sm:grid-cols-[1fr_160px]">
        <label className="relative"><Search className="absolute left-3 top-3.5 size-4 text-muted-foreground" /><TextInput aria-label="Search products" placeholder="Search products…" className="pl-9" value={search} onChange={(e) => setSearch(e.target.value)} /></label>
        <Select aria-label="Product type" value={type} onChange={(e) => setType(e.target.value)}><option value="">All types</option>{["Consumable", "Retail", "Both"].map((t) => <option key={t}>{t}</option>)}</Select>
      </div>
      <ul className="divide-y">
        {shown.map((p) => { const packs = packsOf(p); return <li key={p.id} className="flex flex-wrap items-center gap-3 p-4 sm:px-5">
          <label className="flex items-center gap-3 min-w-0 flex-1 basis-56">
            <input type="checkbox" className="size-4 shrink-0" aria-label={`Include ${p.name}`} disabled={!packs} checked={!!selected[p.id] && packs > 0} onChange={(e) => setSelected({ ...selected, [p.id]: e.target.checked })} />
            <span className="min-w-0"><p className="break-words text-sm font-medium">{p.name}</p><p className="mt-1 text-xs text-muted-foreground">{p.productType} · {p.uom} · {p.sku || p.id}</p></span>
          </label>
          <Select aria-label={`Label size for ${p.name}`} className="w-44" value={sizeOf(p)} onChange={(e) => setSizes({ ...sizes, [p.id]: e.target.value as Size })}>{(Object.keys(SIZES) as Size[]).map((k) => <option key={k} value={k}>{SIZES[k].label}</option>)}</Select>
          <p className={cn("w-28 shrink-0 text-right text-sm tabular", packs ? "font-medium" : "text-muted-foreground")}>{packs} {p.purchaseUom.toLowerCase()} in stock</p>
        </li>; })}
        {!shown.length && <li className="px-6 py-12 text-center text-sm text-muted-foreground">No matching products.</li>}
      </ul>
      <div className="sticky bottom-0 flex items-center justify-between gap-3 rounded-b-2xl border-t bg-card p-4 sm:p-5">
        <p className="text-sm text-muted-foreground">{total} label{total === 1 ? "" : "s"} selected</p>
        <Button type="button" className="min-h-11" disabled={!total || generating} onClick={() => void generate()}><Printer className="size-4" />{generating ? "Generating…" : "Generate & print"}</Button>
      </div>
    </Panel>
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
