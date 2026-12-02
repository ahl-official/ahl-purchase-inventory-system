'use client';
import { useState } from 'react';
import { Loader2, Minus, ScanLine, X } from 'lucide-react';
import { Panel, Select } from './ui/field';
import { Button } from './ui/button';
import { QrScanner } from './qr-scanner';
import { findByScanCode, type Catalogue } from '@/lib/catalogue';
import type { Handover } from './operations-hub';
import { cn } from '@/lib/utils';

function Field({ title, children }: { title: string; children: React.ReactNode }) {
  return <label className="grid gap-2 text-sm">{title}{children}</label>;
}

interface Tally { productId: string; name: string; purchaseUom: string; conversion: number; count: number; }

/**
 * One scan == one physical item moving, in either direction -- no quantity is ever typed.
 * Out: Head Office sends a stack of items to a studio, each scanned once as it's handed over.
 * In: the studio scans each item as it physically arrives, matched against what's pending for
 * them, so the counted quantity is always exactly how many were actually scanned in.
 */
export function ScanMovement({ catalogue: c, stock, locationId, office, pendingHandovers, busy, onSubmit, onClose }: {
  catalogue: Catalogue; stock: { productId: string; locationBalances?: Record<string, number> }[]; locationId: string; office: boolean;
  pendingHandovers: Handover[]; busy: boolean; onSubmit: (action: 'stock.handover' | 'stock.confirmHandover', values: object) => Promise<boolean>; onClose: () => void;
}) {
  const [direction, setDirection] = useState<'OUT' | 'IN'>(office ? 'OUT' : 'IN');
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState('');
  const [notice, setNotice] = useState('');

  // Out: a fresh tally of whatever gets scanned, by product.
  const [outTally, setOutTally] = useState<Record<string, Tally>>({});
  const studios = c.locations.filter(l => l.unit && l.id !== locationId && l.id !== c.headOfficeLocationId);
  const [toLocation, setToLocation] = useState(studios.find(l => l.id === c.salonFloorLocationId)?.id || studios[0]?.id || '');
  const receiver = c.people.find(p => p.role === 'ProductDistributor' && p.locationId === toLocation);

  // In: how many of each already-pending line have been scanned so far.
  const [inScanned, setInScanned] = useState<Record<string, number>>({});

  const balanceOf = (productId: string) => stock.find(s => s.productId === productId)?.locationBalances?.[locationId] ?? 0;

  const handleOutScan = (code: string) => {
    const p = findByScanCode(c.products, code);
    if (!p) { setScanError("That code doesn't match a known product."); return; }
    setScanError('');
    const current = outTally[p.id]?.count || 0;
    if ((current + 1) * (p.conversion || 1) > balanceOf(p.id)) { setScanError(`No more ${p.name} in stock here to send.`); return; }
    setOutTally(t => ({ ...t, [p.id]: { productId: p.id, name: p.name, purchaseUom: p.purchaseUom, conversion: p.conversion || 1, count: current + 1 } }));
  };

  // Confirming a handover "in" only makes sense at the receiving studio, not Head Office.
  const pendingForScan = office ? [] : pendingHandovers;
  const handleInScan = (code: string) => {
    const p = findByScanCode(c.products, code);
    if (!p) { setScanError("That code doesn't match a known product."); return; }
    const match = pendingForScan.find(h => h.productId === p.id);
    if (!match) { setScanError(`${p.name} isn't on any pending handover to you.`); return; }
    setScanError('');
    setInScanned(s => ({ ...s, [match.handoverId]: (s[match.handoverId] || 0) + 1 }));
  };

  const removeOutLine = (productId: string) => setOutTally(t => { const next = { ...t }; delete next[productId]; return next; });
  const decrementOut = (productId: string) => setOutTally(t => { const line = t[productId]; if (!line) return t; if (line.count <= 1) { const next = { ...t }; delete next[productId]; return next; } return { ...t, [productId]: { ...line, count: line.count - 1 } }; });
  const decrementIn = (handoverId: string) => setInScanned(s => { const n = (s[handoverId] || 0) - 1; const next = { ...s }; if (n <= 0) delete next[handoverId]; else next[handoverId] = n; return next; });

  const outLines = Object.values(outTally);
  const outTotal = outLines.reduce((sum, l) => sum + l.count, 0);
  const inTotal = Object.values(inScanned).reduce((sum, n) => sum + n, 0);

  const submitOut = async () => {
    if (!toLocation) { setScanError('Pick where this is going.'); return; }
    if (!receiver) { setScanError('No one at that destination yet -- use "New handover" instead.'); return; }
    const ok = await onSubmit('stock.handover', {
      notes: 'Sent by scan', date: new Date().toISOString().slice(0, 10), toUserId: receiver.id, toLocationId: toLocation,
      lines: outLines.map(l => ({ productId: l.productId, qty: l.count * l.conversion })),
    });
    if (ok) { setOutTally({}); setNotice('Sent. Stock stays reserved until the studio scans it in.'); }
  };

  const submitIn = async () => {
    const entries = Object.entries(inScanned);
    for (const [handoverId, count] of entries) {
      const h = pendingForScan.find(x => x.handoverId === handoverId);
      const p = h ? c.products.find(x => x.id === h.productId) : undefined;
      await onSubmit('stock.confirmHandover', { handoverId, countedQty: count * (p?.conversion || 1), notes: 'Confirmed by scan' });
    }
    if (entries.length) { setInScanned({}); setNotice('Counts confirmed.'); }
  };

  return <Panel>
    <div className="flex flex-wrap items-start justify-between gap-3 border-b p-5">
      <div><h2 className="font-semibold">Scan stock movement</h2><p className="mt-1 max-w-lg text-xs leading-relaxed text-muted-foreground">One scan is one physical item. Out deducts it here as it leaves; In adds it to stock there as it arrives.</p></div>
      <button type="button" aria-label="Close" onClick={onClose} className="grid size-8 place-items-center rounded-full text-muted-foreground hover:bg-muted"><X className="size-4" /></button>
    </div>
    <div className="space-y-4 p-5 sm:p-6">
      <div className="flex gap-2">
        <Button type="button" variant={direction === 'OUT' ? 'default' : 'outline'} disabled={scanning} onClick={() => { setDirection('OUT'); setScanError(''); }}>Out</Button>
        <Button type="button" variant={direction === 'IN' ? 'default' : 'outline'} disabled={scanning} onClick={() => { setDirection('IN'); setScanError(''); }}>In</Button>
      </div>

      {direction === 'OUT' && !scanning && <Field title="Send to"><Select value={toLocation} onChange={e => setToLocation(e.target.value)}>{studios.map(l => <option key={l.id} value={l.id}>{l.name} ({l.unit})</option>)}</Select>{toLocation && !receiver && <span className="text-xs text-danger">No one at this studio yet -- use &quot;New handover&quot; instead.</span>}</Field>}

      {direction === 'IN' && !scanning && pendingForScan.length === 0 && <p className="text-sm text-muted-foreground">Nothing pending to confirm right now.</p>}

      {scanning && <QrScanner continuous onDecode={direction === 'OUT' ? handleOutScan : handleInScan} onClose={() => setScanning(false)} />}
      {!scanning && <Button type="button" variant="outline" onClick={() => { setScanError(''); setScanning(true); }} disabled={direction === 'OUT' && (!toLocation || !receiver)}><ScanLine className="size-4" />Start scanning</Button>}
      {scanError && <p className="rounded-xl bg-danger-subtle p-3 text-sm text-danger">{scanError}</p>}
      {notice && <p className="rounded-xl bg-success-subtle p-3 text-sm text-success">{notice}</p>}

      {direction === 'OUT' && outLines.length > 0 && <div className="space-y-2 rounded-xl border p-3">
        {outLines.map(l => <div key={l.productId} className="flex items-center justify-between gap-2 text-sm"><span className="min-w-0 truncate">{l.name}</span><span className="flex shrink-0 items-center gap-2"><strong className="tabular">{l.count} {l.purchaseUom.toLowerCase()}</strong><button type="button" aria-label={`Remove one ${l.name}`} onClick={() => decrementOut(l.productId)} className="grid size-7 place-items-center rounded-full text-muted-foreground hover:bg-muted"><Minus className="size-3.5" /></button><button type="button" aria-label={`Clear ${l.name}`} onClick={() => removeOutLine(l.productId)} className="grid size-7 place-items-center rounded-full text-danger hover:bg-danger-subtle"><X className="size-3.5" /></button></span></div>)}
        <p className="border-t pt-2 text-sm font-semibold">{outTotal} item{outTotal === 1 ? '' : 's'} scanned</p>
      </div>}

      {direction === 'IN' && pendingForScan.length > 0 && <div className="space-y-2 rounded-xl border p-3">
        {pendingForScan.map(h => { const scanned = inScanned[h.handoverId] || 0; const p = c.products.find(x => x.id === h.productId); const target = p ? h.qty / (p.conversion || 1) : h.qty; return <div key={h.handoverId} className={cn('flex items-center justify-between gap-2 text-sm', scanned > 0 && 'font-medium')}>
          <span className="min-w-0 truncate">{h.productName}</span>
          <span className="flex shrink-0 items-center gap-2"><strong className={cn('tabular', scanned === target ? 'text-success' : scanned > target ? 'text-danger' : '')}>{scanned} of {target} {p?.purchaseUom?.toLowerCase() || h.uom.toLowerCase()}</strong>{scanned > 0 && <button type="button" aria-label={`Remove one ${h.productName} scan`} onClick={() => decrementIn(h.handoverId)} className="grid size-7 place-items-center rounded-full text-muted-foreground hover:bg-muted"><Minus className="size-3.5" /></button>}</span>
        </div>; })}
        <p className="border-t pt-2 text-sm font-semibold">{inTotal} item{inTotal === 1 ? '' : 's'} scanned</p>
      </div>}

      <div className="flex gap-2 border-t pt-4">
        {direction === 'OUT' ? <Button type="button" disabled={busy || !outTotal} onClick={() => void submitOut()}>{busy && <Loader2 className="size-4 animate-spin" />}Send {outTotal || ''} item{outTotal === 1 ? '' : 's'}</Button>
          : <Button type="button" disabled={busy || !inTotal} onClick={() => void submitIn()}>{busy && <Loader2 className="size-4 animate-spin" />}Confirm {inTotal || ''} item{inTotal === 1 ? '' : 's'}</Button>}
        <Button type="button" variant="outline" onClick={onClose}>Close</Button>
      </div>
    </div>
  </Panel>;
}
