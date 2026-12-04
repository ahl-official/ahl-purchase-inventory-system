'use client';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Loader2, Plus, RefreshCw, ScanLine, Trash2 } from 'lucide-react';
import { Panel, Select, TextInput } from './ui/field';
import { Button } from './ui/button';
import { PhotoCapture, type CapturedPhoto } from './photo-capture';
import { ProductPicker } from './product-picker';
import { QrScanner } from './qr-scanner';
import { postAction } from '@/lib/api-client';
import { findByScanCode, type Catalogue } from '@/lib/catalogue';
import { cn } from '@/lib/utils';

export interface FmsHandover {
  handoverId: string; date: string; category: string; investmentLevel?: string; productName: string; qrCode?: string; qtyGiven: number;
  technician: string; clientName: string; service: string; handoverCheck: string; handoverTimestamp: string;
  appliedToClient: string; appliedTimestamp: string; qtyOnBill: number | null; billTally: string;
  billNo: string; billProofPhoto: string; billProofStatus: string; billTallyTimestamp: string;
  investigationNeeded: string; investigationStatus: string; investigationNotes: string;
  qtyReturned: number | null; investigationReturnTimestamp: string; qtyOutstanding: number | null;
  finalStatus: string; closedTimestamp: string;
  type: string; brandNew: string; referenceNumber: string; length: string; size: string; skuCode: string;
}

interface BasketLine {
  id: number;
  productId: string;
  qtyGiven: string;
  /** Whether this line's product was picked by scanning its QR label -- gates writing the
   * product's QR link into the tracker's "QR" column (see FmsLineInput.scanned). */
  scanned: boolean;
}

function todayISO() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const FMS_CATEGORIES = ['Consumable', 'Retail', 'Hair Patch / Wig'] as const;

function guessFmsCategory(productType: string | undefined): string {
  if (productType === 'Consumable') return 'Consumable';
  if (productType === 'Retail' || productType === 'Both') return 'Retail';
  return 'Hair Patch / Wig';
}

function Field({ title, wide, children }: { title: string; wide?: boolean; children: ReactNode }) {
  return <label className={cn('grid min-w-0 gap-2 text-sm', wide && 'sm:col-span-2')}>{title}{children}</label>;
}

function Section({ title, description, button, onClick, disabled }: { title: string; description: string; button?: string; onClick?: () => void; disabled?: boolean }) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-3 border-b p-5">
      <div>
        <h2 className="font-semibold">{title}</h2>
        <p className="mt-1 max-w-lg text-xs leading-relaxed text-muted-foreground">{description}</p>
      </div>
      {button && (
        <Button variant="outline" disabled={disabled} onClick={onClick}>
          <RefreshCw className="size-4" />{button}
        </Button>
      )}
    </div>
  );
}

function nextStep(h: FmsHandover): 'applied' | 'billTally' | 'investigate' | 'return' | 'closed' | 'blocked' | null {
  const s = h.finalStatus;
  if (s) {
    if (s.startsWith('Closed')) return 'closed';
    if (s === 'Blocked - Incomplete Details') return 'blocked';
    if (s === 'Open - Awaiting Applied Confirmation') return 'applied';
    if (s === 'Open - Bill Tally Pending' || s === 'Open - Bill Proof Pending') return 'billTally';
    if (['Open - Not Found (Escalate)', 'Open - Investigation Pending', 'Open - Under Investigation'].includes(s)) return 'investigate';
    if (s === 'Open - Return to Inventory Pending' || s === 'Open - Product Outstanding') return 'return';
  }

  // Fallback: If sheet formula has not evaluated or was cleared in Google Sheets
  if (!h.handoverCheck || h.handoverCheck !== 'Handover OK') return 'blocked';
  if (!h.appliedToClient) return 'applied';
  if (h.appliedToClient === 'No') {
    if (h.investigationStatus === 'Found' && (h.qtyOutstanding == null || h.qtyOutstanding > 0)) return 'return';
    return 'investigate';
  }
  if (!h.billNo || h.qtyOnBill == null) return 'billTally';
  if (h.investigationNeeded === 'Yes' && (!h.investigationStatus || h.investigationStatus === 'In Progress')) return 'investigate';
  if (h.qtyOutstanding && h.qtyOutstanding > 0) return 'return';
  return 'closed';
}

