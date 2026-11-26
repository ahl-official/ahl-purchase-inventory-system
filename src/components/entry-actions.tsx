"use client";

import { useState, type FormEvent } from 'react';
import { Pencil, Trash2 } from 'lucide-react';
import { Button } from './ui/button';
import { Select, TextInput } from './ui/field';
import type { AppsScriptAction } from '@/lib/api';
import type { Catalogue } from '@/lib/catalogue';
import { historyDay, type MovementHistory } from '@/lib/movement-history';
import type { ReceivingOrder } from './order-receiving';

export type EntrySubmit=(action:AppsScriptAction,values:object)=>Promise<boolean>;
function Icons({name,busy,onEdit,onDelete,deleteDisabled=false,activeMode}:{name:string;busy:boolean;onEdit:()=>void;onDelete:()=>void;deleteDisabled?:boolean;activeMode?:'edit'|'delete'|null}) {
  return <div className="flex gap-1"><Button type="button" variant="ghost" size="icon" className="size-10" aria-label={`Edit ${name}`} title={`Edit ${name}`} aria-expanded={activeMode==='edit'} disabled={busy} onClick={onEdit}><Pencil className="size-4"/></Button><Button type="button" variant="ghost" size="icon" className="size-10 text-danger" aria-label={`Delete ${name}`} title={deleteDisabled?'Delete the receipts first':`Delete ${name}`} aria-expanded={activeMode==='delete'} disabled={busy||deleteDisabled} onClick={onDelete}><Trash2 className="size-4"/></Button></div>;
}
function Reason({value,onChange}:{value:string;onChange:(v:string)=>void}) {return <label className="grid gap-2 text-sm sm:col-span-2">Reason<TextInput required minLength={3} value={value} onChange={e=>onChange(e.target.value)} placeholder="Explain the correction"/></label>;}
function Actions({deleting,busy,onCancel}:{deleting:boolean;busy:boolean;onCancel:()=>void}) {return <div className="flex gap-2 sm:col-span-2"><Button type="submit" variant={deleting?'destructive':'default'} disabled={busy}>{busy?'Saving…':deleting?'Confirm delete':'Save changes'}</Button><Button type="button" variant="outline" disabled={busy} onClick={onCancel}>Cancel</Button></div>;}

export type OrderEditMode='edit'|'delete';

// Split in two so the table row can show just the icons (at the end of the row, after
// Status) while the expanded form renders separately, full width, below the table.
export function OrderRowIcons({order,busy,mode,onToggle}:{order:ReceivingOrder;busy:boolean;mode:OrderEditMode|null;onToggle:(mode:OrderEditMode)=>void}) {
  if(order.status==='CANCELLED')return null;
  return <Icons name={`purchase ${order.orderId}`} busy={busy} deleteDisabled={order.received>0} onEdit={()=>onToggle('edit')} onDelete={()=>onToggle('delete')} activeMode={mode}/>;
}

