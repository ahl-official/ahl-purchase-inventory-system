/**
 * Direct Google Sheets integration for the "Retail & Sale FMS" tracker -- a
 * SEPARATE spreadsheet (GOOGLE_FMS_SHEET_ID) from the main AHL Flow sheet, with
 * its own service-account auth. This is the external "Inventory_FMS" sheet used
 * for salon handover/billing reconciliation (toppers, strands, wigs): product
 * handed to a technician -> applied to a client -> bill tallied (with a proof
 * photo) -> investigated if short -> excess returned to inventory -> closed.
 *
 * Columns K, M, O, R, S, T, X, Y, Z, AA ("Handover Timestamp", "Applied
 * Timestamp", "Bill Tally", "Bill Proof Status", "Bill Tally Timestamp",
 * "Investigation Needed?", "Investigation/Return Timestamp", "Qty
 * Outstanding", "FINAL STATUS", "Closed Timestamp") are LIVE FORMULAS already
 * built into that sheet -- this file only ever writes the raw input columns
 * (Handover ID..Handover Check, Applied to Client?, Qty on Bill, Bill No./Proof
 * Link, Bill Proof Photo, Investigation Status, Investigation Notes, Qty
 * Returned to Inventory) with a targeted per-cell write, NEVER a full-row
 * overwrite, so those formulas are never clobbered. The sheet is pre-filled
 * with one formula per row for rows 5-1004, so a new handover fills the next
 * BLANK existing row rather than appending a fresh one (which would have no
 * formulas at all).
 *
 * SERVER ONLY. GOOGLE_SERVICE_ACCOUNT_KEY must never reach the client.
 */
import { createSign, randomUUID } from "node:crypto";
import { loadContext, getUser, getProduct, appRole, isTruthy, serialToIso, actorLocation, computeBalanceFromRows, computePendingHandoverOutFromRows, type Ctx } from "./sheets-direct";
import { saveBillPhoto, type BillPhotoInput } from "./drive-write";
import { recordFmsRetailDeductionBatch } from "./sheets-write";

const FMS_TAB = "FMS Tracker";
const FMS_DATA_START_ROW = 5;
// The sheet used to carry live formulas (including several NOW()-based volatile timestamp
// formulas) pre-filled across 1,000 rows, so Google Sheets had to recalculate roughly 10,000
// formula cells on every single edit -- real overhead on every fms.create, even though only a
// handful of rows were ever actually used. Rows beyond this cap have had their formulas cleared
// to stop that. Raised from 154 to 500 (Dec 2026) once the original 150 rows filled up in
// production ("No free row left in the FMS tracker"); rows 501-1004 stay cleared so recalc cost
// doesn't creep back up to the original full-sheet level.
const FMS_DATA_END_ROW = 500;
const FMS_ROLES = ["PurchaseCoordinator", "ProductDistributor", "Admin"];
/** The Technician dropdown's validation range (Lists!$A$2:$A$TECHNICIAN_LIST_BOUND) is sized once,
 * generously, so a growing technician roster never needs the validation rule touched again --
 * only the cell contents (see syncFmsTechnicianList) change as PEOPLE changes. */
const TECHNICIAN_LIST_BOUND = 200;

function requireFmsEnv(name: "GOOGLE_SERVICE_ACCOUNT_KEY" | "GOOGLE_FMS_SHEET_ID"): string {
  const v = process.env[name];
  if (!v) throw new Error(`FMS_UNAVAILABLE: Missing ${name}.`);
  return v;
}