function isDelayed(h: FmsHandover): boolean {
  if (!h.handoverTimestamp || !h.billTallyTimestamp) return false;
  return new Date(h.billTallyTimestamp).getTime() - new Date(h.handoverTimestamp).getTime() > 60 * 60 * 1000;
}

function Badge({ text, tone }: { text: string; tone: 'open' | 'closed' | 'blocked' }) {
  return (
    <span className={cn('inline-flex rounded-full px-2.5 py-1 text-[11px] font-semibold tracking-wide',
      tone === 'closed' ? 'bg-teal-50 text-teal-800' : tone === 'blocked' ? 'bg-red-50 text-red-700' : 'bg-amber-50 text-amber-800')}>
      {text}
    </span>
  );
}

export function FmsRetail({ catalogue, stock, locationId, busy, onSubmit, onCatalogueChange }: {
  catalogue: Catalogue;
  stock: { productId: string; locationBalances?: Record<string, number> }[];
  locationId: string;
  busy: boolean;
  onSubmit: (action: 'fms.create' | 'fms.applied' | 'fms.billTally' | 'fms.investigate' | 'fms.return', values: object) => Promise<boolean>;
  onCatalogueChange?: () => void;
}) {
  const [rows, setRows] = useState<FmsHandover[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  // Form states: Multi-product line basket
  const [lines, setLines] = useState<BasketLine[]>([{ id: 1, productId: '', qtyGiven: '1', scanned: false }]);
  const [technician, setTechnician] = useState('');
  const [otherTechnician, setOtherTechnician] = useState('');
  const [clientName, setClientName] = useState('');
  const [service, setService] = useState('');
  const [category, setCategory] = useState('');
  const [date, setDate] = useState(todayISO());

  // Grouped Bill Tally forms: keyed by groupKey
  const [groupBillForms, setGroupBillForms] = useState<Record<string, {
    billNo: string;
    photo: CapturedPhoto | null;
    qtys: Record<string, string>;
  }>>({});

  const [investigateForms, setInvestigateForms] = useState<Record<string, { status: string; notes: string }>>({});
  const [returnForms, setReturnForms] = useState<Record<string, string>>({});

  const [scanningLineId, setScanningLineId] = useState<number | null>(null);
  const [scanError, setScanError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    const r = await postAction<FmsHandover[]>('fms.list', {});
    setLoading(false);
    if (r.ok) setRows(r.data);
    else setError(r.message);
  }, []);

  useEffect(() => {
    const t = setTimeout(() => void load(), 0);
    return () => clearTimeout(t);
  }, [load]);

  const technicians = Array.from(new Set(catalogue.people.filter(p => p.role === 'Technician').map(p => p.name)));

  const addLine = () => {
    setLines(prev => [...prev, { id: Date.now() + Math.random(), productId: '', qtyGiven: '1', scanned: false }]);
  };

  const removeLine = (id: number) => {
    if (lines.length > 1) {
      setLines(prev => prev.filter(l => l.id !== id));
    }
  };

  const updateLine = (id: number, patch: Partial<BasketLine>) => {
    setLines(prev => prev.map(l => l.id === id ? { ...l, ...patch } : l));
  };

  const handleScan = (lineId: number, code: string) => {
    const found = findByScanCode(catalogue.products, code);
    if (!found) { setScanError("That code doesn't match a known product."); setScanningLineId(null); return; }
    setScanError('');
    updateLine(lineId, { productId: found.id, scanned: true });
    if (!category) setCategory(guessFmsCategory(found.productType));
    setScanningLineId(null);
  };

  const getAvailableStock = (prodId: string) => {
    const prod = catalogue.products.find(x => x.id === prodId);
    if (!prod) return 0;
    const raw = stock.find(s => s.productId === prod.id)?.locationBalances?.[locationId] ?? 0;
    return raw / (prod.conversion || 1);
  };

  const submitCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');

    if (!clientName.trim()) {
      setError('Record who this was handed over for (Client Name).');
      return;
    }

    if (!technician) {
      setError('Select a technician.');
      return;
    }

    if (technician === 'OTHER' && !otherTechnician.trim()) {
      setError('Enter the technician name.');
      return;
    }

    // Validate lines
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.productId) {
        setError(`Select a product for item #${i + 1}.`);
        return;
      }
      const q = Number(line.qtyGiven);
      if (!isFinite(q) || q <= 0) {
        setError(`Enter a valid quantity greater than zero for item #${i + 1}.`);
        return;
      }
    }

    let technicianName = technician;
    if (technician === 'OTHER') {
      const added = await postAction<{ id: string; name: string }>('person.add', {
        name: otherTechnician.trim(),
        locationId,
      });
      if (!added.ok || !added.data) {
        setError(added.ok ? 'Could not add that technician.' : added.message);
        return;
      }
      technicianName = added.data.name;
    }

    const payloadLines = lines.map(l => {
      const p = catalogue.products.find(x => x.id === l.productId);
      return {
        productId: l.productId,
        productName: p?.name || '',
        qtyGiven: Number(l.qtyGiven),
        scanned: l.scanned,
      };
    });

    const ok = await onSubmit('fms.create', {
      lines: payloadLines,
      technician: technicianName,
      clientName: clientName.trim(),
      service: service.trim(),
      category,
      date,
    });

    if (ok) {
      setLines([{ id: 1, productId: '', qtyGiven: '1', scanned: false }]);
      setTechnician('');
      setOtherTechnician('');
      setClientName('');
      setService('');
      setCategory('');
      void load();
    }
  };

  const submitApplied = async (handoverIds: string[], applied: 'Yes' | 'No') => {
    if (await onSubmit('fms.applied', { handoverIds, applied })) void load();
  };

  const submitGroupBillTally = async (groupKey: string, handovers: FmsHandover[]) => {
    const f = groupBillForms[groupKey];
    if (!f?.photo) {
      setError('Attach a photo of the bill proof before saving.');
      return;
    }
    if (!f?.billNo?.trim()) {
      setError('Enter the invoice / bill number.');
      return;
    }

    const items = handovers.map(h => {
      const enteredQty = f.qtys?.[h.handoverId];
      const qtyOnBill = enteredQty != null && enteredQty !== '' ? Number(enteredQty) : h.qtyGiven;
      return {
        handoverId: h.handoverId,
        qtyOnBill,
      };
    });

    if (items.some(i => !isFinite(i.qtyOnBill) || i.qtyOnBill < 0)) {
      setError('Enter a valid non-negative quantity billed for all items.');
      return;
    }

    const ok = await onSubmit('fms.billTally', {
      items,
      billNo: f.billNo.trim(),
      photo: {
        base64: f.photo.base64,
        mimeType: f.photo.mimeType,
        fileName: f.photo.fileName,
      },
    });

    if (ok) {
      setGroupBillForms(prev => {
        const next = { ...prev };
        delete next[groupKey];
        return next;
      });
      void load();
    }
  };

  const submitInvestigate = async (handoverId: string) => {
    const f = investigateForms[handoverId];
    if (!f?.status) return;
    if (await onSubmit('fms.investigate', { handoverId, status: f.status, notes: f.notes || '' })) void load();
  };

  const submitReturn = async (handoverId: string) => {
    const qty = returnForms[handoverId];
    if (!qty) return;
    if (await onSubmit('fms.return', { handoverId, qtyReturned: Number(qty) })) {
      setReturnForms(r => ({ ...r, [handoverId]: '' }));
      void load();
    }
  };

  // Group open handovers by Client + Date (or handoverId if client is empty)
  const open = (rows || []).filter(h => nextStep(h) !== 'closed');
  const closed = (rows || []).filter(h => nextStep(h) === 'closed');

  interface GroupedHandovers {
    groupKey: string;
    clientName: string;
    date: string;
    technician: string;
    service: string;
    items: FmsHandover[];
  }

  const openGroups: GroupedHandovers[] = [];
  const groupMap = new Map<string, GroupedHandovers>();

  for (const h of open) {
    const dateStr = h.date ? h.date.slice(0, 10) : '';
    const key = `${(h.clientName || 'Unnamed').trim().toUpperCase()}|${dateStr}`;
    let g = groupMap.get(key);
    if (!g) {
      g = {
        groupKey: key,
        clientName: h.clientName || 'Unnamed client',
        date: dateStr,
        technician: h.technician,
        service: h.service,
        items: [],
      };
      groupMap.set(key, g);
      openGroups.push(g);
    }
    g.items.push(h);
  }

  return (
    <div className="space-y-4">
      {/* 1. NEW HANDOVER PANEL */}
      <Panel>
        <Section
          title="New handover"
          description="Hand retail products to a technician for a client. Tracked through billing, investigation and return in the FMS tracker."
        />
        <form onSubmit={submitCreate} className="p-5 sm:p-6">
          <fieldset disabled={busy} className="grid min-w-0 gap-5 sm:grid-cols-2 disabled:opacity-60">
            {/* Client and Visit details */}
            <Field title="Client name">
              <TextInput
                required
                value={clientName}
                onChange={e => setClientName(e.target.value)}
                placeholder="e.g. Nitin Ghadge"
              />
            </Field>

            <Field title="Technician">
              <Select required value={technician} onChange={e => setTechnician(e.target.value)}>
                <option value="">Select technician</option>
                {technicians.map(t => <option key={t} value={t}>{t}</option>)}
                <option value="OTHER">Other</option>
              </Select>
            </Field>

            {technician === 'OTHER' && (
              <Field title="Technician name" wide>
                <TextInput
                  required
                  value={otherTechnician}
                  onChange={e => setOtherTechnician(e.target.value)}
                  placeholder="Type the name once. It stays in the list."
                />
              </Field>
            )}

            <Field title="Date">
              <TextInput required type="date" value={date} max={todayISO()} onChange={e => setDate(e.target.value)} />
            </Field>

            <Field title="Category">
              <Select value={category} onChange={e => setCategory(e.target.value)}>
                <option value="">Select category</option>
                {FMS_CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
              </Select>
            </Field>

            <Field title="Service (optional)" wide>
              <TextInput value={service} onChange={e => setService(e.target.value)} placeholder="e.g. Treatment / Hair System" />
            </Field>

            {/* Dynamic Products Basket */}
            <div className="sm:col-span-2 space-y-3 pt-2 border-t">
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="text-sm font-semibold text-foreground">
                    Products Handed Over ({lines.length})
                  </h3>
                  <p className="text-xs text-muted-foreground">
                    Add all items given to this client. Each item will be recorded in the tracker under the same visit.
                  </p>
                </div>
                <Button type="button" variant="outline" size="sm" onClick={addLine}>
                  <Plus className="size-4" /> Add another product
                </Button>
              </div>

              <div className="space-y-3">
                {lines.map((line, idx) => {
                  const pObj = catalogue.products.find(x => x.id === line.productId);
                  const avail = pObj ? getAvailableStock(pObj.id) : 0;
                  const isSell = pObj?.productType === 'Sell';
                  return (
                    <div
                      key={line.id}
                      className="grid items-end gap-3 rounded-xl border border-border bg-card p-3 sm:grid-cols-[7rem_1fr_8rem_auto]"
                    >
                      {scanningLineId === line.id && <div className="sm:col-span-4"><QrScanner onDecode={code => handleScan(line.id, code)} onClose={() => setScanningLineId(null)} /></div>}
                      {scanningLineId !== line.id && <>
                      <Field title="SKU Code">
                        <TextInput readOnly disabled value={pObj?.sku || ''} placeholder="—" />
                      </Field>

                      <Field title={`Product #${idx + 1}`}>
                        <div className="flex gap-2">
                          <ProductPicker
                            products={catalogue.products}
                            vendors={catalogue.vendors}
                            vendorId=""
                            value={line.productId}
                            required
                            unitOf={x => x.purchaseUom}
                            categories={catalogue.categories}
                            onCreated={onCatalogueChange}
                            onChange={id => {
                              updateLine(line.id, { productId: id, scanned: false });
                              const found = catalogue.products.find(x => x.id === id);
                              if (!category && found) setCategory(guessFmsCategory(found.productType));
                            }}
                          />
                          <Button type="button" variant="outline" onClick={() => { setScanError(''); setScanningLineId(line.id); }}><ScanLine className="size-4" /></Button>
                        </div>
                      </Field>

                      <Field title={`Qty${pObj?.purchaseUom ? ` (${pObj.purchaseUom})` : ''}`}>
                        <TextInput
                          required
                          type="number"
                          min="0.001"
                          step="any"
                          value={line.qtyGiven}
                          placeholder="1"
                          onChange={e => updateLine(line.id, { qtyGiven: e.target.value })}
                        />
                      </Field>

                      {lines.length > 1 ? (
                        <Button
                          type="button"
                          variant="outline"
                          className="h-10 text-muted-foreground hover:text-destructive"
                          onClick={() => removeLine(line.id)}
                        >
                          <Trash2 className="size-4" /> Remove
                        </Button>
                      ) : (
                        <div />
                      )}

                      {pObj && (
                        <div className="text-xs text-muted-foreground sm:col-span-3 flex flex-wrap items-center gap-2">
                          {avail > 0 ? (
                            <span className="text-brand font-medium">Available: {Number(avail.toFixed(2))} {pObj.purchaseUom}</span>
                          ) : (
                            <span className="text-muted-foreground font-normal">Stock on record: 0 {pObj.purchaseUom || 'PCS'}</span>
                          )}
                          {isSell && (
                            <span>· Ref {pObj.referenceNumber || '—'} · {pObj.length || '—'} · {pObj.size || '—'}</span>
                          )}
                          {line.scanned && <span className="text-success font-medium">· Scanned — its QR will be recorded on this handover</span>}
                        </div>
                      )}
                      </>}
                    </div>
                  );
                })}
              </div>
            </div>

            {scanError && <p className="rounded-xl bg-danger-subtle p-3 text-sm text-danger sm:col-span-2">{scanError}</p>}
            {error && <p className="rounded-xl bg-danger-subtle p-3 text-sm text-danger sm:col-span-2">{error}</p>}

            <div className="sm:col-span-2 pt-2">
              <Button type="submit" disabled={busy}>
                {busy && <Loader2 className="size-4 animate-spin" />}
                Record handover {lines.length > 1 ? `(${lines.length} items)` : ''}
              </Button>
            </div>
          </fieldset>
        </form>
      </Panel>

      {/* 2. OPEN HANDOVERS PANEL (Grouped by Client Visit) */}
      <Panel>
        <Section
          title="Open handovers"
          description="Everything still waiting on applied confirmation, bill tally, investigation or return."
          button="Refresh"
          onClick={() => void load()}
        />

        {loading ? (
          <p className="p-5 text-sm text-muted-foreground">Loading…</p>
        ) : !openGroups.length ? (
          <p className="p-5 text-sm text-muted-foreground">Nothing open right now.</p>
        ) : (
          <div className="divide-y">
            {openGroups.map(group => {
              const appliedItems = group.items.filter(h => nextStep(h) === 'applied');
              const billTallyItems = group.items.filter(h => nextStep(h) === 'billTally');
              const investigateItems = group.items.filter(h => nextStep(h) === 'investigate');
              const returnItems = group.items.filter(h => nextStep(h) === 'return');
              const blockedItems = group.items.filter(h => nextStep(h) === 'blocked');
              const hasDelayed = group.items.some(isDelayed);

              const billFormState = groupBillForms[group.groupKey] || {
                billNo: '',
                photo: null,
                qtys: {},
              };

              return (
                <div key={group.groupKey} className="space-y-4 p-5">
                  {/* Group Header */}
                  <div className="flex flex-wrap items-start justify-between gap-3 border-b pb-3">
                    <div>
                      <div className="flex items-center gap-2">
                        <h3 className="text-base font-semibold text-foreground">
                          {group.clientName}
                        </h3>
                        <span className="text-xs text-muted-foreground font-medium">
                          ({group.items.length} {group.items.length > 1 ? 'items' : 'item'})
                        </span>
                      </div>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        Technician: <strong className="font-medium text-foreground">{group.technician}</strong>
                        {group.date ? ` · Date: ${group.date}` : ''}
                        {group.service ? ` · Service: ${group.service}` : ''}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      {hasDelayed && <Badge text="Delayed (bill tally > 1hr)" tone="blocked" />}
                    </div>
                  </div>

                  {blockedItems.length > 0 && (
                    <div className="rounded-xl border border-destructive/20 bg-danger-subtle p-3 text-xs text-danger">
                      {blockedItems.map(h => (
                        <p key={h.handoverId}>
                          <strong>{h.productName}</strong> ({h.handoverId}) — Blocked: incomplete handover check in FMS Tracker.
                        </p>
                      ))}
                    </div>
                  )}

                  {/* STEP 1: APPLIED CONFIRMATION */}
                  {appliedItems.length > 0 && (
                    <div className="rounded-xl border bg-muted/20 p-4 space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                          Awaiting Applied Confirmation ({appliedItems.length} items)
                        </span>
                        <div className="flex gap-2">
                          <Button
                            size="sm"
                            disabled={busy}
                            onClick={() => void submitApplied(appliedItems.map(h => h.handoverId), 'Yes')}
                          >
                            Applied to client (all {appliedItems.length})
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={busy}
                            onClick={() => void submitApplied(appliedItems.map(h => h.handoverId), 'No')}
                          >
                            Not applied
                          </Button>
                        </div>
                      </div>
                      <ul className="divide-y divide-border/60 text-sm">
                        {appliedItems.map(h => {
                          const unit = catalogue.products.find(x => x.name === h.productName)?.purchaseUom || '';
                          return (
                            <li key={h.handoverId} className="py-2 flex items-center justify-between">
                              <span>{h.skuCode && <span className="font-mono text-xs text-muted-foreground">{h.skuCode} · </span>}{h.productName} · <strong>{h.qtyGiven} {unit}</strong>{h.qrCode && <> · <a href={h.qrCode} target="_blank" rel="noopener noreferrer" className="text-brand hover:underline">QR</a></>}</span>
                              <span className="text-xs text-muted-foreground font-mono">{h.handoverId}</span>
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  )}

                  {/* STEP 2: GROUPED BILL TALLY (ONE BILL NO + ONE PHOTO FOR ALL ITEMS) */}
                  {billTallyItems.length > 0 && (
                    <div className="rounded-xl border border-brand/20 bg-brand-subtle/20 p-4 space-y-4">
                      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/50 pb-2">
                        <div>
                          <p className="text-xs font-semibold uppercase tracking-wider text-brand">
                            Bill Tally & Proof Photo ({billTallyItems.length} {billTallyItems.length > 1 ? 'items on this bill' : 'item'})
                          </p>
                          <p className="text-xs text-muted-foreground">
                            Enter the single invoice number and snap the bill photo once for all items below.
                          </p>
                        </div>
                      </div>

                      {/* Items on this bill */}
                      <div className="space-y-2">
                        <p className="text-xs font-medium text-foreground">Items to tally:</p>
                        <div className="grid gap-2 sm:grid-cols-2">
                          {billTallyItems.map(h => {
                            const unit = catalogue.products.find(x => x.name === h.productName)?.purchaseUom || '';
                            const curVal = billFormState.qtys[h.handoverId] ?? String(h.qtyGiven);
                            return (
                              <div key={h.handoverId} className="flex items-center justify-between gap-3 rounded-lg border bg-card p-2.5">
                                <div className="min-w-0 flex-1">
                                  <p className="text-sm font-medium truncate">{h.productName}</p>
                                  <p className="text-xs text-muted-foreground">Handed: {h.qtyGiven} {unit}</p>
                                </div>
                                <div className="w-24">
                                  <TextInput
                                    type="number"
                                    min="0"
                                    step="any"
                                    placeholder="Qty on bill"
                                    value={curVal}
                                    onChange={e => {
                                      const val = e.target.value;
                                      setGroupBillForms(prev => {
                                        const cur = prev[group.groupKey] || { billNo: '', photo: null, qtys: {} };
                                        return {
                                          ...prev,
                                          [group.groupKey]: {
                                            ...cur,
                                            qtys: { ...cur.qtys, [h.handoverId]: val },
                                          },
                                        };
                                      });
                                    }}
                                  />
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>

                      {/* Single Bill No & Single Photo Capture */}
                      <div className="grid gap-3 sm:grid-cols-2 pt-2 border-t border-border/40">
                        <Field title="Bill no. / Invoice #">
                          <TextInput
                            required
                            placeholder="e.g. 34207"
                            value={billFormState.billNo}
                            onChange={e => {
                              const val = e.target.value;
                              setGroupBillForms(prev => {
                                const cur = prev[group.groupKey] || { billNo: '', photo: null, qtys: {} };
                                return {
                                  ...prev,
                                  [group.groupKey]: { ...cur, billNo: val },
                                };
                              });
                            }}
                          />
                        </Field>

                        <div className="sm:col-span-2">
                          <PhotoCapture
                            label="Photo of Bill (Shared across all items on this bill)"
                            onCapture={photo => {
                              setGroupBillForms(prev => {
                                const cur = prev[group.groupKey] || { billNo: '', photo: null, qtys: {} };
                                return {
                                  ...prev,
                                  [group.groupKey]: { ...cur, photo },
                                };
                              });
                            }}
                            disabled={busy}
                          />
                        </div>

                        <div className="sm:col-span-2">
                          <Button
                            size="sm"
                            disabled={busy || !billFormState.billNo.trim() || !billFormState.photo}
                            onClick={() => void submitGroupBillTally(group.groupKey, billTallyItems)}
                          >
                            {busy && <Loader2 className="size-4 animate-spin" />}
                            Save bill tally for {billTallyItems.length > 1 ? `all ${billTallyItems.length} items` : 'item'}
                          </Button>
                        </div>
                      </div>
                    </div>
                  )}

                  {/* STEP 3: INVESTIGATION (IF ANY SHORTAGES) */}
                  {investigateItems.length > 0 && (
                    <div className="space-y-3">
                      {investigateItems.map(h => (
                        <div key={h.handoverId} className="grid gap-3 rounded-xl border border-destructive/20 bg-card p-3 sm:grid-cols-2">
                          <p className="sm:col-span-2 text-xs font-semibold text-destructive">
                            Investigation Needed for {h.productName} ({h.handoverId})
                          </p>
                          <Field title="Investigation status">
                            <Select
                              value={investigateForms[h.handoverId]?.status || ''}
                              onChange={e => setInvestigateForms(f => ({
                                ...f,
                                [h.handoverId]: { status: e.target.value, notes: f[h.handoverId]?.notes || '' },
                              }))}
                            >
                              <option value="">Select status</option>
                              <option value="In Progress">In Progress</option>
                              <option value="Found">Found</option>
                              <option value="Not Found">Not Found</option>
                            </Select>
                          </Field>
                          <Field title="Notes (who took it / where)">
                            <TextInput
                              value={investigateForms[h.handoverId]?.notes || ''}
                              onChange={e => setInvestigateForms(f => ({
                                ...f,
                                [h.handoverId]: { status: f[h.handoverId]?.status || '', notes: e.target.value },
                              }))}
                            />
                          </Field>
                          <div className="sm:col-span-2">
                            <Button
                              size="sm"
                              disabled={busy || !investigateForms[h.handoverId]?.status}
                              onClick={() => void submitInvestigate(h.handoverId)}
                            >
                              Save investigation
                            </Button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* STEP 4: RETURN TO INVENTORY */}
                  {returnItems.length > 0 && (
                    <div className="space-y-3">
                      {returnItems.map(h => {
                        const unit = catalogue.products.find(x => x.name === h.productName)?.purchaseUom || '';
                        return (
                          <div key={h.handoverId} className="flex flex-wrap items-end gap-3 rounded-xl border bg-card p-3">
                            <Field title={`Qty returned for ${h.productName}${unit ? ` (${unit})` : ''}${h.qtyOutstanding != null ? ` (outstanding: ${h.qtyOutstanding})` : ''}`}>
                              <TextInput
                                type="number"
                                min="0"
                                step="any"
                                value={returnForms[h.handoverId] || ''}
                                onChange={e => setReturnForms(r => ({ ...r, [h.handoverId]: e.target.value }))}
                              />
                            </Field>
                            <Button
                              size="sm"
                              disabled={busy || !returnForms[h.handoverId]}
                              onClick={() => void submitReturn(h.handoverId)}
                            >
                              Record return
                            </Button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </Panel>

      {/* 3. CLOSED HANDOVERS PANEL */}
      {closed.length > 0 && (
        <Panel>
          <Section title="Closed" description="Fully reconciled handovers." />
          <ul className="divide-y">
            {closed.slice(0, 20).map(h => (
              <li key={h.handoverId} className="flex flex-wrap items-center justify-between gap-2 p-4 text-sm">
                <div>
                  {h.skuCode && <span className="font-mono text-xs text-muted-foreground">{h.skuCode} · </span>}
                  <span className="font-medium text-foreground">{h.productName}</span>
                  <span className="text-muted-foreground"> · Qty: {h.qtyGiven} · {h.technician} · {h.clientName}</span>
                  {h.qrCode && <a href={h.qrCode} target="_blank" rel="noopener noreferrer" className="ml-2 text-xs text-brand font-medium hover:underline">QR</a>}
                  {h.billNo && <span className="ml-2 text-xs text-brand font-medium">Bill #{h.billNo}</span>}
                </div>
                <Badge text={h.finalStatus} tone="closed" />
              </li>
            ))}
          </ul>
        </Panel>
      )}
    </div>
  );
}