// The caller must remount this on a `key` that changes with order.orderId + mode (not
// just leave it mounted across a mode switch), so these lazy initial values stay correct.
export function OrderEditForm({order,catalogue:c,busy,onSubmit,mode,onClose}:{order:ReceivingOrder;catalogue:Catalogue;busy:boolean;onSubmit:EntrySubmit;mode:OrderEditMode;onClose:()=>void}) {
  const [qty,setQty]=useState(()=>String(order.qty)),[vendor,setVendor]=useState(()=>order.vendorId),[date,setDate]=useState(()=>historyDay(order.date)),[reason,setReason]=useState('');
  // Older orders kept the price as "Unit price ₹X" text in Notes; newer ones carry a real unitPrice field.
  const [unitPrice,setUnitPrice]=useState(()=>{const legacy=(order.notes||'').match(/Unit price ₹([0-9.]+)/)?.[1];return order.unitPrice!=null?String(order.unitPrice):(legacy||'');});
  const [orderNotes,setOrderNotes]=useState(()=>(order.notes||'').replace(/(?:\s*\|\s*)?Unit price ₹[0-9.]+/g,'').trim());
  const submit=async(e:FormEvent<HTMLFormElement>)=>{e.preventDefault();if(await onSubmit(mode==='delete'?'order.delete':'order.edit',{orderId:order.orderId,qty:Number(qty),vendorId:vendor,date,reason,unitPrice,notes:orderNotes,expected:{qty:order.qty,vendorId:order.vendorId,date:order.date,notes:order.notes||'',unitPrice:order.unitPrice??null}}))onClose();};
  return <form onSubmit={submit} className="rounded-xl border bg-muted/30 p-4"><fieldset disabled={busy} className="grid gap-4 sm:grid-cols-2"><p className="text-sm font-semibold sm:col-span-2">{order.productName} — {mode==='edit'?'Edit purchase order':'Delete purchase order'}</p>{mode==='edit'?<><label className="grid gap-2 text-sm">Ordered quantity ({order.uom})<TextInput required type="number" min={Math.max(order.received,order.uom==='PCS'?1:0.001)} step={order.uom==='PCS'?1:'any'} value={qty} onChange={e=>setQty(e.target.value)}/><span className="text-xs text-muted-foreground">Already received: {order.received} {order.uom}</span></label><label className="grid gap-2 text-sm">Order date<TextInput required type="date" max={historyDay(new Date().toISOString())} value={date} onChange={e=>setDate(e.target.value)}/></label><label className="grid gap-2 text-sm sm:col-span-2">Vendor<Select required disabled={order.received>0} value={vendor} onChange={e=>setVendor(e.target.value)}>{c.vendors.map(v=><option key={v.id} value={v.id}>{v.name}</option>)}</Select></label><label className="grid gap-2 text-sm">Unit price (₹)<TextInput type="number" min="0" step="0.01" value={unitPrice} onChange={e=>setUnitPrice(e.target.value)}/></label><label className="grid gap-2 text-sm">Note<TextInput value={orderNotes} onChange={e=>setOrderNotes(e.target.value)}/></label></>:<p className="text-sm sm:col-span-2">This will cancel the purchase order and remove it from the active list. Its record stays available under Show cancelled purchases.</p>}<Reason value={reason} onChange={setReason}/><Actions deleting={mode==='delete'} busy={busy} onCancel={onClose}/></fieldset></form>;
}