function colLetter(n: number): string {
  let s = "";
  while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

const IST_OFFSET_MS = 330 * 60 * 1000;
function dateToSerial(date: Date): number {
  return (date.getTime() + IST_OFFSET_MS) / 86400000 + 25569;
}
function resolveTxnDate(data: Record<string, unknown>): Date {
  if (!data.date) return new Date();
  const d = new Date(`${data.date}T12:00:00+05:30`);
  return isNaN(d.getTime()) ? new Date() : d;
}

// ---------------------------------------------------------------- auth (own cache, separate spreadsheet)

let cachedFmsToken: { token: string; exp: number } | null = null;

async function getFmsToken(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  if (cachedFmsToken && cachedFmsToken.exp > now + 60) return cachedFmsToken.token;

  const key = JSON.parse(Buffer.from(requireFmsEnv("GOOGLE_SERVICE_ACCOUNT_KEY"), "base64").toString("utf8"));
  const b64url = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const unsigned = `${b64url({ alg: "RS256", typ: "JWT" })}.${b64url({
    iss: key.client_email, scope: "https://www.googleapis.com/auth/spreadsheets",
    aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3000,
  })}`;
  const sig = createSign("RSA-SHA256").update(unsigned).sign(key.private_key, "base64url");

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${sig}` }),
  });
  const json = await res.json();
  if (!json.access_token) throw new Error("FMS_AUTH_FAILED: Service account auth failed for the FMS sheet.");
  cachedFmsToken = { token: json.access_token, exp: now + (Number(json.expires_in) || 3000) };
  return cachedFmsToken.token;
}

async function fmsFetch(token: string, path: string, init?: RequestInit) {
  const sheetId = requireFmsEnv("GOOGLE_FMS_SHEET_ID");
  const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(init?.headers || {}) },
    cache: "no-store",
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`FMS_SHEETS_API_ERROR: ${json.error?.message || res.status}`);
  return json;
}

// ---------------------------------------------------------------- row I/O

type FmsCell = string | number;
interface FmsRow { rowNumber: number; data: Record<string, FmsCell>; }

async function readHeaders(token: string): Promise<string[]> {
  const json = await fmsFetch(token, `/values/${encodeURIComponent(FMS_TAB)}!A4:AI4?valueRenderOption=UNFORMATTED_VALUE`);
  return ((json.values?.[0] as unknown[]) || []).map((h) => String(h ?? "").trim());
}

async function readRows(token: string, headers: string[]): Promise<FmsRow[]> {
  const json = await fmsFetch(token, `/values/${encodeURIComponent(FMS_TAB)}!A${FMS_DATA_START_ROW}:AI${FMS_DATA_END_ROW}?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=SERIAL_NUMBER`);
  const values: unknown[][] = json.values || [];
  return values.map((r, i) => {
    const data: Record<string, FmsCell> = {};
    headers.forEach((h, ci) => { if (h) data[h] = ((r as unknown[])[ci] as FmsCell) ?? ""; });
    return { rowNumber: FMS_DATA_START_ROW + i, data };
  });
}

function colFor(headers: string[], name: string): string {
  const idx = headers.indexOf(name);
  if (idx < 0) throw new Error(`FMS_SCHEMA_ERROR: FMS Tracker has no column '${name}'.`);
  return colLetter(idx + 1);
}

/**
 * The Sheets API trims trailing fully-blank rows off the end of a values.get response -- a
 * sheet pre-filled with ~1000 formula rows but only a handful of real handovers comes back as
 * just those handful of rows, not 1000. So an empty Handover ID inside the returned rows means
 * a genuine gap (rare), but otherwise the next free row is simply right after the last one
 * returned, not "nowhere" just because the array is short.
 */
function findEmptyRows(rows: FmsRow[], count: number): number[] {
  const occupiedRowNumbers = new Set(
    rows
      .filter((r) => String(r.data["Handover ID"] || "").trim().length > 0)
      .map((r) => r.rowNumber)
  );
  const result: number[] = [];
  let candidate = FMS_DATA_START_ROW;
  while (result.length < count) {
    if (candidate > FMS_DATA_END_ROW) {
      throw new Error("FMS_FULL: No free row left in the FMS tracker. Ask an admin to extend it.");
    }
    if (!occupiedRowNumbers.has(candidate)) {
      result.push(candidate);
      occupiedRowNumbers.add(candidate);
    }
    candidate++;
  }
  return result;
}

function findRowByHandoverId(rows: FmsRow[], handoverId: string): FmsRow {
  const target = String(handoverId).trim().toLowerCase();
  const row = rows.find((r) => String(r.data["Handover ID"] || "").trim().toLowerCase() === target);
  if (!row) throw new Error("NOT_FOUND: Handover not found.");
  return row;
}

/** Targeted per-cell writes across one or more rows -- never a full-row overwrite, so the sheet's own formula cells are never touched. */
async function writeBatchCells(token: string, headers: string[], writes: Array<{ rowNumber: number; values: Record<string, unknown> }>): Promise<void> {
  const data = writes.flatMap(({ rowNumber, values }) =>
    Object.entries(values).map(([column, value]) => ({
      range: `${FMS_TAB}!${colFor(headers, column)}${rowNumber}`,
      values: [[value]],
    }))
  );
  if (!data.length) return;
  await fmsFetch(token, "/values:batchUpdate", { method: "POST", body: JSON.stringify({ valueInputOption: "RAW", data }) });
}

async function writeCells(token: string, headers: string[], rowNumber: number, values: Record<string, unknown>): Promise<void> {
  return writeBatchCells(token, headers, [{ rowNumber, values }]);
}

// ---------------------------------------------------------------- shape returned to the UI

export interface FmsHandover {
  handoverId: string; date: string; category: string; investmentLevel: string; skuCode: string; productName: string; qrCode: string; qtyGiven: number;
  technician: string; clientName: string; service: string; handoverCheck: string; handoverTimestamp: string;
  appliedToClient: string; appliedTimestamp: string; qtyOnBill: number | null; billTally: string;
  billNo: string; billProofPhoto: string; billProofStatus: string; billTallyTimestamp: string;
  investigationNeeded: string; investigationStatus: string; investigationNotes: string;
  qtyReturned: number | null; investigationReturnTimestamp: string; qtyOutstanding: number | null;
  finalStatus: string; closedTimestamp: string;
  type: string; brandNew: string; referenceNumber: string; length: string; size: string;
}

function mapRow(row: FmsRow): FmsHandover {
  const d = row.data;
  const num = (v: FmsCell) => (v === "" || v == null ? null : Number(v));
  let finalStatus = String(d["FINAL STATUS"] || "");
  if (!finalStatus) {
    const check = String(d["Handover Check"] || "");
    const applied = String(d["Applied to Client?"] || "");
    const billNo = String(d["Bill No. / Proof Link"] || "");
    if (!check || check !== "Handover OK") {
      finalStatus = "Blocked - Incomplete Details";
    } else if (!applied) {
      finalStatus = "Open - Awaiting Applied Confirmation";
    } else if (applied === "No") {
      finalStatus = "Open - Investigation Pending";
    } else if (!billNo) {
      finalStatus = "Open - Bill Tally Pending";
    } else {
      finalStatus = "Closed - Billed (Out of Company Inventory)";
    }
  }

  return {
    handoverId: String(d["Handover ID"] || ""), date: serialToIso(d["Date"]), category: String(d["Category"] || ""),
    investmentLevel: String(d["Investment Level"] || ""), skuCode: String(d["SKU Code"] || ""), productName: String(d["Product Name"] || ""),
    qrCode: String(d["QR"] || ""),
    qtyGiven: Number(d["Qty Given"]) || 0, technician: String(d["Technician"] || ""), clientName: String(d["Client Name"] || ""),
    service: String(d["Service"] || ""), handoverCheck: String(d["Handover Check"] || ""), handoverTimestamp: serialToIso(d["Handover Timestamp"]),
    appliedToClient: String(d["Applied to Client?"] || ""), appliedTimestamp: serialToIso(d["Applied Timestamp"]),
    qtyOnBill: num(d["Qty on Bill"]), billTally: String(d["Bill Tally"] || ""), billNo: String(d["Bill No. / Proof Link"] || ""),
    billProofPhoto: String(d["Bill Proof Photo"] || ""), billProofStatus: String(d["Bill Proof Status"] || ""),
    billTallyTimestamp: serialToIso(d["Bill Tally Timestamp"]), investigationNeeded: String(d["Investigation Needed?"] || ""),
    investigationStatus: String(d["Investigation Status"] || ""), investigationNotes: String(d["Investigation Notes (who took it / where)"] || ""),
    qtyReturned: num(d["Qty Returned to Inventory"]), investigationReturnTimestamp: serialToIso(d["Investigation/Return Timestamp"]),
    qtyOutstanding: num(d["Qty Outstanding"]), finalStatus, closedTimestamp: serialToIso(d["Closed Timestamp"]),
    type: String(d["Type"] || "Retail"), brandNew: String(d["Brand New"] || ""), referenceNumber: String(d["Reference Number"] || ""),
    length: String(d["Length"] || ""), size: String(d["Size"] || ""),
  };
}

// ---------------------------------------------------------------- handlers

interface FmsLineInput {
  productId: string;
  productName: string;
  qtyGiven: number;
  /** True only when this line's product was picked by scanning its QR label, not from the
   * dropdown -- that's what gates writing the product's QR link into the tracker row below,
   * so the "QR" column records proof of an actual scan, not just that the product has one. */
  scanned?: boolean;
}

async function handleFmsCreate(token: string, headers: string[], rows: FmsRow[], actor: string, ctx: Ctx, data: Record<string, unknown>) {
  const technician = String(data.technician || "").trim();
  const clientName = String(data.clientName || "").trim();
  if (!technician) throw new Error("VALIDATION: Select a technician.");
  if (!clientName) throw new Error("VALIDATION: Record who this was handed over for.");

  const rawLines = Array.isArray(data.lines) && data.lines.length > 0
    ? (data.lines as FmsLineInput[])
    : [{
        productId: String(data.productId || "").trim(),
        productName: String(data.productName || "").trim(),
        qtyGiven: Number(data.qtyGiven),
      }];

  if (!rawLines.length) throw new Error("VALIDATION: Add at least one product.");

  for (const l of rawLines) {
    if (!l.productId || String(l.productName || "").trim().length < 2) throw new Error("VALIDATION: Select a valid product.");
    if (!isFinite(Number(l.qtyGiven)) || Number(l.qtyGiven) <= 0) throw new Error("VALIDATION: Quantity must be greater than zero for all products.");
  }

  const locationId = actorLocation(ctx, actor);

  // Validate product catalogue existence and pre-check aggregated stock BEFORE any ledger or sheet writes
  const requiredBaseByProduct: Record<string, { name: string; uom: string; conv: number; qtyPurchase: number; qtyBase: number }> = {};
  for (const line of rawLines) {
    const pId = String(line.productId).trim();
    const product = getProduct(ctx, pId);
    if (!product) throw new Error(`UNKNOWN_PRODUCT: Product ${pId} is not in PRODUCTS catalogue.`);
    const conv = Number(product.ConvFactor) || 1;
    const qtyPurchase = Number(line.qtyGiven);
    const qtyBase = qtyPurchase * conv;
    if (!requiredBaseByProduct[pId]) {
      requiredBaseByProduct[pId] = {
        name: String(product.Name || line.productName),
        uom: String(product.PurchaseUOM || product.IssueUOM || "PCS"),
        conv,
        qtyPurchase: 0,
        qtyBase: 0,
      };
    }
    requiredBaseByProduct[pId].qtyPurchase += qtyPurchase;
    requiredBaseByProduct[pId].qtyBase += qtyBase;
  }

  for (const [pId, req] of Object.entries(requiredBaseByProduct)) {
    const bal = computeBalanceFromRows(ctx.ledger, pId, locationId) - computePendingHandoverOutFromRows(ctx.ledger, pId, locationId);
    if (req.qtyBase > bal) {
      const availPurchase = bal / req.conv;
      throw new Error(`INSUFFICIENT_STOCK: Only ${availPurchase} ${req.uom} of "${req.name}" on hand at ${locationId}, tried to give ${req.qtyPurchase} ${req.uom}.`);
    }
  }

  // Allocate distinct empty rows for each line
  const allocatedRows = findEmptyRows(rows, rawLines.length);
  const created: { handoverId: string; rowNumber: number; newBalance: number }[] = [];
  const fmsWrites: Array<{ rowNumber: number; values: Record<string, unknown> }> = [];
  const serialDate = dateToSerial(resolveTxnDate(data));
  const category = String(data.category || "").trim();
  const service = String(data.service || "").trim();

  // Build every line's identity (handoverId, display fields) before the single batched
  // deduction call below -- recordFmsRetailDeductionBatch writes all lines' ledger rows in
  // one values:append (one sort) and fires every audit write in parallel, instead of the
  // per-line sequential appendRow+auditWrite that used to pay for a full LEDGER resort per
  // product and could run the whole request past Vercel's function timeout on a big handover.
  const lineMeta = rawLines.map((line) => {
    const productId = String(line.productId).trim();
    const productName = String(line.productName).trim();
    const qtyGiven = Number(line.qtyGiven);
    const product = getProduct(ctx, productId)!;
    const type = product.ProductType === "Sell" ? "Sell" : "Retail";
    return {
      productId, productName, qtyGiven, product, type,
      skuCode: String(product["SKU"] || "").trim(),
      qrCode: line.scanned ? String(product["QR Code"] || "").trim() : "",
      handoverId: `FMS-${randomUUID().slice(0, 8).toUpperCase()}`,
    };
  });

  const deductions = await recordFmsRetailDeductionBatch(
    actor,
    ctx,
    lineMeta.map((m) => ({
      productId: m.productId,
      qty: m.qtyGiven,
      notes: `FMS handover for ${clientName}`,
      handoverId: m.handoverId,
      date: data.date as string | undefined,
    }))
  );

  for (let i = 0; i < rawLines.length; i++) {
    const rowNumber = allocatedRows[i];
    const m = lineMeta[i];
    const product = m.product;
    const brandNew = String(product["Brand New"] || "").trim();
    const referenceNumber = String(product["Reference Number"] || "").trim();
    const length = String(product["Length"] || "").trim();
    const size = String(product["Size"] || "").trim();

    fmsWrites.push({
      rowNumber,
      values: {
        "Handover ID": m.handoverId, Date: serialDate, Category: category,
        "Investment Level": "", "SKU Code": m.skuCode, "Product Name": m.productName, "QR": m.qrCode, "Qty Given": m.qtyGiven,
        Technician: technician, "Client Name": clientName, Service: service, Type: m.type,
        ...(m.type === "Sell" ? { "Brand New": brandNew, "Reference Number": referenceNumber, Length: length, Size: size } : {}),
        "Handover Check": "Handover OK",
      },
    });

    created.push({ handoverId: m.handoverId, rowNumber, newBalance: deductions[i].newBalance });
  }

  // Write all FMS tracker rows in a single atomic batchUpdate call
  await writeBatchCells(token, headers, fmsWrites);

  return { success: true, count: created.length, created, handoverId: created[0]?.handoverId };
}

async function handleFmsApplied(token: string, headers: string[], rows: FmsRow[], data: Record<string, unknown>) {
  const applied = String(data.applied || "");
  if (!["Yes", "No"].includes(applied)) throw new Error("VALIDATION: Choose Yes or No.");

  const rawIds = Array.isArray(data.handoverIds) && data.handoverIds.length > 0
    ? (data.handoverIds as string[])
    : [String(data.handoverId || "")];
  const handoverIds = rawIds.map((id) => String(id || "").trim()).filter(Boolean);
  if (!handoverIds.length) throw new Error("VALIDATION: Select at least one handover.");

  const writes = handoverIds.map((id) => ({
    rowNumber: findRowByHandoverId(rows, id).rowNumber,
    values: { "Applied to Client?": applied },
  }));
  await writeBatchCells(token, headers, writes);
  return { success: true, count: handoverIds.length, handoverId: handoverIds[0] };
}

async function handleFmsBillTally(token: string, headers: string[], rows: FmsRow[], actor: string, data: Record<string, unknown>) {
  interface TallyItem {
    handoverId: string;
    qtyOnBill: number;
  }

  const items: TallyItem[] = Array.isArray(data.items) && data.items.length > 0
    ? (data.items as TallyItem[])
    : [{
        handoverId: String(data.handoverId || ""),
        qtyOnBill: Number(data.qtyOnBill),
      }];

  if (!items.length) throw new Error("VALIDATION: No items specified for bill tally.");

  const photo = data.photo as BillPhotoInput | undefined;
  if (!photo?.base64) throw new Error("VALIDATION: Attach a photo of the bill proof.");

  // Validate all items and resolve all rows BEFORE uploading to Drive
  const resolved = items.map((item) => {
    const qtyOnBill = Number(item.qtyOnBill);
    if (!isFinite(qtyOnBill) || qtyOnBill < 0) throw new Error("VALIDATION: Enter the quantity actually billed.");
    const row = findRowByHandoverId(rows, String(item.handoverId || ""));
    return { rowNumber: row.rowNumber, handoverId: String(row.data["Handover ID"]), qtyOnBill };
  });

  // Save the bill proof photo once to Google Drive
  const saved = await saveBillPhoto(photo, { kind: "FMS_PROOF", txnId: resolved[0].handoverId, actor }, false);
  const billNo = String(data.billNo || "").trim();

  await writeBatchCells(
    token,
    headers,
    resolved.map((r) => ({
      rowNumber: r.rowNumber,
      values: {
        "Qty on Bill": r.qtyOnBill,
        "Bill No. / Proof Link": billNo,
        "Bill Proof Photo": saved.url,
      },
    }))
  );

  return { success: true, count: resolved.length, photoUrl: saved.url, handoverId: resolved[0].handoverId };
}

async function handleFmsInvestigate(token: string, headers: string[], rows: FmsRow[], data: Record<string, unknown>) {
  const status = String(data.status || "");
  if (!["In Progress", "Found", "Not Found"].includes(status)) throw new Error("VALIDATION: Choose an investigation status.");
  const row = findRowByHandoverId(rows, String(data.handoverId || ""));
  await writeCells(token, headers, row.rowNumber, { "Investigation Status": status, "Investigation Notes (who took it / where)": String(data.notes || "").trim() });
  return { handoverId: row.data["Handover ID"] };
}

async function handleFmsReturn(token: string, headers: string[], rows: FmsRow[], data: Record<string, unknown>) {
  const row = findRowByHandoverId(rows, String(data.handoverId || ""));
  const qtyReturned = Number(data.qtyReturned);
  if (!isFinite(qtyReturned) || qtyReturned < 0) throw new Error("VALIDATION: Enter the quantity returned.");
  await writeCells(token, headers, row.rowNumber, { "Qty Returned to Inventory": qtyReturned });
  return { handoverId: row.data["Handover ID"] };
}

/**
 * Keeps the FMS sheet's Technician dropdown (the "Lists" tab, referenced by the Technician
 * column's data validation) in step with the app's own PEOPLE tab -- the two used to drift
 * apart since the sheet had its own separately-edited placeholder names. Safe to call every
 * time: it's a plain-text helper tab, not part of the formula-sensitive FMS Tracker grid, so
 * overwriting it has no effect on any row's timestamps or status formulas.
 */
async function syncFmsTechnicianList(token: string, ctx: Ctx): Promise<void> {
  const technicians = ctx.people.filter((p) => String(p.Role).trim() === "Technician" && isTruthy(p.Active)).map((p) => String(p.Name));
  const values: unknown[][] = [["Technicians (synced from the app PEOPLE sheet)"], ...technicians.map((t) => [t])];
  while (values.length < TECHNICIAN_LIST_BOUND) values.push([""]);
  await fmsFetch(token, `/values/Lists!A1:A${TECHNICIAN_LIST_BOUND}?valueInputOption=RAW`, { method: "PUT", body: JSON.stringify({ values }) });

  const meta = await fmsFetch(token, "?fields=sheets.properties");
  const gid = (meta.sheets as { properties: { title: string; sheetId: number } }[]).find((s) => s.properties.title === FMS_TAB)?.properties.sheetId;
  if (gid == null) return;
  await fmsFetch(token, ":batchUpdate", {
    method: "POST",
    body: JSON.stringify({
      requests: [{
        setDataValidation: {
          range: { sheetId: gid, startRowIndex: FMS_DATA_START_ROW - 1, endRowIndex: FMS_DATA_END_ROW, startColumnIndex: 6, endColumnIndex: 7 },
          rule: { condition: { type: "ONE_OF_RANGE", values: [{ userEnteredValue: `=Lists!$A$2:$A$${TECHNICIAN_LIST_BOUND}` }] }, strict: true, showCustomUi: true },
        },
      }],
    }),
  });
}

// ---------------------------------------------------------------- entry points

export const DIRECT_FMS_READ_ACTIONS = ["fms.list"] as const;
export type DirectFmsReadAction = (typeof DIRECT_FMS_READ_ACTIONS)[number];
export const DIRECT_FMS_WRITE_ACTIONS = ["fms.create", "fms.applied", "fms.billTally", "fms.investigate", "fms.return"] as const;
export type DirectFmsWriteAction = (typeof DIRECT_FMS_WRITE_ACTIONS)[number];

/** FMS has no PEOPLE/role concept of its own -- role comes from the main sheet's PEOPLE tab, same as every other action. */
async function requireFmsUser(actor: string): Promise<Ctx> {
  const ctx = await loadContext();
  const user = getUser(ctx, actor);
  if (!user || !isTruthy(user.Active)) throw new Error("FORBIDDEN: Your account could not be found or is inactive.");
  if (!FMS_ROLES.includes(appRole(user.Role))) throw new Error("FORBIDDEN: This action is not available to your role.");
  return ctx;
}

export async function readFms(action: DirectFmsReadAction, actor: string): Promise<FmsHandover[]> {
  await requireFmsUser(actor);
  const token = await getFmsToken();
  void action;
  const headers = await readHeaders(token);
  const rows = await readRows(token, headers);
  return rows.filter((r) => String(r.data["Handover ID"] || "").trim()).map(mapRow).reverse();
}

export async function writeFms(action: DirectFmsWriteAction, actor: string, data: Record<string, unknown>): Promise<unknown> {
  const ctx = await requireFmsUser(actor);
  const token = await getFmsToken();
  // Keeping the sheet's Technician dropdown in sync is cosmetic housekeeping, not part of
  // recording this handover -- it must never make the actor wait on it, and a failure here
  // (e.g. a transient Sheets API hiccup) must never block or fail the real write.
  if (action === "fms.create") void syncFmsTechnicianList(token, ctx).catch((err) => console.error("syncFmsTechnicianList failed:", err));
  const headers = await readHeaders(token);
  const rows = await readRows(token, headers);
  switch (action) {
    case "fms.create": return handleFmsCreate(token, headers, rows, actor, ctx, data);
    case "fms.applied": return handleFmsApplied(token, headers, rows, data);
    case "fms.billTally": return handleFmsBillTally(token, headers, rows, actor, data);
    case "fms.investigate": return handleFmsInvestigate(token, headers, rows, data);
    case "fms.return": return handleFmsReturn(token, headers, rows, data);
  }
}
