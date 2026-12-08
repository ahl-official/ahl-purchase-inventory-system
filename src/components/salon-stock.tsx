"use client";
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ExternalLink, Loader2, ScanLine, Users, X } from 'lucide-react';
import { Button } from './ui/button';
import { Select, TextInput, Panel, StatusBanner } from './ui/field';
import { QrScanner } from './qr-scanner';
import { postAction } from '@/lib/api-client';
import { cn } from '@/lib/utils';

export interface SalonStockRow {
  recordId: string; receivedDate: string; sourceSystem: string; uniqueId: string; skuCode: string;
  clientName: string; contactNumber: string; orderNo: string; status: string; qrCode: string; notes: string;
}

const STATUS_OPTIONS = ["In Salon Stock", "Handed to Desk", "Returned to HQ"];
const IN_STOCK = "In Salon Stock";

function dateLabel(iso: string) {
  if (!iso) return '';
  const d = new Date(iso);
  return isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric' });
}

function SourceBadge({ source }: { source: string }) {
  return <span className={cn('inline-flex rounded-full px-2.5 py-1 text-[11px] font-semibold tracking-wide', source === 'AHL' ? 'bg-sky-50 text-sky-800' : 'bg-fuchsia-50 text-fuchsia-800')}>{source}</span>;
}

/** The QR label stuck on each physical piece encodes its Unique ID -- the same identifier
 * AHL/ALC's own IMS uses for that piece everywhere else (audit log, approvals, transfers). */
function findByUniqueId(rows: SalonStockRow[], code: string): SalonStockRow | undefined {
  const target = code.trim().toLowerCase();
  if (!target) return undefined;
  return rows.find((r) => r.uniqueId.trim().toLowerCase() === target);
}

/**
 * Pieces Prashant (AHL mens) or Anthony (ALC womens) have marked as transferred to a salon
 * branch in their own IMS -- an Apps Script bridge on those two external spreadsheets (see
 * salon-handover/ at the repo root) appends the row here automatically. This view is Hitesh's
 * side of that handover: he never touches either source IMS.
 *
 * Hitesh works piece-by-piece, scanning the QR label as it goes out -- not browsing a list -- so
 * this is one picker (dropdown or scan) rather than a card per row. Only pieces still "In Salon
 * Stock" are selectable; the moment one is marked Handed to Desk / Returned to HQ it drops out.
 */