export function OrderEntryActions({lines,catalogue:c,busy,onSubmit}:{lines:ReceivingOrder[];catalogue:Catalogue;busy:boolean;onSubmit:EntrySubmit}) {
  const first=lines[0];
  const anyReceived=lines.some(o=>o.received>0);
  const activeLines=lines.filter(o=>o.status!=='CANCELLED');
  const [mode,setMode]=useState<'edit'|'delete'|null>(null),[reason,setReason]=useState(''),[date,setDate]=useState(historyDay(first.date)),[vendor,setVendor]=useState(first.vendorId||'');
  const initial=()=>activeLines.map(o=>{
    const legacy=(o.notes||'').match(/Unit price ₹([0-9.]+)/)?.[1];
    const unitPrice=o.unitPrice!=null?String(o.unitPrice):(legacy||'');
    const orderNotes=(o.notes||'').replace(/(?:\s*\|\s*)?Unit price ₹[0-9.]+/g,'').trim();
    return {orderId:o.orderId,qty:String(o.qty),unitPrice,notes:orderNotes,removed:false};
  });
  const [edits,setEdits]=useState(initial);
  const [addedLines,setAddedLines]=useState<Array<{id:string;productId:string;qty:string;unitPrice:string;notes:string}>>([]);
  if(!activeLines.length||first.status==='DRAFT')return null;
  const open=(next:'edit'|'delete')=>{setMode(next);setReason('');setEdits(initial());setAddedLines([]);setDate(historyDay(first.date));setVendor(first.vendorId||'');};
  const change=(orderId:string,key:'qty'|'unitPrice'|'notes',value:string)=>setEdits(rows=>rows.map(r=>r.orderId===orderId?{...r,[key]:value}:r));
  const toggleRemove=(orderId:string,removed:boolean)=>setEdits(rows=>rows.map(r=>r.orderId===orderId?{...r,removed}:r));
  const addProduct=()=>setAddedLines(cur=>[...cur,{id:`add-${Date.now()}-${Math.random().toString(36).slice(2,6)}`,productId:'',qty:'1',unitPrice:'',notes:''}]);
  const removeAddedProduct=(id:string)=>setAddedLines(cur=>cur.filter(a=>a.id!==id));
  const changeAdded=(id:string,key:'productId'|'qty'|'unitPrice'|'notes',value:string)=>setAddedLines(cur=>cur.map(a=>a.id===id?{...a,[key]:value}:a));
  const submit=async(e:FormEvent<HTMLFormElement>)=>{
    e.preventDefault();
    if(mode==='edit'&&addedLines.some(a=>!a.productId))return;
    const payload=mode==='delete'?{orderIds:activeLines.map(o=>o.orderId),reason}:{
      batchId:first.batchId||first.orderId,
      deliveryLocationId:first.deliveryLocationId,
      vendorId:vendor,
      date,
      reason,
      lines:edits.map(ed=>{
        const o=activeLines.find(x=>x.orderId===ed.orderId)!;
        return {
          orderId:ed.orderId,
          qty:Number(ed.qty),
          unitPrice:ed.unitPrice,
          notes:ed.notes,
          removed:ed.removed,
          expected:{qty:o.qty,vendorId:o.vendorId,date:o.date,notes:o.notes||'',unitPrice:o.unitPrice??null},
        };
      }),
      addedLines:addedLines.map(a=>({
        productId:a.productId,
        qty:Number(a.qty),
        unitPrice:a.unitPrice===''?'':Number(a.unitPrice),
        notes:a.notes,
      })),
    };
    if(await onSubmit(mode==='delete'?'order.delete':'order.edit',payload))setMode(null);
  };
  return <div className="border-t px-4 py-2 sm:px-5"><Icons name={`purchase ${first.orderId}`} busy={busy} deleteDisabled={anyReceived} onEdit={()=>open('edit')} onDelete={()=>open('delete')} activeMode={mode}/>{mode&&<form onSubmit={submit} className="my-3 rounded-xl border bg-muted/30 p-4"><fieldset disabled={busy} className="grid gap-4 sm:grid-cols-2"><p className="text-sm font-semibold sm:col-span-2">{mode==='edit'?'Edit purchase order':'Delete purchase order'}</p>{mode==='delete'?<p className="text-sm sm:col-span-2">This will cancel all {activeLines.length} product lines on this purchase order and remove it from the active list. Its record stays available under Show cancelled purchases.</p>:<>
    <label className="grid gap-2 text-sm">Order date<TextInput required type="date" max={historyDay(new Date().toISOString())} value={date} onChange={e=>setDate(e.target.value)}/></label>
    <label className="grid gap-2 text-sm">Vendor<Select required disabled={anyReceived} value={vendor} onChange={e=>setVendor(e.target.value)}><option value="">Select vendor</option>{c.vendors.map(v=><option key={v.id} value={v.id}>{v.name}</option>)}</Select></label>
    <div className="space-y-3 sm:col-span-2">{edits.map(edit=>{
      const order=activeLines.find(o=>o.orderId===edit.orderId)!;
      if(edit.removed)return <div key={edit.orderId} className="flex items-center justify-between gap-2 rounded-lg border border-dashed bg-muted/40 p-3 text-sm"><p className="text-muted-foreground"><span className="line-through">{order.productName}</span> <span className="ml-2 text-xs font-medium text-danger">Removed</span></p><Button type="button" variant="outline" size="sm" onClick={()=>toggleRemove(edit.orderId,false)}>Undo</Button></div>;
      return <div key={edit.orderId} className="rounded-lg border bg-card p-3"><div className="mb-3 flex items-center justify-between gap-2"><div><p className="text-sm font-medium">{order.productName}</p><p className="text-xs text-muted-foreground">{order.orderId} · Already received: {order.received} {order.uom}</p></div><Button type="button" variant="ghost" size="icon" className="size-8 text-danger shrink-0" disabled={order.received>0} onClick={()=>toggleRemove(edit.orderId,true)} title={order.received>0?'Delete the receipts first':`Remove ${order.productName}`} aria-label={`Remove ${order.productName}`}><Trash2 className="size-4"/></Button></div><div className="grid gap-3 sm:grid-cols-3"><label className="grid gap-2 text-sm">Ordered ({order.uom})<TextInput required type="number" min={Math.max(order.received,order.uom==='PCS'?1:0.001)} step={order.uom==='PCS'?1:'any'} value={edit.qty} onChange={e=>change(edit.orderId,'qty',e.target.value)}/></label><label className="grid gap-2 text-sm">Unit price (₹)<TextInput type="number" min="0" step="0.01" value={edit.unitPrice} onChange={e=>change(edit.orderId,'unitPrice',e.target.value)}/></label><label className="grid gap-2 text-sm">Note<TextInput value={edit.notes} onChange={e=>change(edit.orderId,'notes',e.target.value)}/></label></div></div>;
    })}
    {addedLines.map(add=>{
      const prod=c.products.find(p=>p.id===add.productId);
      const uom=prod?(prod.purchaseUom||prod.uom||'PCS'):'Unit';
      const vendorProducts=vendor?c.products.filter(p=>p.vendorId===vendor):[];
      const otherProducts=vendor?c.products.filter(p=>p.vendorId!==vendor):c.products;
      return <div key={add.id} className="rounded-lg border border-dashed border-primary/50 bg-card p-3"><div className="mb-3 flex items-start justify-between gap-2"><label className="grid flex-1 gap-1 text-sm font-medium"><span className="text-xs text-muted-foreground">Product to add</span><Select required value={add.productId} onChange={e=>changeAdded(add.id,'productId',e.target.value)}><option value="">Select product to add</option>{vendorProducts.length>0&&<optgroup label={`${c.vendors.find(v=>v.id===vendor)?.name||'Vendor'} products`}>{vendorProducts.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</optgroup>}<optgroup label={vendorProducts.length>0?'Other products':'All products'}>{otherProducts.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</optgroup></Select></label><Button type="button" variant="ghost" size="icon" className="size-9 text-danger mt-5" onClick={()=>removeAddedProduct(add.id)} title="Remove added product" aria-label="Remove added product"><Trash2 className="size-4"/></Button></div><div className="grid gap-3 sm:grid-cols-3"><label className="grid gap-2 text-sm">Ordered ({uom})<TextInput required type="number" min={uom==='PCS'?1:0.001} step={uom==='PCS'?1:'any'} value={add.qty} onChange={e=>changeAdded(add.id,'qty',e.target.value)}/></label><label className="grid gap-2 text-sm">Unit price (₹)<TextInput type="number" min="0" step="0.01" value={add.unitPrice} placeholder="0.00" onChange={e=>changeAdded(add.id,'unitPrice',e.target.value)}/></label><label className="grid gap-2 text-sm">Note<TextInput value={add.notes} onChange={e=>changeAdded(add.id,'notes',e.target.value)}/></label></div></div>;
    })}
    <div className="flex flex-wrap items-center justify-between gap-2 pt-1"><p className="text-xs text-muted-foreground">Edit quantities, prices or remove unreceived products. Cancelled orders remain under Show cancelled purchases.</p><Button type="button" variant="outline" size="sm" onClick={addProduct}>+ Add product</Button></div></div></>}<Reason value={reason} onChange={setReason}/><Actions deleting={mode==='delete'} busy={busy} onCancel={()=>setMode(null)}/></fieldset></form>}</div>;
}

export function ReceiptEntryActions({lines,catalogue:c,busy,onSubmit}:{lines:MovementHistory[];catalogue:Catalogue;busy:boolean;onSubmit:EntrySubmit}) {
  const first=lines[0];
  const [mode,setMode]=useState<'edit'|'delete'|null>(null),[reason,setReason]=useState(''),[date,setDate]=useState(historyDay(first.date)),[vendor,setVendor]=useState(first.vendorId||''),[invoice,setInvoice]=useState(first.invoiceNo||''),[notes,setNotes]=useState('');
  const initial=()=>lines.map(l=>({txnId:l.txnId,qty:String(l.qty),amount:l.amount==null?'':String(l.amount),gstAmount:l.gstAmount==null?'':String(l.gstAmount)}));
  const [edits,setEdits]=useState(initial);
  const [addedLines,setAddedLines]=useState<Array<{id:string;productId:string;qty:string;amount:string;gstAmount:string}>>([]);
  if(first.status==='VOID')return null;
  const open=(next:'edit'|'delete')=>{setMode(next);setReason('');setEdits(initial());setAddedLines([]);setDate(historyDay(first.date));setVendor(first.vendorId||'');setInvoice(first.invoiceNo||'');setNotes('');};
  const addProduct=()=>setAddedLines(cur=>[...cur,{id:`add-${Date.now()}-${Math.random().toString(36).slice(2,6)}`,productId:'',qty:'1',amount:'',gstAmount:''}]);
  const removeAddedProduct=(id:string)=>setAddedLines(cur=>cur.filter(a=>a.id!==id));
  const changeAdded=(id:string,key:'productId'|'qty'|'amount'|'gstAmount',value:string)=>setAddedLines(cur=>cur.map(a=>a.id===id?{...a,[key]:value}:a));
  const submit=async(e:FormEvent<HTMLFormElement>)=>{
    e.preventDefault();
    if(mode==='edit'&&addedLines.some(a=>!a.productId))return;
    const payload=mode==='delete'?{txnIds:lines.map(l=>l.txnId),reason}:{
      txnIds:lines.map(l=>l.txnId),reason,date,vendorId:vendor,invoiceNo:invoice,notes,
      lines:edits.map(l=>({...l,qty:Number(l.qty)})),
      addedLines:addedLines.map(a=>({productId:a.productId,qty:Number(a.qty),amount:a.amount===''?undefined:Number(a.amount),gstAmount:a.gstAmount===''?undefined:Number(a.gstAmount)})),
    };
    if(await onSubmit(mode==='delete'?'receipt.delete':'receipt.edit',payload))setMode(null);
  };
  const change=(id:string,key:'qty'|'amount'|'gstAmount',value:string)=>setEdits(rows=>rows.map(row=>row.txnId===id?{...row,[key]:value}:row));
  return <div className="border-t px-4 py-2 sm:px-5"><Icons name={`receipt ${first.invoiceNo||first.receiptId||first.txnId}`} busy={busy} onEdit={()=>open('edit')} onDelete={()=>open('delete')}/>{mode&&<form onSubmit={submit} className="my-3 rounded-xl border bg-muted/30 p-4"><fieldset disabled={busy} className="grid gap-4 sm:grid-cols-2"><p className="text-sm font-semibold sm:col-span-2">{mode==='edit'?'Edit received invoice':'Delete received invoice'}</p>{mode==='delete'?<p className="text-sm sm:col-span-2">This will void all {lines.length} product lines on this invoice, reduce stock and reopen their outstanding purchase quantities. If stock has been issued or reserved, deletion may be blocked.</p>:<>
    <label className="grid gap-2 text-sm">Invoice number<TextInput value={invoice} onChange={e=>setInvoice(e.target.value)}/></label><label className="grid gap-2 text-sm">Receipt date<TextInput required type="date" max={historyDay(new Date().toISOString())} value={date} onChange={e=>setDate(e.target.value)}/></label><label className="grid gap-2 text-sm sm:col-span-2">Vendor<Select required value={vendor} onChange={e=>setVendor(e.target.value)}><option value="">Select vendor</option>{c.vendors.map(v=><option key={v.id} value={v.id}>{v.name}</option>)}</Select></label>
    <div className="space-y-3 sm:col-span-2">{edits.map(edit=>{
      const line=lines.find(l=>l.txnId===edit.txnId)!;
      const prodName=c.products.find(p=>p.id===line.productId)?.name||line.productId;
      const isRemoved=edit.qty==='0';
      if(isRemoved)return <div key={edit.txnId} className="flex items-center justify-between gap-2 rounded-lg border border-dashed bg-muted/40 p-3 text-sm"><p className="text-muted-foreground"><span className="line-through">{prodName}</span> <span className="ml-2 text-xs font-medium text-danger">Removed</span></p><Button type="button" variant="outline" size="sm" onClick={()=>change(edit.txnId,'qty',String(line.qty))}>Undo</Button></div>;
      return <div key={edit.txnId} className="rounded-lg border bg-card p-3"><div className="mb-3 flex items-center justify-between gap-2"><p className="text-sm font-medium">{prodName}</p><Button type="button" variant="ghost" size="icon" className="size-8 text-danger shrink-0" onClick={()=>change(edit.txnId,'qty','0')} title={`Remove ${prodName}`} aria-label={`Remove ${prodName}`}><Trash2 className="size-4"/></Button></div><div className="grid gap-3 sm:grid-cols-3"><label className="grid gap-2 text-sm">Received ({line.uom})<TextInput required type="number" min="0" step={line.uom==='PCS'?1:'any'} value={edit.qty} onChange={e=>change(edit.txnId,'qty',e.target.value)}/></label><label className="grid gap-2 text-sm">Line amount (₹)<TextInput type="number" min="0" step="0.01" value={edit.amount} onChange={e=>change(edit.txnId,'amount',e.target.value)}/></label><label className="grid gap-2 text-sm">GST amount (₹)<TextInput type="number" min="0" step="0.01" value={edit.gstAmount} onChange={e=>change(edit.txnId,'gstAmount',e.target.value)}/></label></div></div>;
    })}
    {addedLines.map(add=>{
      const prod=c.products.find(p=>p.id===add.productId);
      const uom=prod?(prod.purchaseUom||prod.uom||'PCS'):'Unit';
      const vendorProducts=vendor?c.products.filter(p=>p.vendorId===vendor):[];
      const otherProducts=vendor?c.products.filter(p=>p.vendorId!==vendor):c.products;
      return <div key={add.id} className="rounded-lg border border-dashed border-primary/50 bg-card p-3"><div className="mb-3 flex items-start justify-between gap-2"><label className="grid flex-1 gap-1 text-sm font-medium"><span className="text-xs text-muted-foreground">Product to add</span><Select required value={add.productId} onChange={e=>changeAdded(add.id,'productId',e.target.value)}><option value="">Select product to add</option>{vendorProducts.length>0&&<optgroup label={`${c.vendors.find(v=>v.id===vendor)?.name||'Vendor'} products`}>{vendorProducts.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</optgroup>}<optgroup label={vendorProducts.length>0?'Other products':'All products'}>{otherProducts.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</optgroup></Select></label><Button type="button" variant="ghost" size="icon" className="size-9 text-danger mt-5" onClick={()=>removeAddedProduct(add.id)} title="Remove added product" aria-label="Remove added product"><Trash2 className="size-4"/></Button></div><div className="grid gap-3 sm:grid-cols-3"><label className="grid gap-2 text-sm">Received ({uom})<TextInput required type="number" min={uom==='PCS'?1:0.001} step={uom==='PCS'?1:'any'} value={add.qty} onChange={e=>changeAdded(add.id,'qty',e.target.value)}/></label><label className="grid gap-2 text-sm">Line amount (₹)<TextInput type="number" min="0" step="0.01" value={add.amount} placeholder="0.00" onChange={e=>changeAdded(add.id,'amount',e.target.value)}/></label><label className="grid gap-2 text-sm">GST amount (₹)<TextInput type="number" min="0" step="0.01" value={add.gstAmount} placeholder="0.00" onChange={e=>changeAdded(add.id,'gstAmount',e.target.value)}/></label></div></div>;
    })}
    <div className="flex flex-wrap items-center justify-between gap-2 pt-1"><p className="text-xs text-muted-foreground">Enter the line amount before GST. Set quantity to 0 to remove a missing product. The original invoice remains available as a voided record.</p><Button type="button" variant="outline" size="sm" onClick={addProduct}>+ Add product</Button></div></div><label className="grid gap-2 text-sm sm:col-span-2">Updated notes<TextInput value={notes} onChange={e=>setNotes(e.target.value)}/></label></>}<Reason value={reason} onChange={setReason}/><Actions deleting={mode==='delete'} busy={busy} onCancel={()=>setMode(null)}/></fieldset></form>}</div>;
}