export function SalonStock() {
  const [rows, setRows] = useState<SalonStockRow[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [notes, setNotes] = useState('');
  const [filterSource, setFilterSource] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState('');
  const [notice, setNotice] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    const r = await postAction<SalonStockRow[]>('salon.list', {});
    setLoading(false);
    if (r.ok) setRows(r.data);
    else setError(r.message);
  }, []);

  useEffect(() => { const t = setTimeout(() => void load(), 0); return () => clearTimeout(t); }, [load]);

  const inStock = useMemo(
    () => (rows || []).filter((r) => r.status === IN_STOCK && (!filterSource || r.sourceSystem === filterSource)),
    [rows, filterSource]
  );
  const selected = inStock.find((r) => r.recordId === selectedId);

  const selectRow = (row: SalonStockRow) => {
    setSelectedId(row.recordId);
    setNotes(row.notes);
    setScanError('');
    setNotice('');
  };

  const handleScan = (code: string) => {
    const match = findByUniqueId(inStock, code);
    if (!match) { setScanError("That QR code doesn't match a piece currently in salon stock -- it may already be handed out, or belongs to neither AHL nor ALC."); return; }
    setScanning(false);
    selectRow(match);
  };

  const updateStatus = async (status: string) => {
    if (!selected) return;
    setBusy(true);
    const r = await postAction('salon.updateStatus', { recordId: selected.recordId, status, notes });
    setBusy(false);
    if (r.ok) {
      setNotice(`${selected.uniqueId} marked "${status}".`);
      setSelectedId('');
      setNotes('');
      void load();
    } else {
      setError(r.message);
    }
  };

  return <Panel>
    <div className="flex flex-wrap items-start justify-between gap-3 border-b p-5">
      <div><h2 className="font-semibold">AHL & ALC In/Out</h2><p className="mt-1 max-w-lg text-xs leading-relaxed text-muted-foreground">Scan a piece&apos;s QR label, or pick it from the list, to hand it to the desk or return it to HQ.</p></div>
      <Button variant="outline" onClick={() => void load()} disabled={loading}>{loading ? 'Loading…' : 'Refresh'}</Button>
    </div>
    {error && <div className="p-5 pb-0"><StatusBanner tone="error" title="Something went wrong">{error}</StatusBanner></div>}
    {notice && <div className="p-5 pb-0"><StatusBanner tone="success">{notice}</StatusBanner></div>}

    <div className="space-y-3 border-b p-5">
      <label className="grid max-w-xs gap-2 text-sm"><span className="sr-only">Filter by source system</span><Select aria-label="Filter by source system" value={filterSource} onChange={(e) => { setFilterSource(e.target.value); setSelectedId(''); }}><option value="">AHL + ALC</option><option value="AHL">AHL mens only</option><option value="ALC">ALC womens only</option></Select></label>

      {scanning
        ? <QrScanner onDecode={handleScan} onClose={() => setScanning(false)} />
        : <div className="flex flex-wrap items-center gap-2">
            <label className="grid min-w-[16rem] flex-1 gap-2 text-sm">
              <span className="sr-only">Choose a piece in salon stock</span>
              <Select
                aria-label="Choose a piece in salon stock"
                value={selectedId}
                onChange={(e) => { const row = inStock.find((r) => r.recordId === e.target.value); if (row) selectRow(row); else setSelectedId(''); }}
                disabled={loading || !inStock.length}
              >
                <option value="">{loading ? 'Loading…' : inStock.length ? 'Choose a piece in salon stock…' : 'Nothing currently in salon stock'}</option>
                {inStock.map((r) => <option key={r.recordId} value={r.recordId}>{r.sourceSystem} · {r.uniqueId}{r.clientName ? ` — ${r.clientName}` : ''}</option>)}
              </Select>
            </label>
            <Button type="button" variant="outline" onClick={() => { setScanError(''); setScanning(true); }}><ScanLine className="size-4" />Scan QR</Button>
          </div>}
      {scanError && <p className="rounded-xl bg-danger-subtle p-3 text-sm text-danger">{scanError}</p>}
    </div>

    {selected && <div className="space-y-3 border-b p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div><p className="text-sm font-semibold">{selected.uniqueId} <SourceBadge source={selected.sourceSystem} /></p><p className="mt-1 text-xs text-muted-foreground">{selected.skuCode} · Received {dateLabel(selected.receivedDate)}</p></div>
        <button type="button" aria-label="Clear selection" onClick={() => { setSelectedId(''); setNotes(''); }} className="grid size-8 place-items-center rounded-full text-muted-foreground hover:bg-muted"><X className="size-4" /></button>
      </div>
      <p className="text-sm">{selected.clientName || <span className="text-muted-foreground">No client on file</span>}{selected.contactNumber && <> · {selected.contactNumber}</>}{selected.orderNo && <> · Order {selected.orderNo}</>}</p>
      {selected.qrCode && <a href={selected.qrCode} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-xs font-medium text-brand hover:underline">View QR label <ExternalLink className="size-3" /></a>}
      <label className="grid gap-1 text-xs text-muted-foreground">Notes<TextInput value={notes} onChange={(e) => setNotes(e.target.value)} /></label>
      <div className="flex flex-wrap gap-2">
        {STATUS_OPTIONS.filter((s) => s !== IN_STOCK).map((s) => <Button key={s} disabled={busy} onClick={() => void updateStatus(s)}>{busy && <Loader2 className="size-4 animate-spin" />}{s}</Button>)}
      </div>
    </div>}

    {!selected && !loading && !inStock.length && <div className="flex flex-col items-center gap-3 px-6 py-12 text-center"><Users className="size-8 text-muted-foreground/50" /><p className="max-w-sm text-sm text-muted-foreground">Nothing currently in salon stock. Pieces appear here automatically once Prashant or Anthony transfers one.</p></div>}
  </Panel>;
}
