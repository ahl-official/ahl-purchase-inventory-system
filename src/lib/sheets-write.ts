/**
 * Write path: service-account writes to Google Sheets, replacing the Apps Script web
 * app's mutation handlers one action at a time. Ported 1:1 from Code.gs / Db.gs /
 * Validation.gs / Operations.gs etc. -- same roles, same validation, same idempotency
 * contract, same AUDIT/OPERATIONS bookkeeping. Only the transport changes.
 *
 * Concurrency: Apps Script's write path ran inside a script-wide lock (LockService),
 * so two concurrent writers could never interleave. The Sheets API has no equivalent
 * primitive. This file is optimistic instead:
 *   - Appends are inherently race-safe -- Google serializes concurrent appends to the
 *     same sheet into separate rows, nothing is ever overwritten.
 *   - A targeted row update (updateRow) re-reads that exact row immediately before
 *     writing, narrowing the race window from "since the page loaded" to "within this
 *     one request" -- the closest a lock-free design gets to the old guarantee.
 *   - The OPERATIONS tab's idempotency check is itself the safety net for failures
 *     mid-write: if this path fails after marking an operation STARTED, a retry (even
 *     one that falls back to Apps Script, since both read the same sheet) correctly
 *     refuses with OUTCOME_UNKNOWN instead of writing the stock movement twice.
 *
 * Only action not yet ported here must throw DIRECT_WRITE_UNAVAILABLE before touching
 * OPERATIONS, so the caller can fall back to Apps Script. Once an operation has been
 * marked STARTED, every further failure is a real answer, not a reason to retry blindly.
 *
 * SERVER ONLY. GOOGLE_SERVICE_ACCOUNT_KEY must never reach the client.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createSign, randomUUID } from "node:crypto";
import {
  requireEnv, loadContext, invalidateStaticCache, isTruthy, appRole, getUser, getProduct, getConfig, getConfigNumber,
  findRecord, listPurchaseOrders, serialToDate, serialToIso, openingLocationForActor, actorLocation,
  computeBalanceFromRows, computePendingHandoverOutFromRows,
  type Ctx, type Row,
} from "./sheets-direct";
import { historyKey, type MovementHistory } from "./movement-history";

const deferredAudits = new AsyncLocalStorage<Promise<void>[]>();

// ---------------------------------------------------------------- auth (write scope, own cache)

let cachedWriteToken: { token: string; exp: number } | null = null;

async function getWriteAccessToken(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  if (cachedWriteToken && cachedWriteToken.exp > now + 60) return cachedWriteToken.token;

  const key = JSON.parse(Buffer.from(requireEnv("GOOGLE_SERVICE_ACCOUNT_KEY"), "base64").toString("utf8"));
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
  if (!json.access_token) throw new Error("WRITE_AUTH_FAILED: Service account auth failed for writes.");
  cachedWriteToken = { token: json.access_token, exp: now + (Number(json.expires_in) || 3000) };
  return cachedWriteToken.token;
}

// ---------------------------------------------------------------- raw Sheets API I/O

async function sheetsFetch(token: string, path: string, init?: RequestInit) {
  const sheetId = requireEnv("GOOGLE_SHEET_ID");
  const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(init?.headers || {}) },
    cache: "no-store",
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`SHEETS_API_ERROR: ${json.error?.message || res.status}`);
  return json;
}

function colLetter(n: number): string {
  let s = "";
  while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

/** Days since 1899-12-30, the same serial Sheets stores and sheets-direct.ts's serialToDate expects back. */
const IST_OFFSET_MS = 330 * 60 * 1000;
function dateToSerial(date: Date): number {
  return (date.getTime() + IST_OFFSET_MS) / 86400000 + 25569;
}

interface TabRow { rowNumber: number; data: Row; }

/** Always re-reads live from Sheets -- this freshness is what stands in for the old lock. */
async function readTabRaw(token: string, sheetName: string): Promise<{ headers: string[]; rows: TabRow[] }> {
  const json = await sheetsFetch(token, `/values/${encodeURIComponent(sheetName)}!A1:AZ20000?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=SERIAL_NUMBER`);
  const values: unknown[][] = json.values || [];
  const headers = ((values[0] as unknown[]) || []).map((h) => String(h ?? "").trim());
  const rows = values.slice(1).map((r, i) => {
    const data: Row = {};
    headers.forEach((h, ci) => { if (h) data[h] = ((r as unknown[])[ci] as string | number) ?? ""; });
    return { rowNumber: i + 2, data };
  });
  return { headers, rows };
}

/** Reads only row 1 (headers) of a tab -- avoids downloading thousands of rows on append-only writes. */
async function readHeaders(token: string, sheetName: string): Promise<string[]> {
  const json = await sheetsFetch(token, `/values/${encodeURIComponent(sheetName)}!1:1?valueRenderOption=UNFORMATTED_VALUE`);
  const values: unknown[][] = json.values || [];
  return ((values[0] as unknown[]) || []).map((h) => String(h ?? "").trim());
}

/** Ported 1:1 from Db.gs appendRecord: unknown key is a hard error, missing key is left blank. */
async function appendRow(token: string, sheetName: string, record: Record<string, unknown>, opts?: { skipSort?: boolean }): Promise<string | undefined> {
  return appendRows(token, sheetName, [record], opts);
}

/** True when every new record's Date is >= the last existing row's Date (so sortRange can be skipped). */
function isChronological(existingRows: Row[], records: Record<string, unknown>[]): boolean {
  if (!existingRows.length || !records.length) return true;
  const lastDate = Number(existingRows[existingRows.length - 1]?.Date);
  if (!isFinite(lastDate)) return false;
  let prev = lastDate;
  for (const r of records) {
    const d = Number(r.Date);
    if (!isFinite(d) || d < prev - 0.0001) return false;
    prev = d;
  }
  return true;
}

/**
 * Same contract as appendRow, for several rows at once -- one values:append call and (for a
 * sorted tab) one sort, instead of one full read+append+sort round trip per row. A service or
 * handover with several product lines used to pay for that whole cycle once per line; this is
 * the difference between a multi-second save and a near-instant one as the line count grows.
 */
async function appendRows(token: string, sheetName: string, records: Record<string, unknown>[], opts?: { skipSort?: boolean }): Promise<string | undefined> {
  if (!records.length) return undefined;
  const headers = await readHeaders(token, sheetName);
  for (const record of records) {
    for (const key of Object.keys(record)) {
      if (!headers.includes(key)) throw new Error(`SCHEMA_ERROR: '${sheetName}' has no column '${key}'. Columns are: ${headers.filter(Boolean).join(", ")}`);
    }
  }
  const values = records.map((record) => headers.map((h) => (h && h in record ? (record[h] ?? "") : "")));
  const json = await sheetsFetch(token, `/values/${encodeURIComponent(sheetName)}!A1:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, {
    method: "POST", body: JSON.stringify({ values }),
  });
  if (SORT_BY_DATE_TABS.has(sheetName) && !opts?.skipSort) await sortTabByDate(token, sheetName, headers);
  return json?.updates?.updatedRange as string | undefined;
}

/** PRODUCTS' "Unit Price (Rs)" column, mirrored from Views.gs's productUnitPriceFormula --
 * the price from that product's most recently dated PURCHASE_TRACKER row, matched by name.
 * nameCol is looked up from the live header row, not hardcoded -- PRODUCTS' column order isn't
 * fixed (e.g. SKU was inserted after ProductID), so Name's letter can change. */
function productUnitPriceFormula(row: number, nameCol: string): string {
  const name = `${nameCol}${row}`;
  return `=IFERROR(INDEX(FILTER(PURCHASE_TRACKER!K2:K,PURCHASE_TRACKER!F2:F=${name},PURCHASE_TRACKER!B2:B=MAXIFS(PURCHASE_TRACKER!B2:B,PURCHASE_TRACKER!F2:F,${name})),1),"")`;
}

/** A plain cell write (not through appendRow/updateRow) that's a live formula, not data --
 * needs USER_ENTERED, unlike every other write in this file which stores literal values. */
async function setCellFormula(token: string, sheetName: string, a1: string, formula: string): Promise<void> {
  await sheetsFetch(token, `/values/${encodeURIComponent(sheetName)}!${a1}?valueInputOption=USER_ENTERED`, {
    method: "PUT", body: JSON.stringify({ values: [[formula]] }),
  });
}

// Dated record tabs stay oldest-first, so a backfilled entry lands on its real date
// instead of at the bottom. Matches Db.gs sortTabByDate.
// OPERATIONS and AUDIT are append-only with current timestamps, so sorting them on every write only wastes API calls.
const SORT_BY_DATE_TABS = new Set(["LEDGER", "PURCHASE_ORDERS", "REQUESTS", "OPENING_COUNTS", "SERVICE_RECORDS"]);

/** Sorts a tab's data rows by Date (or Timestamp on AUDIT), oldest first. sortRange only
 * reorders whole rows -- no cell is ever dropped or overwritten -- so it is safe after every append. */
async function sortTabByDate(token: string, sheetName: string, headers: string[]): Promise<void> {
  const dateIdx = headers.indexOf("Date") >= 0 ? headers.indexOf("Date") : headers.indexOf("Timestamp");
  if (dateIdx < 0) return;
  const { sheetId } = await getSheetGrid(token, sheetName);
  await sheetsFetch(token, ":batchUpdate", {
    method: "POST",
    body: JSON.stringify({
      requests: [{
        sortRange: {
          range: { sheetId, startRowIndex: 1, startColumnIndex: 0 },
          sortSpecs: [{ dimensionIndex: dateIdx, sortOrder: "ASCENDING" }],
        },
      }],
    }),
  });
}

const cachedSheetGrids = new Map<string, { sheetId: number; columnCount: number }>();

/** sheetId (gid) + current grid column count for a tab (cached per spreadsheet + tab, updated when ensureColumn grows it). */
async function getSheetGrid(token: string, sheetName: string): Promise<{ sheetId: number; columnCount: number }> {
  const spreadsheetId = requireEnv("GOOGLE_SHEET_ID");
  const cacheKey = `${spreadsheetId}:${sheetName}`;
  const cached = cachedSheetGrids.get(cacheKey);
  if (cached) return cached;

  const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=sheets.properties`, {
    headers: { Authorization: `Bearer ${token}` }, cache: "no-store",
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`SHEETS_API_ERROR: ${json.error?.message || res.status}`);
  for (const s of (json.sheets || []) as Array<{ properties: { title: string; sheetId: number; gridProperties: { columnCount: number } } }>) {
    cachedSheetGrids.set(`${spreadsheetId}:${s.properties.title}`, {
      sheetId: s.properties.sheetId,
      columnCount: s.properties.gridProperties.columnCount,
    });
  }
  const hit = cachedSheetGrids.get(cacheKey);
  if (!hit) throw new Error(`SCHEMA_ERROR: No tab named '${sheetName}'.`);
  return hit;
}

/**
 * Ported 1:1 from Db.gs ensureColumn: appends a header cell if the column doesn't exist yet.
 * A tab's grid can be narrower than where the next header cell lands (Sheets tabs often start
 * capped at 26/Z columns) -- appendDimension grows the grid first when needed. It only adds
 * columns at the end, never resizes/truncates, so existing data is never at risk.
 */
async function ensureColumn(token: string, sheetName: string, column: string): Promise<void> {
  const { headers } = await readTabRaw(token, sheetName);
  if (headers.includes(column)) return;
  const colIndex = headers.length + 1;
  const grid = await getSheetGrid(token, sheetName);
  if (colIndex > grid.columnCount) {
    await sheetsFetch(token, `:batchUpdate`, {
      method: "POST",
      body: JSON.stringify({ requests: [{ appendDimension: { sheetId: grid.sheetId, dimension: "COLUMNS", length: colIndex - grid.columnCount } }] }),
    });
    grid.columnCount = colIndex;
  }
  await sheetsFetch(token, `/values/${encodeURIComponent(sheetName)}!${colLetter(colIndex)}1?valueInputOption=RAW`, {
    method: "PUT", body: JSON.stringify({ values: [[column]] }),
  });
}

/**
 * Ported 1:1 from Db.gs updateRecordFields, but re-reads the tab fresh first (see file
 * header). `verify`, when given, runs against that fresh row before writing -- a
 * handler's STALE_ENTRY check re-armed against live data instead of just the ctx
 * snapshot taken at the top of the request, shrinking the race window to this call.
 */
async function updateRow(token: string, sheetName: string, keyColumn: string, keyValue: string, changes: Record<string, unknown>, verify?: (fresh: Row) => void): Promise<number> {
  const { headers, rows } = await readTabRaw(token, sheetName);
  const target = rows.find((r) => String(r.data[keyColumn]).trim().toLowerCase() === String(keyValue).trim().toLowerCase());
  if (!target) throw new Error("NOT_FOUND: Record not found.");
  if (verify) verify(target.data);
  for (const key of Object.keys(changes)) if (!headers.includes(key)) throw new Error(`SCHEMA_ERROR: Missing ${key}`);
  const merged = headers.map((h) => (h in changes ? changes[h] : (target.data[h] ?? "")));
  await sheetsFetch(token, `/values/${encodeURIComponent(sheetName)}!A${target.rowNumber}:${colLetter(headers.length)}${target.rowNumber}?valueInputOption=RAW`, {
    method: "PUT", body: JSON.stringify({ values: [merged] }),
  });
  return target.rowNumber;
}

/** Batch-updates multiple rows in a single read + values:batchUpdate call instead of N sequential reads & PUTs. */
async function updateRowsBatch(
  token: string,
  sheetName: string,
  keyColumn: string,
  updates: Array<{ keyValue: string; changes: Record<string, unknown>; verify?: (fresh: Row) => void }>
): Promise<void> {
  if (!updates.length) return;
  const { headers, rows } = await readTabRaw(token, sheetName);
  const endCol = colLetter(headers.length);
  const data = updates.map(({ keyValue, changes, verify }) => {
    const target = rows.find((r) => String(r.data[keyColumn]).trim().toLowerCase() === String(keyValue).trim().toLowerCase());
    if (!target) throw new Error("NOT_FOUND: Record not found.");
    if (verify) verify(target.data);
    for (const key of Object.keys(changes)) if (!headers.includes(key)) throw new Error(`SCHEMA_ERROR: Missing ${key}`);
    const merged = headers.map((h) => (h in changes ? changes[h] : (target.data[h] ?? "")));
    return {
      range: `${sheetName}!A${target.rowNumber}:${endCol}${target.rowNumber}`,
      values: [merged],
    };
  });
  await sheetsFetch(token, "/values:batchUpdate", {
    method: "POST",
    body: JSON.stringify({ valueInputOption: "RAW", data }),
  });
}

/** Deletes rows from a sheet by row number (1-indexed). Deletes in descending order so earlier row numbers stay valid. */
async function deleteRows(token: string, sheetName: string, rowNumbers: number[]): Promise<void> {
  if (!rowNumbers.length) return;
  const { sheetId } = await getSheetGrid(token, sheetName);
  const sorted = [...rowNumbers].sort((a, b) => b - a);
  const requests = sorted.map((rowNum) => ({
    deleteDimension: {
      range: {
        sheetId,
        dimension: "ROWS",
        startIndex: rowNum - 1,
        endIndex: rowNum,
      },
    },
  }));
  await sheetsFetch(token, ":batchUpdate", {
    method: "POST",
    body: JSON.stringify({ requests }),
  });
}

/** Matches Apps Script's nextId: `${prefix}-${first 8 hex chars of a UUID, uppercased}`. */
function nextId(prefix: string): string {
  return `${prefix}-${randomUUID().slice(0, 8).toUpperCase()}`;
}

/** Ported 1:1 from Validation.gs audit: never throws -- a failed audit must not fail the write. */
async function auditWrite(token: string, actor: string, action: string, ref: string, detail: unknown, result = "SUCCESS"): Promise<void> {
  const run = async () => {
    try {
      await appendRow(token, "AUDIT", {
        AuditID: nextId("AUD"), Timestamp: dateToSerial(new Date()), Actor: actor || "unknown",
        Action: action || "unknown", Ref: ref || "",
        Detail: typeof detail === "string" ? detail : JSON.stringify(detail || {}), Result: result,
      });
    } catch (err) {
      console.error("Could not write audit row:", err);
    }
  };
  const queue = deferredAudits.getStore();
  if (queue) { queue.push(run()); return; }
  await run();
}

// ---------------------------------------------------------------- idempotency (OPERATIONS), ported 1:1 from Code.gs

interface OperationHandle { cached?: unknown; rowNumber?: number; headers?: string[]; }

async function beginOperation(token: string, operationId: string, actor: string, action: string): Promise<OperationHandle> {
  if (!operationId || !/^[a-zA-Z0-9-]{16,80}$/.test(operationId)) throw new Error("VALIDATION: Refresh the application before submitting.");
  const { headers, rows } = await readTabRaw(token, "OPERATIONS");
  const prior = rows.find((r) => String(r.data.OperationID) === operationId);
  if (prior) {
    if (prior.data.Actor !== actor || prior.data.Action !== action) throw new Error("FORBIDDEN: Invalid operation reference.");
    if (prior.data.Status === "COMPLETED") return { cached: JSON.parse(String(prior.data.Result || "{}")) };
    if (prior.data.Status === "STARTED") throw new Error("OUTCOME_UNKNOWN: This submission was already started. Refresh and ask management to check it before making another submission.");
    await updateRow(token, "OPERATIONS", "OperationID", operationId, { Status: "STARTED", Result: "" });
    return { rowNumber: prior.rowNumber, headers };
  }
  const record: Record<string, unknown> = { OperationID: operationId, Date: dateToSerial(new Date()), Actor: actor, Action: action, Status: "STARTED", Result: "" };
  for (const key of Object.keys(record)) {
    if (!headers.includes(key)) throw new Error(`SCHEMA_ERROR: 'OPERATIONS' has no column '${key}'. Columns are: ${headers.filter(Boolean).join(", ")}`);
  }
  const values = [headers.map((h) => (h && h in record ? (record[h] ?? "") : ""))];
  const json = await sheetsFetch(token, `/values/OPERATIONS!A1:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, {
    method: "POST", body: JSON.stringify({ values }),
  });
  const m = String(json?.updates?.updatedRange || "").match(/![A-Z]+(\d+):/);
  return { rowNumber: m ? Number(m[1]) : undefined, headers };
}

async function writeOperationState(token: string, operationId: string, handle: OperationHandle, status: "COMPLETED" | "FAILED", payload: unknown): Promise<void> {
  const resultStr = JSON.stringify(payload);
  if (handle.rowNumber && handle.headers && handle.headers.includes("Status") && handle.headers.includes("Result")) {
    const endCol = colLetter(handle.headers.length);
    const changes: Record<string, unknown> = { Status: status, Result: resultStr };
    // Read just that single row to preserve Date/Actor/Action without scanning the full OPERATIONS tab.
    const existing = await sheetsFetch(token, `/values/OPERATIONS!A${handle.rowNumber}:${endCol}${handle.rowNumber}?valueRenderOption=UNFORMATTED_VALUE`);
    const rowArr: unknown[] = existing?.values?.[0] || [];
    if (String(rowArr[handle.headers.indexOf("OperationID")] ?? "") === operationId) {
      const merged = handle.headers.map((h, i) => (h in changes ? changes[h] : (rowArr[i] ?? "")));
      await sheetsFetch(token, `/values/OPERATIONS!A${handle.rowNumber}:${endCol}${handle.rowNumber}?valueInputOption=RAW`, {
        method: "PUT", body: JSON.stringify({ values: [merged] }),
      });
      return;
    }
  }
  await updateRow(token, "OPERATIONS", "OperationID", operationId, { Status: status, Result: resultStr });
}

async function completeOperation(token: string, operationId: string, result: unknown, handle: OperationHandle): Promise<void> {
  await writeOperationState(token, operationId, handle, "COMPLETED", result);
}
async function failOperation(token: string, operationId: string, error: { error: string; message: string }, handle: OperationHandle): Promise<void> {
  try { await writeOperationState(token, operationId, handle, "FAILED", error); } catch { /* best effort, matches Code.gs */ }
}

// ---------------------------------------------------------------- ported handlers
//
// Each handler calls auditWrite itself, exactly where its .gs counterpart calls
// audit() -- ref and detail vary per action, so this stays per-handler rather than
// one generic call in the dispatcher. Failure audit is centralized in writeDirect's
// catch block, matching Code.gs's doPost (success audit lives in the handler, failure
// audit lives in the wrapper).

/** Ported 1:1 from Operations.gs processListAdd. */
async function handleListAdd(token: string, actor: string, ctx: Ctx, data: Record<string, unknown>) {
  const type = String(data.type || "");
  if (type !== "VENDOR" && type !== "RECEIVER" && type !== "RECIPIENT") throw new Error("VALIDATION: Unsupported list.");
  const name = String(data.name || "").trim();
  if (name.length < 2) throw new Error("VALIDATION: Enter a name.");
  const existing = ctx.lists.find((v) => v.Type === type && isTruthy(v.Active) && String(v.Name || "").trim().toLowerCase() === name.toLowerCase());
  if (existing) return { id: existing.Code, name: existing.Name };
  const id = nextId(type === "VENDOR" ? "VND" : type === "RECEIVER" ? "RCV" : "RCP");
  await appendRow(token, "LISTS", { Type: type, Code: id, Name: name, Extra: "", Active: true });
  await auditWrite(token, actor, "list.add", id, { type, name });
  return { id, name };
}

/** Adds a technician as a PEOPLE row so they can be picked when issuing/selling stock, matching the "type Other" pattern used for vendors/receivers/recipients. Not a login account: no Email/PasswordHash, so it can't sign in. */
async function handlePersonAdd(token: string, actor: string, ctx: Ctx, data: Record<string, unknown>) {
  const name = String(data.name || "").trim();
  if (name.length < 2) throw new Error("VALIDATION: Enter a name.");
  const existing = ctx.people.find((r) => isTruthy(r.Active) && String(r.Name || "").trim().toLowerCase() === name.toLowerCase());
  if (existing) return { id: existing.UserID, name: existing.Name };
  const id = nextId("TECH");
  const locationId = String(data.locationId || actorLocation(ctx, actor) || "");
  await appendRow(token, "PEOPLE", { UserID: id, Name: name, Role: "Technician", LocationID: locationId, Active: true });
  await auditWrite(token, actor, "person.add", id, { name });
  return { id, name };
}

/**
 * Ported 1:1 from Operations.gs processProductCreate, except: ProductID is a
 * sequential counter (PRD-0001, PRD-0002, ...), not a random id like every other
 * entity here. A lock made that collision-proof; this re-reads PRODUCTS immediately
 * before minting the id to shrink (not eliminate) the race, per the accepted
 * optimistic-concurrency trade-off -- two product creations within the same instant
 * are the one scenario in this batch that isn't fully safe. Also drops
 * allowBothProductType() (a spreadsheet dropdown-validation convenience, cosmetic
 * only, not yet ported).
 */
const SKU_UNIT_WORDS = /^(ML|GM|GMS|G|KG|L|LTR|OZ|CM|MM|PCS)$/i;

/**
 * "Argan Oil Shampoo" (ConvFactor 250, i.e. 1 TUBE = 250 ML) -> "AOS-250": initials of every
 * real word in the name, then a dash and the product's actual ConvFactor -- NOT a number
 * parsed out of the name text. Confirmed against 36 manually-specified SKUs: the dash number
 * always matched that product's real ConvFactor, even for names with no size in them at all
 * ("Shea butter Hair Oil", ConvFactor 110 -> SBHO-110) and names whose on-pack text disagreed
 * with the name ("Hair Topper - Standard", ConvFactor 1 -> HTS-1). A number/unit word already
 * embedded in the name (e.g. "(250ml)") still doesn't contribute a letter to the initials.
 */
function generateSkuBase(name: string, convFactor: number): string {
  const words = name.trim().split(/\s+/);
  const initials: string[] = [];
  for (const raw of words) {
    if (/^\(.*\)$/.test(raw)) continue; // any parenthetical -- "(300ml)", "(250)", "(R)" -- is an annotation, never a naming word
    if (/^\d+(?:\.\d+)?(ML|GM|GMS|G|KG|L|LTR|OZ|CM|MM|PCS)?$/i.test(raw)) continue;
    if (SKU_UNIT_WORDS.test(raw)) continue;
    const letter = raw.match(/[A-Za-z]/)?.[0];
    if (letter) initials.push(letter.toUpperCase());
  }
  const base = initials.join("") || name.replace(/[^A-Za-z]/g, "").slice(0, 3).toUpperCase() || "SKU";
  return `${base}-${convFactor}`;
}

/** Appends -2, -3, ... on a collision so two differently-worded products that reduce to the
 * same initials and the same ConvFactor (e.g. two different 250ml shampoos) never share a code. */
function generateUniqueSku(name: string, convFactor: number, existing: Set<string>): string {
  const base = generateSkuBase(name, convFactor);
  if (!existing.has(base)) return base;
  let n = 2;
  while (existing.has(`${base}-${n}`)) n += 1;
  return `${base}-${n}`;
}

async function handleProductCreate(token: string, actor: string, ctx: Ctx, data: Record<string, unknown>) {
  const name = String(data.name || "").replace(/\s+/g, " ").trim();
  const normName = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");
  const uom = (v: unknown, label: string) => { const u = String(v || "").trim().toUpperCase(); if (!/^[A-Z]{1,10}$/.test(u)) throw new Error(`VALIDATION: Choose the ${label}.`); return u; };
  if (name.length < 3 || name.length > 120) throw new Error("VALIDATION: Enter the product name (3-120 characters).");
  const productType = String(data.productType || "");
  if (!["Consumable", "Retail", "Both", "Sell"].includes(productType)) throw new Error("VALIDATION: Choose Consumable, Retail, Both or Sell.");
  // Sell is for a unique hair system/wig, not a repeatable bulk SKU -- it carries its own
  // identifying details, set once here rather than re-entered on every FMS handover.
  const brandNew = String(data.brandNew || "").trim();
  const referenceNumber = String(data.referenceNumber || "").trim();
  const length = String(data.length || "").trim();
  const size = String(data.size || "").trim();
  if (productType === "Sell") {
    if (brandNew !== "Yes" && brandNew !== "No") throw new Error("VALIDATION: Choose whether this unit is brand new.");
    if (!referenceNumber) throw new Error("VALIDATION: Enter the reference number.");
    if (!length) throw new Error("VALIDATION: Enter the length.");
    if (!size) throw new Error("VALIDATION: Enter the size.");
  }
  const purchaseUom = uom(data.purchaseUom, "purchase unit");
  const issueUom = uom(data.issueUom, "stock unit");
  const conv = Number(data.convFactor);
  if (!isFinite(conv) || conv <= 0) throw new Error("VALIDATION: Enter how much stock one purchase unit contains.");
  if (purchaseUom === issueUom && conv !== 1) throw new Error("VALIDATION: Same purchase and stock unit must contain exactly 1.");
  const has = (type: string, code: unknown) => ctx.lists.some((v) => v.Type === type && v.Code === code && isTruthy(v.Active));
  if (!has("CATEGORY", data.categoryId)) throw new Error("VALIDATION: Choose the product category.");
  const cost = data.cost === "" || data.cost == null ? 0 : Number(data.cost);
  if (!isFinite(cost) || cost < 0) throw new Error("VALIDATION: Cost cannot be negative.");
  const gst = Number(data.gstPercent || 0), reorder = Number(data.reorderLevel || 0);
  if (!isFinite(gst) || gst < 0 || gst > 28) throw new Error("VALIDATION: GST must be between 0 and 28.");
  if (!isFinite(reorder) || reorder < 0) throw new Error("VALIDATION: Reorder level cannot be negative.");
  if (data.vendorId && !has("VENDOR", data.vendorId)) throw new Error("VALIDATION: Choose a listed supplier.");
  if (ctx.products.some((p) => normName(String(p.Name)) === normName(name))) throw new Error("DUPLICATE: This product already exists.");

  const { headers: productHeaders, rows: liveProducts } = await readTabRaw(token, "PRODUCTS");
  if (liveProducts.some((r) => normName(String(r.data.Name)) === normName(name))) throw new Error("DUPLICATE: This product already exists.");
  const max = liveProducts.reduce((m, r) => { const n = /^PRD-(\d+)$/.exec(String(r.data.ProductID)); return n ? Math.max(m, Number(n[1])) : m; }, 0);
  const id = `PRD-${String(max + 1).padStart(4, "0")}`;
  // A SKU (e.g. AOS-250 for "Argan Oil Shampoo", 1 TUBE = 250 ML) is generated for every
  // product type -- it's what gets printed/scanned on a product's QR label, not the internal
  // ProductID.
  const existingSkus = new Set(liveProducts.map((r) => String(r.data.SKU || "").trim().toUpperCase()).filter(Boolean));
  const sku = generateUniqueSku(name, conv, existingSkus);
  await appendRow(token, "PRODUCTS", {
    ProductID: id, Name: name, CategoryID: data.categoryId, IssueUOM: issueUom, PurchaseUOM: purchaseUom, ConvFactor: conv,
    Cost: cost, GSTPercent: gst / 100, VendorID: data.vendorId || "", ReorderLevel: reorder, Active: true,
    Notes: [String(data.brand || "").trim() ? `Brand: ${String(data.brand).trim()}` : "", String(data.notes || "").trim().slice(0, 300)].filter(Boolean).join(" | "),
    ProductType: productType, SKU: sku,
    ...(productType === "Sell" ? { "Brand New": brandNew, "Reference Number": referenceNumber, Length: length, Size: size } : {}),
  });
  // Unit Price (Rs) is a formula column, not written by appendRow -- set it on just this new
  // row so the product doesn't sit with a blank price until the next full view refresh.
  const priceCol = productHeaders.indexOf("Unit Price (Rs)");
  const nameCol = productHeaders.indexOf("Name");
  if (priceCol >= 0 && nameCol >= 0) {
    const newRow = liveProducts.length + 2;
    await setCellFormula(token, "PRODUCTS", `${colLetter(priceCol + 1)}${newRow}`, productUnitPriceFormula(newRow, colLetter(nameCol + 1)));
  }
  // A ready-to-print QR label JPEG, stored once in Drive and linked from this row -- for
  // Retail/Both only, same scope as the SKU-less Sell/Consumable products that don't get one
  // yet. Never fails product creation: a Drive/QR hiccup here shouldn't block adding the
  // product, same reasoning as auditWrite below.
  if (productType === "Retail" || productType === "Both") {
    try {
      const { buildQrLabelJpeg } = await import("./qr-image");
      const { saveQrLabelImage } = await import("./qr-drive");
      const imageBytes = await buildQrLabelJpeg({ code: sku, conversion: conv });
      const saved = await saveQrLabelImage(name, imageBytes);
      await updateRow(token, "PRODUCTS", "ProductID", id, { "QR Code": saved.url });
    } catch (err) {
      console.error("Could not generate/save QR label image:", err);
    }
  }
  await auditWrite(token, actor, "product.create", id, data);
  return { productId: id, name, sku };
}

/** Ported 1:1 from Operations.gs processProductSetVendor. */
async function handleProductSetVendor(token: string, actor: string, ctx: Ctx, data: Record<string, unknown>) {
  if (!ctx.lists.some((v) => v.Type === "VENDOR" && v.Code === data.vendorId && isTruthy(v.Active))) throw new Error("VALIDATION: Choose a listed vendor.");
  if (!ctx.products.some((p) => p.ProductID === data.productId)) throw new Error("VALIDATION: Product not found.");
  await updateRow(token, "PRODUCTS", "ProductID", String(data.productId), { VendorID: data.vendorId });
  await auditWrite(token, actor, "product.setVendor", String(data.productId), data);
  return { productId: data.productId, vendorId: data.vendorId };
}

/** Ported 1:1 from Operations.gs processProductEditUnit (the ledger-history guard was deliberately removed there). */
async function handleProductEditUnit(token: string, actor: string, ctx: Ctx, data: Record<string, unknown>) {
  const productId = String(data.productId || "");
  const p = getProduct(ctx, productId);
  if (!p) throw new Error("UNKNOWN_PRODUCT: Product not found.");
  const expected = data.expected as Record<string, unknown> | undefined;
  const checkStale = (fresh: Row) => {
    if (!expected) return;
    if (String(expected.productType) !== String(fresh.ProductType || "Consumable") ||
      String(expected.purchaseUom) !== String(fresh.PurchaseUOM) ||
      String(expected.issueUom) !== String(fresh.IssueUOM) ||
      Number(expected.convFactor) !== (Number(fresh.ConvFactor) || 1)) {
      throw new Error("STALE_ENTRY: This product changed after the form was loaded. Refresh and review the current product settings before saving.");
    }
  };
  checkStale(p);
  const changes: Record<string, unknown> = {};
  const productType = data.productType ? String(data.productType) : "";
  if (productType) {
    if (!["Consumable", "Retail", "Both"].includes(productType)) throw new Error("VALIDATION: Choose Consumable, Retail or Both.");
    if (productType !== p.ProductType) changes.ProductType = productType;
  }
  if (data.purchaseUom || data.issueUom || data.convFactor != null) {
    const uom = (v: unknown, label: string) => { const u = String(v || "").trim().toUpperCase(); if (!/^[A-Z]{1,10}$/.test(u)) throw new Error(`VALIDATION: Choose the ${label}.`); return u; };
    const purchaseUom = uom(data.purchaseUom || p.PurchaseUOM, "purchase unit");
    const issueUom = uom(data.issueUom || p.IssueUOM, "stock unit");
    const conv = Number(data.convFactor != null ? data.convFactor : p.ConvFactor);
    if (!isFinite(conv) || conv <= 0) throw new Error("VALIDATION: Enter how much stock one purchase unit contains.");
    if (purchaseUom === issueUom && conv !== 1) throw new Error("VALIDATION: Same purchase and stock unit must contain exactly 1.");
    const unitChanged = purchaseUom !== p.PurchaseUOM || issueUom !== p.IssueUOM || conv !== Number(p.ConvFactor);
    if (unitChanged) { changes.PurchaseUOM = purchaseUom; changes.IssueUOM = issueUom; changes.ConvFactor = conv; }
  }
  if (!Object.keys(changes).length) return { productId, changed: false };
  await updateRow(token, "PRODUCTS", "ProductID", productId, changes, checkStale);
  await auditWrite(token, actor, "product.editUnit", productId, { before: { productType: p.ProductType, purchaseUom: p.PurchaseUOM, issueUom: p.IssueUOM, convFactor: p.ConvFactor }, changes, notes: data.notes || "" });
  return { productId, changed: true };
}

/** Ported 1:1 from Operations.gs processProductDelete (soft delete via Active flag). */
async function handleProductDelete(token: string, actor: string, ctx: Ctx, data: Record<string, unknown>) {
  const productId = String(data.productId || "");
  const p = getProduct(ctx, productId);
  if (!p) throw new Error("UNKNOWN_PRODUCT: Product not found.");
  if (!isTruthy(p.Active)) return { productId, changed: false };
  await updateRow(token, "PRODUCTS", "ProductID", productId, { Active: false });
  await auditWrite(token, actor, "product.delete", productId, { name: p.Name, notes: data.notes || "" });
  return { productId, changed: true };
}

/** Ported 1:1 from Operations.gs processProductRestore. */
async function handleProductRestore(token: string, actor: string, ctx: Ctx, data: Record<string, unknown>) {
  const productId = String(data.productId || "");
  const p = getProduct(ctx, productId);
  if (!p) throw new Error("UNKNOWN_PRODUCT: Product not found.");
  if (isTruthy(p.Active)) return { productId, changed: false };
  await updateRow(token, "PRODUCTS", "ProductID", productId, { Active: true });
  await auditWrite(token, actor, "product.restore", productId, { name: p.Name, notes: data.notes || "" });
  return { productId, changed: true };
}

/** Ported 1:1 from Operations.gs positiveQuantity. */
function positiveQuantity(value: unknown, product: Row | null, allowZero: boolean): number {
  const qty = Number(value);
  if (!isFinite(qty) || (allowZero ? qty < 0 : qty <= 0)) throw new Error("VALIDATION: Enter a valid quantity.");
  if (product && product.IssueUOM === "PCS" && Math.floor(qty) !== qty) throw new Error("VALIDATION: Pieces must be whole numbers.");
  return qty;
}

/** Ported 1:1 from EntryChanges.gs entryChangeReason. */
function entryChangeReason(req: Record<string, unknown>): string {
  const reason = String(req.reason || "").trim();
  if (reason.length < 3) throw new Error("VALIDATION: Explain the edit or deletion.");
  return reason;
}

/** Ported 1:1 from Validation.gs resolveTxnDate. */
function resolveTxnDate(req: Record<string, unknown>): Date {
  if (!req || !req.date) return new Date();
  const d = new Date(`${req.date}T12:00:00`);
  if (isNaN(d.getTime())) throw new Error("VALIDATION: Enter a valid date.");
  const endOfToday = new Date(); endOfToday.setHours(23, 59, 59, 999);
  if (d.getTime() > endOfToday.getTime()) throw new Error("VALIDATION: The date cannot be in the future.");
  return d;
}

/** Ported 1:1 from Operations.gs processOrderCreate / processOrderCreateLines. */
async function handleOrderCreate(token: string, actor: string, ctx: Ctx, data: Record<string, unknown>): Promise<unknown> {
  if (data.lines) return handleOrderCreateLines(token, actor, ctx, data);
  const p = getProduct(ctx, data.productId);
  if (!p || !isTruthy(p.Active)) throw new Error("UNKNOWN_PRODUCT: Select an active product.");
  const qty = positiveQuantity(data.qty, p, false);
  if (!ctx.lists.some((v) => v.Type === "VENDOR" && v.Code === data.vendorId && isTruthy(v.Active))) throw new Error("VALIDATION: Select a vendor.");
  const headOfficeId = getConfig(ctx, "HeadOfficeLocationID", "LOC-01");
  const deliveryLocationId = String(data.locationId || headOfficeId);
  if (deliveryLocationId === getConfig(ctx, "DispatchLocationID", "LOC-05")) throw new Error("VALIDATION: Dispatch is not a delivery destination.");
  if (deliveryLocationId !== headOfficeId && !ctx.lists.some((v) => v.Type === "LOCATION" && v.Code === deliveryLocationId && isTruthy(v.Active) && v.Extra)) {
    throw new Error("VALIDATION: Choose Head Office or an active studio to deliver to.");
  }
  const isDraft = !!data.draft;
  if (data.requestId) {
    const request = findRecord(ctx.requests, "RequestID", data.requestId);
    if (!request || request.ProductID !== data.productId || !["OPEN", "ORDERED"].includes(String(request.Status))) throw new Error("VALIDATION: Select an approved request for this product.");
    if (!isDraft && listPurchaseOrders(ctx).some((o) => o.requestId === data.requestId && o.status !== "CANCELLED" && o.status !== "DRAFT")) throw new Error("DUPLICATE: This request already has an order.");
  }
  const id = nextId("PO");
  await appendRow(token, "PURCHASE_ORDERS", {
    OrderID: id, Date: dateToSerial(resolveTxnDate(data)), ProductID: data.productId, VendorID: data.vendorId,
    QtyOrdered: qty, UOM: p.PurchaseUOM || p.IssueUOM, RequestID: data.requestId || "", Status: isDraft ? "DRAFT" : "ORDERED",
    Actor: actor, Notes: data.notes || "", DeliveryLocationID: deliveryLocationId, BatchID: id, ProductName: p.Name,
  });
  if (data.requestId && !isDraft) await updateRow(token, "REQUESTS", "RequestID", String(data.requestId), { Status: "ORDERED" });
  await auditWrite(token, actor, isDraft ? "order.saveDraft" : "order.create", id, data);
  return { orderId: id, deliveryLocationId, draft: isDraft };
}

/** One vendor, several products. Does not change stock. Ported 1:1 from Operations.gs processOrderCreateLines. */
async function handleOrderCreateLines(token: string, actor: string, ctx: Ctx, data: Record<string, unknown>) {
  if (data.requestId) throw new Error("VALIDATION: An order from a request is one product.");
  const lines = data.lines as Array<Record<string, unknown>> | undefined;
  if (!lines || !lines.length) throw new Error("VALIDATION: Add at least one product.");
  if (!ctx.lists.some((v) => v.Type === "VENDOR" && v.Code === data.vendorId && isTruthy(v.Active))) throw new Error("VALIDATION: Select a vendor.");
  const headOfficeId = getConfig(ctx, "HeadOfficeLocationID", "LOC-01");
  const deliveryLocationId = String(data.locationId || headOfficeId);
  if (deliveryLocationId !== headOfficeId && !ctx.lists.some((v) => v.Type === "LOCATION" && v.Code === deliveryLocationId && isTruthy(v.Active) && v.Extra)) {
    throw new Error("VALIDATION: Choose Head Office or an active studio to deliver to.");
  }
  const dispatchId = getConfig(ctx, "DispatchLocationID", "LOC-05");
  if (deliveryLocationId === dispatchId) throw new Error("VALIDATION: Dispatch is not a delivery destination.");
  const prepared = lines.map((line) => {
    const p = getProduct(ctx, line.productId);
    if (!p || !isTruthy(p.Active)) throw new Error("UNKNOWN_PRODUCT: Select an active product.");
    const qty = positiveQuantity(line.qty, p, false);
    const price = line.unitPrice === "" || line.unitPrice === undefined || line.unitPrice === null ? "" : Number(line.unitPrice);
    if (price !== "" && (!isFinite(price as number) || (price as number) < 0)) throw new Error("VALIDATION: Enter a valid unit price.");
    return { product: p, productId: line.productId, qty, notes: String(data.notes || "").trim(), unitPrice: price };
  });
  const isDraft = !!data.draft;
  const date = dateToSerial(resolveTxnDate(data));
  let batchId = "";
  const ids: string[] = [];
  for (const line of prepared) {
    const id = nextId("PO");
    if (!batchId) batchId = id;
    await appendRow(token, "PURCHASE_ORDERS", {
      OrderID: id, Date: date, ProductID: line.productId, VendorID: data.vendorId, QtyOrdered: line.qty,
      UOM: line.product!.PurchaseUOM || line.product!.IssueUOM, RequestID: "", Status: isDraft ? "DRAFT" : "ORDERED", Actor: actor,
      Notes: line.notes, DeliveryLocationID: deliveryLocationId, UnitPrice: line.unitPrice, BatchID: batchId,
      ProductName: line.product!.Name,
    });
    ids.push(id);
  }
  await auditWrite(token, actor, isDraft ? "order.saveDraft" : "order.create", ids[0], { count: ids.length, vendorId: data.vendorId });
  return { orderIds: ids, batchId, deliveryLocationId, draft: isDraft };
}

/** A draft never moved stock or committed to a vendor, so discarding it is a plain status flip to CANCELLED -- same vocabulary the rest of the app already uses for "this order is gone", no new state needed. */
async function handleOrderDiscardDraft(token: string, actor: string, ctx: Ctx, data: Record<string, unknown>) {
  const batchId = String(data.batchId || "");
  if (!batchId) throw new Error("VALIDATION: No draft selected.");
  const rows = ctx.purchaseOrders.filter((r) => String(r.BatchID || r.OrderID) === batchId);
  if (!rows.length) throw new Error("NOT_FOUND: Draft not found.");
  if (rows.some((r) => String(r.Status) !== "DRAFT")) throw new Error("VALIDATION: Only a draft order can be discarded.");
  await updateRowsBatch(
    token,
    "PURCHASE_ORDERS",
    "OrderID",
    rows.map((row) => ({
      keyValue: String(row.OrderID),
      changes: { Status: "CANCELLED" },
      verify: (fresh) => {
        if (String(fresh.Status) !== "DRAFT") throw new Error("STALE_ENTRY: This draft changed. Refresh and try again.");
      },
    }))
  );
  await auditWrite(token, actor, "order.discardDraft", batchId, { count: rows.length });
  return { batchId, count: rows.length };
}

/** Ported 1:1 from Operations.gs processOrderCancel. */
async function handleOrderCancel(token: string, actor: string, ctx: Ctx, data: Record<string, unknown>) {
  if (!String(data.notes || "").trim()) throw new Error("VALIDATION: Give a cancellation reason.");
  const order = findRecord(ctx.purchaseOrders, "OrderID", data.orderId);
  if (!order || order.Status === "CANCELLED") throw new Error("VALIDATION: Order is not open.");
  const checkStale = (fresh: Row) => { if (fresh.Status === "CANCELLED") throw new Error("VALIDATION: Order is not open."); };
  await updateRow(token, "PURCHASE_ORDERS", "OrderID", String(data.orderId), { Status: "CANCELLED", Notes: `${order.Notes || ""} | Cancelled: ${data.notes}` }, checkStale);
  await auditWrite(token, actor, "order.cancel", String(data.orderId), data);
  return { status: "CANCELLED" };
}

/** Ported 1:1 from EntryChanges.gs processOrderEdit (also supports editing/adding/removing lines across a grouped order). */
async function handleOrderEdit(token: string, actor: string, ctx: Ctx, data: Record<string, unknown>) {
  const reason = entryChangeReason(data);
  if (Array.isArray(data.lines)) {
    const lineEdits = data.lines as Array<Record<string, unknown>>;
    const addedLines = (Array.isArray(data.addedLines) ? data.addedLines : []) as Array<Record<string, unknown>>;
    const vendor = String(data.vendorId || "");
    if (!ctx.lists.some((v) => v.Type === "VENDOR" && v.Code === vendor && isTruthy(v.Active))) throw new Error("VALIDATION: Select an active vendor.");
    const date = resolveTxnDate(data);
    const dateSerial = dateToSerial(date);
    const allOrders = listPurchaseOrders(ctx);
    const staleAgainst = (expected: Record<string, unknown> | undefined, qty: unknown, vendorId: unknown, notes: unknown, d: unknown, unitPrice: unknown) => {
      if (!expected) return true;
      return Number(expected.qty) !== Number(qty) || expected.vendorId !== vendorId ||
        String(expected.notes || "") !== String(notes || "") ||
        new Date(String(expected.date)).getTime() !== new Date(d as string | number).getTime() ||
        (expected.unitPrice !== undefined && Number(expected.unitPrice || 0) !== Number(unitPrice || 0));
    };
    const preparedEdits = lineEdits.map((line) => {
      const order = allOrders.find((o) => o.orderId === line.orderId);
      if (!order || order.status === "CANCELLED") throw new Error("VALIDATION: Select an active purchase order.");
      const expected = line.expected as Record<string, unknown> | undefined;
      if (staleAgainst(expected, order.qty, order.vendorId, order.notes, order.date, order.unitPrice)) throw new Error("STALE_ENTRY: This order changed. Refresh before editing.");
      const removed = Boolean(line.removed) || Number(line.qty) === 0;
      if (removed) {
        return { order, removed: true as const, expected };
      }
      const product = getProduct(ctx, order.productId);
      const qty = positiveQuantity(line.qty, product, false);
      if (qty < order.received) throw new Error(`VALIDATION: Ordered quantity for ${order.productName} cannot be less than the quantity already received. Edit the receipt first.`);
      if (order.received > 0 && vendor !== order.vendorId) throw new Error("VALIDATION: A received order must keep its vendor. Correct its receipts first.");
      const notes = line.notes == null ? String(order.notes || "") : String(line.notes).trim();
      const changes: Record<string, unknown> = { QtyOrdered: qty, VendorID: vendor, Date: dateSerial, Notes: notes };
      if (Object.prototype.hasOwnProperty.call(line, "unitPrice")) {
        const price = line.unitPrice === "" || line.unitPrice == null ? "" : Number(line.unitPrice);
        if (price !== "" && (!isFinite(price) || price < 0)) throw new Error("VALIDATION: Enter a valid unit price.");
        changes.UnitPrice = price;
      }
      return { order, removed: false as const, expected, changes };
    });
    const preparedAdds = addedLines.map((add) => {
      const productId = String(add.productId || "");
      if (!productId) throw new Error("VALIDATION: Select a product for each added line.");
      const p = getProduct(ctx, productId);
      if (!p) throw new Error(`UNKNOWN_PRODUCT: ${productId} is not in PRODUCTS.`);
      const qty = positiveQuantity(add.qty, p, false);
      const price = add.unitPrice === "" || add.unitPrice == null ? "" : Number(add.unitPrice);
      if (price !== "" && (!isFinite(price) || price < 0)) throw new Error("VALIDATION: Enter a valid unit price.");
      return { product: p, productId, qty, unitPrice: price, notes: String(add.notes || "").trim() };
    });
    if (!preparedEdits.some((e) => !e.removed) && !preparedAdds.length) {
      throw new Error("VALIDATION: Keep at least one product, or use Delete purchase order.");
    }
    const firstOrder = preparedEdits[0]?.order;
    const batchId = String(data.batchId || firstOrder?.orderId || "");
    const deliveryLocationId = String(data.deliveryLocationId || firstOrder?.deliveryLocationId || getConfig(ctx, "HeadOfficeLocationID", "LOC-01"));

    await updateRowsBatch(
      token,
      "PURCHASE_ORDERS",
      "OrderID",
      preparedEdits.map((item) =>
        item.removed
          ? {
            keyValue: String(item.order.orderId),
            changes: { Status: "CANCELLED", Notes: `${item.order.notes || ""} | Deleted: ${reason}` },
            verify: (fresh: Row) => { if (fresh.Status === "CANCELLED") throw new Error("VALIDATION: Order is not open."); },
          }
          : {
            keyValue: String(item.order.orderId),
            changes: item.changes,
            verify: (fresh: Row) => {
              if (staleAgainst(item.expected, fresh.QtyOrdered, fresh.VendorID, fresh.Notes, serialToDate(fresh.Date).toISOString(), fresh.UnitPrice)) {
                throw new Error("STALE_ENTRY: This order changed. Refresh before editing.");
              }
            },
          }
      )
    );

    const addedRows = preparedAdds.map((add) => {
      const id = nextId("PO");
      return {
        OrderID: id, Date: dateSerial, ProductID: add.productId, VendorID: vendor, QtyOrdered: add.qty,
        UOM: add.product.PurchaseUOM || add.product.IssueUOM, RequestID: "", Status: "ORDERED", Actor: actor,
        Notes: add.notes, DeliveryLocationID: deliveryLocationId, UnitPrice: add.unitPrice, BatchID: batchId || id,
        ProductName: add.product.Name,
      };
    });
    if (addedRows.length) await appendRows(token, "PURCHASE_ORDERS", addedRows, { skipSort: isChronological(ctx.purchaseOrders, addedRows) });

    const addedIds = addedRows.map((r) => String(r.OrderID));
    const editedIds = preparedEdits.filter((e) => !e.removed).map((e) => e.order.orderId);
    const removedIds = preparedEdits.filter((e) => e.removed).map((e) => e.order.orderId);
    await auditWrite(token, actor, "order.edit", String(batchId || addedIds[0] || editedIds[0] || ""), {
      editedOrderIds: editedIds, removedOrderIds: removedIds, addedOrderIds: addedIds, vendorId: vendor, date, reason,
    });
    return { orderIds: [...editedIds, ...addedIds] };
  }

  const order = listPurchaseOrders(ctx).find((o) => o.orderId === data.orderId);
  if (!order || order.status === "CANCELLED") throw new Error("VALIDATION: Select an active purchase order.");
  const expected = data.expected as Record<string, unknown> | undefined;
  const staleAgainst = (qty: unknown, vendorId: unknown, notes: unknown, date: unknown, unitPrice: unknown) => {
    if (!expected) return true;
    return Number(expected.qty) !== Number(qty) || expected.vendorId !== vendorId ||
      String(expected.notes || "") !== String(notes || "") ||
      new Date(String(expected.date)).getTime() !== new Date(date as string | number).getTime() ||
      (expected.unitPrice !== undefined && Number(expected.unitPrice || 0) !== Number(unitPrice || 0));
  };
  if (staleAgainst(order.qty, order.vendorId, order.notes, order.date, order.unitPrice)) throw new Error("STALE_ENTRY: This order changed. Refresh before editing.");
  const product = getProduct(ctx, order.productId);
  const qty = positiveQuantity(data.qty, product, false);
  if (qty < order.received) throw new Error("VALIDATION: Ordered quantity cannot be less than the quantity already received. Edit the receipt first.");
  const vendor = String(data.vendorId || "");
  if (!ctx.lists.some((v) => v.Type === "VENDOR" && v.Code === vendor && isTruthy(v.Active))) throw new Error("VALIDATION: Select an active vendor.");
  if (order.received > 0 && vendor !== order.vendorId) throw new Error("VALIDATION: A received order must keep its vendor. Correct its receipts first.");
  const date = resolveTxnDate(data);
  const notes = data.notes == null ? String(order.notes || "") : String(data.notes).trim();
  const changes: Record<string, unknown> = { QtyOrdered: qty, VendorID: vendor, Date: dateToSerial(date), Notes: notes };
  if (Object.prototype.hasOwnProperty.call(data, "unitPrice")) {
    const price = data.unitPrice === "" ? "" : Number(data.unitPrice);
    if (price !== "" && (!isFinite(price) || price < 0)) throw new Error("VALIDATION: Enter a valid unit price.");
    changes.UnitPrice = price;
  }
  const checkStale = (fresh: Row) => {
    if (staleAgainst(fresh.QtyOrdered, fresh.VendorID, fresh.Notes, serialToDate(fresh.Date).toISOString(), fresh.UnitPrice)) {
      throw new Error("STALE_ENTRY: This order changed. Refresh before editing.");
    }
  };
  await updateRow(token, "PURCHASE_ORDERS", "OrderID", String(order.orderId), changes, checkStale);
  await auditWrite(token, actor, "order.edit", String(order.orderId), { before: order, qty, vendorId: vendor, date, reason: data.reason });
  return { orderId: order.orderId };
}

/** Ported 1:1 from EntryChanges.gs processOrderDelete -- delegates to order.cancel, same as the source (no separate audit entry). */
async function handleOrderDelete(token: string, actor: string, ctx: Ctx, data: Record<string, unknown>) {
  const reason = entryChangeReason(data);
  if (Array.isArray(data.orderIds)) {
    const orderIds = data.orderIds as string[];
    if (!orderIds.length) throw new Error("VALIDATION: Select a purchase order.");
    const allOrders = listPurchaseOrders(ctx);
    const targets = orderIds.map((id) => {
      const order = allOrders.find((o) => o.orderId === id);
      if (!order || order.status === "CANCELLED") throw new Error("VALIDATION: This order is already deleted or cancelled.");
      return order;
    });
    await updateRowsBatch(
      token,
      "PURCHASE_ORDERS",
      "OrderID",
      targets.map((order) => ({
        keyValue: String(order.orderId),
        changes: { Status: "CANCELLED", Notes: `${order.notes || ""} | Deleted: ${reason}` },
        verify: (fresh: Row) => { if (fresh.Status === "CANCELLED") throw new Error("VALIDATION: Order is not open."); },
      }))
    );
    await auditWrite(token, actor, "order.cancel", String(targets[0].orderId), { orderIds, notes: `Deleted: ${reason}` });
    return { status: "CANCELLED", orderIds };
  }
  const order = listPurchaseOrders(ctx).find((o) => o.orderId === data.orderId);
  if (!order || order.status === "CANCELLED") throw new Error("VALIDATION: This order is already deleted or cancelled.");
  return handleOrderCancel(token, actor, ctx, { orderId: data.orderId, notes: `Deleted: ${reason}` });
}

/** Row -> the shared MovementHistory shape, just enough for historyKey() to group an invoice. */
function toHistoryRow(r: Row): MovementHistory {
  return {
    txnId: String(r.TxnID), date: serialToIso(r.Date), productId: String(r.ProductID), qty: Number(r.Qty), uom: String(r.UOM),
    type: String(r.Type), locationId: String(r.LocationID), personId: String(r.PersonID || ""), status: String(r.Status),
    notes: String(r.Notes || ""), vendorId: String(r.VendorID || ""), invoiceNo: String(r.InvoiceNo || ""), receiptId: String(r.ReceiptID || ""),
    poRef: String(r.PORef || ""), billPhotoUrl: String(r.BillPhotoURL || ""),
    amount: r.Amount === "" || r.Amount == null ? null : Number(r.Amount), gstAmount: r.GSTAmount === "" || r.GSTAmount == null ? null : Number(r.GSTAmount),
  };
}

function availableBalance(ctx: Ctx, productId: unknown, locationId: unknown): number {
  return computeBalanceFromRows(ctx.ledger, productId, String(locationId)) - computePendingHandoverOutFromRows(ctx.ledger, productId, String(locationId));
}

/**
 * Ported from EntryChanges.gs processReceiptChange, with one deliberate ordering change:
 * Apps Script voids the originals and appends the replacements in a single atomic range
 * write (impossible here -- the Sheets API has no multi-row transaction). This version
 * appends the replacements FIRST and voids the originals LAST, so a mid-sequence failure
 * leaves temporarily-duplicated stock (safe to spot and void by hand) instead of silently
 * missing stock. Each void re-verifies the row isn't already VOID immediately before
 * writing, so a half-finished retry fails loudly (STALE_ENTRY) rather than double-voiding.
 */
async function handleReceiptChange(token: string, actor: string, ctx: Ctx, data: Record<string, unknown>, deleting: boolean) {
  const reason = entryChangeReason(data);
  const txnIds = data.txnIds as string[] | undefined;
  if (!Array.isArray(txnIds) || !txnIds.length || new Set(txnIds).size !== txnIds.length) throw new Error("VALIDATION: Select a receipt.");
  const selected = ctx.ledger.filter((r) => txnIds.includes(String(r.TxnID)));
  if (selected.length !== txnIds.length || selected.some((r) => r.Type !== "RECEIPT" || r.Status === "VOID" || Number(r.Direction) !== 1)) {
    throw new Error("STALE_ENTRY: This receipt changed or was deleted. Refresh history.");
  }
  const groupKey = historyKey(toHistoryRow(selected[0]));
  if (selected.some((r) => historyKey(toHistoryRow(r)) !== groupKey) || ctx.ledger.filter((r) => historyKey(toHistoryRow(r)) === groupKey).length !== selected.length) {
    throw new Error("VALIDATION: Select the complete invoice. Refresh history.");
  }
  const date = deleting ? null : dateToSerial(resolveTxnDate(data));
  const vendor = String(data.vendorId || "");
  if (!deleting && !ctx.lists.some((v) => v.Type === "VENDOR" && v.Code === vendor && isTruthy(v.Active))) throw new Error("VALIDATION: Select an active vendor.");
  const lines = data.lines as Array<Record<string, unknown>> | undefined;
  if (!deleting && (!Array.isArray(lines) || lines.length !== selected.length || new Set(lines.map((l) => l.txnId)).size !== selected.length)) {
    throw new Error("VALIDATION: Include each original receipt line exactly once.");
  }

  const deltas: Record<string, { productId: unknown; locationId: unknown; qty: number }> = {};
  const oldByOrder: Record<string, number> = {}, newByOrder: Record<string, number> = {};
  const replacements: Record<string, unknown>[] = [];
  const receiptId = nextId("RCPT");

  for (const row of selected) {
    const stockKey = JSON.stringify([row.ProductID, row.LocationID]);
    if (!deltas[stockKey]) deltas[stockKey] = { productId: row.ProductID, locationId: row.LocationID, qty: 0 };
    deltas[stockKey].qty -= Number(row.QtyBase);
    if (row.PORef) oldByOrder[String(row.PORef)] = (oldByOrder[String(row.PORef)] || 0) + Number(row.Qty);
    if (deleting) continue;
    const line = lines!.find((l) => l.txnId === row.TxnID);
    if (!line) throw new Error("VALIDATION: Original receipt line is missing.");
    const qty = Number(line.qty);
    const amount = line.amount === "" || line.amount == null ? "" : Number(line.amount);
    const gst = line.gstAmount === "" || line.gstAmount == null ? "" : Number(line.gstAmount);
    if (!isFinite(qty) || qty < 0 || (row.UOM === "PCS" && Math.floor(qty) !== qty)) throw new Error("VALIDATION: Enter a valid received quantity.");
    if ((amount !== "" && (!isFinite(amount) || amount < 0)) || (gst !== "" && (!isFinite(gst) || gst < 0))) throw new Error("VALIDATION: Amount and GST must be zero or greater.");
    if (qty === 0) continue;
    if (!(Number(row.Qty) > 0) || !(Number(row.QtyBase) > 0)) throw new Error("VALIDATION: Historical units need administrator review.");
    const qtyBase = (qty * Number(row.QtyBase)) / Number(row.Qty);
    deltas[stockKey].qty += qtyBase;
    if (row.PORef) newByOrder[String(row.PORef)] = (newByOrder[String(row.PORef)] || 0) + qty;
    const userNotes = String(data.notes || "").trim();
    const baseNotes = userNotes || String(row.Notes || "").split(" | Edited from ")[0].split(" | Added to invoice: ")[0].trim();
    replacements.push({
      ...row, TxnID: nextId("TXN"), ReceiptID: receiptId, Date: date, VendorID: vendor,
      InvoiceNo: String(data.invoiceNo || "").trim(), Qty: qty, QtyBase: qtyBase, Amount: amount, GSTAmount: gst,
      GSTPercent: amount !== "" && Number(amount) > 0 && gst !== "" ? (Number(gst) / Number(amount)) * 100 : "",
      Actor: actor, Status: "RECEIVED", Notes: [baseNotes, `Edited from ${row.TxnID}: ${reason}`].filter(Boolean).join(" | "),
    });
  }

  const addedLines = (data.addedLines as Array<Record<string, unknown>> | undefined) || [];
  if (!deleting && addedLines.length > 0) {
    for (const add of addedLines) {
      const productId = String(add.productId || "");
      if (!productId) throw new Error("VALIDATION: Select a product for each added line.");
      const product = getProduct(ctx, productId);
      if (!product) throw new Error(`UNKNOWN_PRODUCT: ${productId} is not in PRODUCTS.`);
      const qty = Number(add.qty);
      const uom = String(product.PurchaseUOM || product.IssueUOM || "PCS");
      if (!isFinite(qty) || qty <= 0 || (uom === "PCS" && Math.floor(qty) !== qty)) {
        throw new Error(`VALIDATION: Enter a valid received quantity for ${product.Name || productId}.`);
      }
      const amount = add.amount === "" || add.amount == null ? "" : Number(add.amount);
      const gst = add.gstAmount === "" || add.gstAmount == null ? "" : Number(add.gstAmount);
      if ((amount !== "" && (!isFinite(amount) || amount < 0)) || (gst !== "" && (!isFinite(gst) || gst < 0))) {
        throw new Error("VALIDATION: Amount and GST must be zero or greater.");
      }
      const conv = Number(product.ConvFactor) || 1;
      const qtyBase = qty * conv;
      const locationId = String(add.locationId || selected[0].LocationID || getConfig(ctx, "HeadOfficeLocationID", "LOC-01"));
      const stockKey = JSON.stringify([productId, locationId]);
      if (!deltas[stockKey]) deltas[stockKey] = { productId, locationId, qty: 0 };
      deltas[stockKey].qty += qtyBase;

      const firstRow = selected[0];
      const gstPercent = amount !== "" && Number(amount) > 0 && gst !== "" ? (Number(gst) / Number(amount)) * 100 : "";
      const totalAmount = amount === "" && gst === "" ? "" : (amount === "" ? 0 : Number(amount)) + (gst === "" ? 0 : Number(gst));
      const userNotes = String(data.notes || "").trim();
      const baseNotes = userNotes || String(firstRow.Notes || "").split(" | Edited from ")[0].split(" | Added to invoice: ")[0].trim();

      replacements.push({
        TxnID: nextId("TXN"),
        ReceiptID: receiptId,
        Date: date,
        Type: "RECEIPT",
        Direction: 1,
        ProductID: productId,
        Qty: qty,
        UOM: uom,
        QtyBase: qtyBase,
        LocationID: locationId,
        CategoryID: product.CategoryID || firstRow.CategoryID || "",
        VendorID: vendor,
        PORef: String(add.poRef || ""),
        InvoiceNo: String(data.invoiceNo || "").trim(),
        Amount: amount,
        GSTPercent: gstPercent,
        GSTAmount: gst,
        BillPhotoURL: firstRow.BillPhotoURL || "",
        ProductPhotoURL: "",
        ReceivedByUserId: firstRow.ReceivedByUserId || "",
        Actor: actor,
        Status: "RECEIVED",
        Notes: [baseNotes, `Added to invoice: ${reason}`].filter(Boolean).join(" | "),
        ProductName: product.Name,
        TotalAmount: totalAmount,
      });
    }
  }
  if (!deleting && !replacements.length) throw new Error("VALIDATION: Keep at least one received product, or use Delete receipt.");
  for (const delta of Object.values(deltas)) {
    if (availableBalance(ctx, delta.productId, delta.locationId) + delta.qty < -0.000001) {
      throw new Error("INSUFFICIENT_STOCK: This stock has been issued or reserved. Return or correct those movements before reducing this receipt.");
    }
  }
  if (!deleting) {
    const orders = listPurchaseOrders(ctx);
    for (const id of Object.keys(newByOrder)) {
      const order = orders.find((o) => o.orderId === id);
      if (!order || order.vendorId !== vendor) throw new Error("VALIDATION: The receipt vendor must match its purchase order.");
      if (order.received - (oldByOrder[id] || 0) + newByOrder[id] > order.qty + 0.000001) throw new Error("VALIDATION: Received quantity exceeds the purchase order. Edit the order first.");
    }
  }

  // Replacements first, voids last (see function doc) -- a mid-sequence failure over-counts stock, never under-counts it.
  await appendRows(token, "LEDGER", replacements, { skipSort: isChronological(ctx.ledger, replacements) });

  const voidRows = selected.filter((r) => {
    const line = lines ? lines.find((l) => l.txnId === r.TxnID) : null;
    return !line || Number(line.qty) > 0;
  });
  const removedRows = selected.filter((r) => {
    const line = lines ? lines.find((l) => l.txnId === r.TxnID) : null;
    return line && Number(line.qty) === 0;
  });

  const toVoid = deleting ? selected : voidRows;
  await updateRowsBatch(
    token,
    "LEDGER",
    "TxnID",
    toVoid.map((row) => {
      const suffix = ` | ${deleting ? "Deleted" : "Replaced"} by ${actor}: ${reason}`;
      return {
        keyValue: String(row.TxnID),
        changes: { Status: "VOID", Notes: `${String(row.Notes || "")}${suffix}` },
        verify: (fresh: Row) => {
          if (String(fresh.Status) === "VOID") throw new Error("STALE_ENTRY: This receipt changed or was deleted. Refresh history.");
        },
      };
    })
  );

  // Removed products vanish completely from the sheet and from history
  if (!deleting && removedRows.length > 0) {
    const { rows: freshRows } = await readTabRaw(token, "LEDGER");
    const rowNumbersToDelete: number[] = [];
    for (const r of removedRows) {
      const match = freshRows.find((fr) => String(fr.data.TxnID) === String(r.TxnID));
      if (match) rowNumbersToDelete.push(match.rowNumber);
    }
    if (rowNumbersToDelete.length > 0) {
      await deleteRows(token, "LEDGER", rowNumbersToDelete);
    }
  }

  await auditWrite(token, actor, deleting ? "receipt.delete" : "receipt.edit", String(selected[0].TxnID), { originalTxnIds: txnIds, replacementTxnIds: replacements.map((r) => r.TxnID), reason });
  return { deleted: deleting, receiptId, txnIds: replacements.map((r) => r.TxnID) };
}

/** Ported 1:1 from Ledger.gs processPurchaseRequest / processPurchaseRequestLines. */
async function handlePurchaseRequest(token: string, actor: string, ctx: Ctx, data: Record<string, unknown>): Promise<unknown> {
  if (data.lines) return handlePurchaseRequestLines(token, actor, ctx, data);
  const newProductName = String(data.newProductName || "").trim();
  const requestSource = String(data.source || "APP").trim().toUpperCase();
  if (!["APP", "WHATSAPP", "CALL"].includes(requestSource)) throw new Error("VALIDATION: Request source must be App, WhatsApp or Call.");
  if (!String(data.requestedByUserId || "").trim()) throw new Error("VALIDATION: Record who requested the product.");
  if (String(data.notes || "").trim().length < 3) throw new Error("VALIDATION: Add a short reason for the request.");
  const qty = Number(data.qty) || 0;
  if (qty <= 0) throw new Error("VALIDATION: Quantity must be greater than zero.");
  let product: Row | null = null;
  if (data.productId) {
    product = getProduct(ctx, data.productId);
    if (!product) throw new Error(`UNKNOWN_PRODUCT: ${data.productId} is not in PRODUCTS.`);
  } else if (!newProductName) {
    throw new Error("VALIDATION: No product selected.");
  }
  const estValue = Number(data.estimatedValue) || (product ? qty * (Number(product.Cost) || 0) : 0);
  const threshold = getConfigNumber(ctx, "ApprovalThreshold", 5000);
  const terminalStatus = product ? "OPEN" : "NEW_PRODUCT";
  const requesterRole = appRole((getUser(ctx, actor) || {}).Role);
  let status: string, approvedBy: string;
  if (requesterRole === "ProductDistributor") {
    status = "PENDING_APPROVAL"; approvedBy = "";
  } else {
    const needsApproval = estValue >= threshold;
    approvedBy = String(data.approvedBy || "").trim();
    if (needsApproval && !approvedBy) throw new Error(`VALIDATION: This is over the ₹${threshold} threshold — record who approved it before logging.`);
    status = terminalStatus;
  }
  const requestId = nextId("PR");
  const now = new Date();
  await appendRow(token, "REQUESTS", {
    RequestID: requestId, Date: dateToSerial(now), ProductID: data.productId || "", NewProductName: newProductName,
    Qty: qty, RequestedBy: data.requestedByUserId || "", Urgency: data.urgency || "Normal", EstValue: estValue,
    Status: status, ApprovedBy: approvedBy, ApprovedAt: approvedBy ? dateToSerial(now) : "", Actor: actor,
    Notes: data.notes || "", Source: requestSource, ProductName: product ? product.Name : newProductName,
  });
  await auditWrite(token, actor, "purchase.request", requestId, { productId: data.productId || "", newProductName, qty, estValue, approvedBy, status, source: requestSource });
  return { requestId, status, estValue, threshold, approvedBy };
}

/** Several catalogue products, one reason. Does not change stock. Ported 1:1 from Ledger.gs processPurchaseRequestLines. */
async function handlePurchaseRequestLines(token: string, actor: string, ctx: Ctx, data: Record<string, unknown>) {
  if (String(data.newProductName || "").trim()) throw new Error("VALIDATION: A product that is not in the list yet is its own request.");
  const lines = data.lines as Array<Record<string, unknown>> | undefined;
  if (!lines || !lines.length) throw new Error("VALIDATION: Add at least one product.");
  if (!String(data.requestedByUserId || "").trim()) throw new Error("VALIDATION: Record who requested the product.");
  if (String(data.notes || "").trim().length < 3) throw new Error("VALIDATION: Add a short reason for the request.");
  const requestSource = String(data.source || "APP").trim().toUpperCase();
  if (!["APP", "WHATSAPP", "CALL"].includes(requestSource)) throw new Error("VALIDATION: Request source must be App, WhatsApp or Call.");

  const seen: Record<string, boolean> = {};
  const prepared = lines.map((line) => {
    if (!line.productId) throw new Error("VALIDATION: No product selected.");
    if (seen[String(line.productId)]) throw new Error("VALIDATION: That product is already on this request. Increase its quantity.");
    seen[String(line.productId)] = true;
    const product = getProduct(ctx, line.productId);
    if (!product || !isTruthy(product.Active)) throw new Error("UNKNOWN_PRODUCT: Select an active product.");
    const qty = positiveQuantity(line.qty, product, false);
    const est = qty * (Number(product.Cost) || 0);
    return { productId: line.productId, qty, est, productName: product.Name };
  });
  const totalEst = Number(data.estimatedValue) || prepared.reduce((sum, line) => sum + line.est, 0);
  const threshold = getConfigNumber(ctx, "ApprovalThreshold", 5000);
  const requesterRole = appRole((getUser(ctx, actor) || {}).Role);
  let approvedBy = "";
  let status: string;
  if (requesterRole === "ProductDistributor") {
    status = "PENDING_APPROVAL";
  } else {
    approvedBy = String(data.approvedBy || "").trim();
    if (totalEst >= threshold && !approvedBy) throw new Error(`VALIDATION: This is over the ₹${threshold} threshold — record who approved it before logging.`);
    status = "OPEN";
  }
  const now = new Date();
  const ids: string[] = [];
  for (const line of prepared) {
    const requestId = nextId("PR");
    await appendRow(token, "REQUESTS", {
      RequestID: requestId, Date: dateToSerial(now), ProductID: line.productId, NewProductName: "",
      Qty: line.qty, RequestedBy: data.requestedByUserId || "", Urgency: data.urgency || "Normal",
      EstValue: line.est, Status: status, ApprovedBy: approvedBy, ApprovedAt: approvedBy ? dateToSerial(now) : "",
      Actor: actor, Notes: data.notes || "", Source: requestSource, ProductName: line.productName,
    });
    ids.push(requestId);
  }
  await auditWrite(token, actor, "purchase.request", ids[0], { count: ids.length, estValue: totalEst, status });
  return { requestIds: ids, status, estValue: totalEst, threshold, approvedBy };
}

/** Ported 1:1 from Ledger.gs processDecidePurchaseRequest. */
async function handleDecidePurchaseRequest(token: string, actor: string, ctx: Ctx, data: Record<string, unknown>) {
  const requestId = String(data.requestId || "").trim();
  const decision = String(data.decision || "").trim().toUpperCase();
  if (!requestId) throw new Error("VALIDATION: No request selected.");
  if (decision !== "APPROVE" && decision !== "REJECT") throw new Error("VALIDATION: Decision must be Approve or Reject.");
  const current = findRecord(ctx.requests, "RequestID", requestId);
  if (!current) throw new Error(`NOT_FOUND: No request ${requestId}.`);
  if (String(current.Status).trim() !== "PENDING_APPROVAL") throw new Error(`VALIDATION: ${requestId} is ${current.Status}, not awaiting approval.`);
  const newStatus = decision === "APPROVE" ? (current.ProductID ? "OPEN" : "NEW_PRODUCT") : "REJECTED";
  const changes: Record<string, unknown> = { Status: newStatus, ApprovedBy: actor, ApprovedAt: dateToSerial(new Date()) };
  if (data.notes) {
    const prefix = current.Notes ? `${current.Notes} | ` : "";
    changes.Notes = `${prefix}Satvik: ${data.notes}`;
  }
  const checkPending = (fresh: Row) => {
    if (String(fresh.Status).trim() !== "PENDING_APPROVAL") throw new Error(`VALIDATION: ${requestId} is ${fresh.Status}, not awaiting approval.`);
  };
  await updateRow(token, "REQUESTS", "RequestID", requestId, changes, checkPending);
  await auditWrite(token, actor, `purchase.request.${decision.toLowerCase()}`, requestId, { decision, notes: data.notes || "" });
  return { requestId, status: newStatus };
}

/** Several requests at once. Ported 1:1 from Ledger.gs processDecidePurchaseRequestMany. */
async function handleDecidePurchaseRequestMany(token: string, actor: string, ctx: Ctx, data: Record<string, unknown>) {
  const ids = data.requestIds as string[] | undefined;
  if (!ids || !ids.length) throw new Error("VALIDATION: Select at least one request.");
  const decision = String(data.decision || "").trim().toUpperCase();
  if (decision !== "APPROVE" && decision !== "REJECT") throw new Error("VALIDATION: Decision must be Approve or Reject.");
  for (const requestId of ids) {
    const r = findRecord(ctx.requests, "RequestID", requestId);
    if (!r) throw new Error(`NOT_FOUND: No request ${requestId}.`);
    if (String(r.Status).trim() !== "PENDING_APPROVAL") throw new Error(`VALIDATION: ${requestId} is ${r.Status}, not awaiting approval -- someone may have just decided it. Refresh and try again.`);
  }
  const results = [];
  for (const requestId of ids) {
    results.push(await handleDecidePurchaseRequest(token, actor, ctx, { requestId, decision, notes: data.notes }));
  }
  await auditWrite(token, actor, `purchase.request.${decision.toLowerCase()}Many`, ids.join(","), { count: ids.length });
  return { results };
}

/** Records one physical opening count. Approval is deliberately separate. Ported 1:1 from Ledger.gs processOpeningStockSubmit. */
async function handleOpeningStockSubmit(token: string, actor: string, ctx: Ctx, data: Record<string, unknown>) {
  const product = getProduct(ctx, data.productId);
  if (!product) throw new Error("UNKNOWN_PRODUCT: Select a valid product.");
  const qty = positiveQuantity(data.qty, product, true);
  if (isNaN(qty) || qty < 0) throw new Error("VALIDATION: Opening quantity cannot be negative.");
  const locationId = openingLocationForActor(ctx, actor, data.locationId);
  if (ctx.ledger.some((r) => r.ProductID === data.productId && r.LocationID === locationId && r.Status !== "VOID")) {
    throw new Error("VALIDATION: Stock movement already exists. Use a recorded count correction.");
  }
  const existing = ctx.openingCounts.filter((row) => String(row.ProductID) === String(data.productId) && String(row.LocationID) === locationId && ["PENDING", "APPROVED"].includes(String(row.Status).toUpperCase()));
  if (existing.length) throw new Error("DUPLICATE: Opening stock for this product and location is already submitted.");
  const countId = nextId("OPN");
  await appendRow(token, "OPENING_COUNTS", {
    CountID: countId, Date: dateToSerial(new Date()), ProductID: data.productId, Qty: qty, LocationID: locationId,
    CountedBy: actor, Status: "PENDING", Notes: data.notes || "", QtyOrdered: data.qtyOrdered || "",
    QtyReceived: data.qtyReceived == null ? qty : Number(data.qtyReceived), CountUOM: data.countUom || product.IssueUOM || "",
    ProductName: product.Name,
  });
  await auditWrite(token, actor, "opening.submit", countId, { productId: data.productId, qty, locationId });
  return { countId, status: "PENDING", locationId };
}

/**
 * Admin approval posts exactly one OPENING row into the ledger. Ported from Ledger.gs
 * processOpeningStockApprove, with one ordering change like receipt.edit/delete: the LEDGER
 * append happens BEFORE the OPENING_COUNTS row is marked APPROVED, so a mid-sequence failure
 * leaves the count still PENDING (safely re-approvable -- the alreadyPosted check below is
 * exactly what makes a retry not double-post) rather than APPROVED with no ledger entry.
 */
async function handleOpeningStockApprove(token: string, actor: string, ctx: Ctx, data: Record<string, unknown>) {
  if (appRole((getUser(ctx, actor) || {}).Role) !== "Admin") throw new Error("FORBIDDEN: Only an administrator can approve opening stock.");
  const decision = String(data.decision || "").toUpperCase();
  if (decision !== "APPROVE" && decision !== "REJECT") throw new Error("VALIDATION: Decision must be APPROVE or REJECT.");
  const countId = String(data.countId || "");
  const row = findRecord(ctx.openingCounts, "CountID", countId);
  if (!row) throw new Error("NOT_FOUND: Opening count not found.");
  if (String(row.Status).toUpperCase() !== "PENDING") throw new Error("VALIDATION: This opening count has already been decided.");

  const status = decision === "APPROVE" ? "APPROVED" : "REJECTED";
  if (decision === "APPROVE") {
    const product = getProduct(ctx, row.ProductID);
    const alreadyPosted = ctx.ledger.some((l) => String(l.Type).toUpperCase() === "OPENING" && String(l.HandoverID) === countId);
    if (!alreadyPosted) {
      await appendRow(token, "LEDGER", {
        TxnID: nextId("TXN"), Date: dateToSerial(new Date()), Type: "OPENING", Direction: 1, ProductID: row.ProductID,
        Qty: Number(row.Qty) || 0, UOM: product ? product.IssueUOM : "", QtyBase: Number(row.Qty) || 0,
        LocationID: row.LocationID, HandoverID: countId, Actor: actor, Status: "POSTED", Notes: `Opening count ${countId}`,
        ProductName: product ? product.Name : row.ProductID,
      });
    }
  }
  const checkPending = (fresh: Row) => {
    if (String(fresh.Status).toUpperCase() !== "PENDING") throw new Error("VALIDATION: This opening count has already been decided.");
  };
  await updateRow(token, "OPENING_COUNTS", "CountID", countId, { Status: status, ReviewedBy: actor, ReviewedAt: dateToSerial(new Date()) }, checkPending);
  await auditWrite(token, actor, `opening.${decision.toLowerCase()}`, countId, { status });
  return { countId, status };
}

const BUSINESS_UNITS = ["AHL", "Alchemane", "Shared", "Hair Patch at Home"];

/** The business unit a category belongs to (LISTS.Extra); Shared when it has none. Ported 1:1 from Ledger.gs businessUnitOf. */
function businessUnitOf(ctx: Ctx, categoryId: unknown): string {
  const row = ctx.lists.find((v) => v.Type === "CATEGORY" && v.Code === categoryId);
  return row && BUSINESS_UNITS.includes(String(row.Extra)) ? String(row.Extra) : "Shared";
}

/**
 * Issues stock to one or more recipients. Ported 1:1 from Ledger.gs processStockIssue.
 * One append per split -- each is independently race-safe (appends never collide), and the
 * shared handoverId lets the splits be reconstructed as one event the same way the .gs version's
 * single appendRecords call did.
 */
async function handleStockIssue(token: string, actor: string, ctx: Ctx, data: Record<string, unknown>) {
  const actorRole = appRole((getUser(ctx, actor) || {}).Role);
  const expectedLocation = actorLocation(ctx, actor);
  const locationId = String(data.fromLocationId || expectedLocation);
  if (actorRole !== "Admin" && locationId !== expectedLocation) throw new Error("FORBIDDEN: You can issue only from your own stock location.");
  if (!data.productId) throw new Error("VALIDATION: No product selected.");
  const splits = data.splits as Array<Record<string, unknown>> | undefined;
  if (!splits || !splits.length) throw new Error("VALIDATION: No allocation given.");
  const product = getProduct(ctx, data.productId);
  if (!product) throw new Error(`UNKNOWN_PRODUCT: ${data.productId} is not in PRODUCTS.`);

  const balance = availableBalance(ctx, data.productId, locationId);
  let total = 0;
  for (const s of splits) {
    const splitQty = positiveQuantity(s.qty, product, false);
    if (splitQty <= 0) throw new Error("VALIDATION: Every split needs a quantity above zero.");
    if (!s.categoryId) throw new Error("VALIDATION: Every split needs a service category.");
    if (s.businessUnit && !BUSINESS_UNITS.includes(String(s.businessUnit))) throw new Error("VALIDATION: Choose AHL, Alchemane, Shared or Hair Patch at Home.");
    if (!s.recipientUserId) throw new Error("VALIDATION: Every split needs a technician.");
    if (!ctx.people.some((r) => r.UserID === s.recipientUserId && isTruthy(r.Active))) throw new Error("VALIDATION: Select an active recipient.");
    total += splitQty;
  }
  if (total <= 0) throw new Error("VALIDATION: Quantity must be greater than zero.");
  if (total > balance) throw new Error(`INSUFFICIENT_STOCK: ${balance} ${product.IssueUOM} on hand at ${locationId}, tried to issue ${total}.`);

  const handoverId = nextId("HND");
  const now = dateToSerial(resolveTxnDate(data));
  for (const split of splits) {
    const qty = Number(split.qty) || 0;
    const amount = qty * (Number(product.Cost) || 0);
    await appendRow(token, "LEDGER", {
      TxnID: nextId("TXN"), Date: now, Type: "ISSUE", Direction: -1, ProductID: data.productId, Qty: qty,
      UOM: product.IssueUOM, QtyBase: qty, LocationID: locationId, CategoryID: split.categoryId || "",
      BusinessUnit: split.businessUnit || businessUnitOf(ctx, split.categoryId), PersonID: split.recipientUserId || "",
      HandoverID: handoverId, Amount: amount, Actor: actor, Status: "ISSUED", Notes: split.notes || "",
      ProductName: product.Name, TotalAmount: amount,
    });
  }
  await auditWrite(token, actor, "stock.issue", handoverId, { productId: data.productId, locationId, total, splits: splits.length });
  return { handoverId, newBalance: balance - total, uom: product.IssueUOM };
}

/**
 * Records a salon/hair service performed for a client: deducts every product the service's
 * SERVICE_RECIPES recipe calls for (quantities as edited on the form, not necessarily the
 * recipe defaults) from the technician's own stock location, same rule as stock.issue, then
 * logs one summary row in SERVICE_RECORDS. Ledger rows use a new Type, "SERVICE_CONSUMPTION",
 * so this doesn't collide with ISSUE/RETAIL_SALE reporting that already keys off Type.
 */
async function handleServiceRecord(token: string, actor: string, ctx: Ctx, data: Record<string, unknown>) {
  const locationId = actorLocation(ctx, actor);
  const clientName = String(data.clientName || "").trim();
  const service = String(data.service || "").trim();
  const technicianId = String(data.technicianId || "").trim();
  if (!clientName) throw new Error("VALIDATION: Record the client's name.");
  if (!service) throw new Error("VALIDATION: Select a service.");
  const technician = ctx.people.find((r) => r.UserID === technicianId && isTruthy(r.Active));
  if (!technician) throw new Error("VALIDATION: Select a technician.");
  const lines = data.lines as Array<{ productId: string; qty: unknown }> | undefined;
  if (!lines || !lines.length) throw new Error("VALIDATION: No products for this service.");

  // Same product can appear twice in a recipe (rare) -- aggregate before checking stock so
  // it's checked against its combined quantity, not each line separately.
  const qtyByProduct = new Map<string, number>();
  for (const line of lines) {
    const product = getProduct(ctx, line.productId);
    if (!product) throw new Error(`UNKNOWN_PRODUCT: ${line.productId} is not in PRODUCTS.`);
    const qty = positiveQuantity(line.qty, product, false);
    qtyByProduct.set(line.productId, (qtyByProduct.get(line.productId) || 0) + qty);
  }
  for (const [productId, qty] of qtyByProduct) {
    const product = getProduct(ctx, productId)!;
    const balance = availableBalance(ctx, productId, locationId);
    if (qty > balance) throw new Error(`INSUFFICIENT_STOCK: ${balance} ${product.IssueUOM} on hand for ${product.Name}, tried to use ${qty}.`);
  }

  const serviceRecordId = nextId("SVC");
  const now = dateToSerial(resolveTxnDate(data));
  let totalCost = 0;
  const productSummaries: string[] = [];
  const ledgerRows: Record<string, unknown>[] = [];
  for (const [productId, qty] of qtyByProduct) {
    const product = getProduct(ctx, productId)!;
    const amount = qty * (Number(product.Cost) || 0);
    totalCost += amount;
    productSummaries.push(`${product.Name} ${qty}${product.IssueUOM}`);
    ledgerRows.push({
      TxnID: nextId("TXN"), Date: now, Type: "SERVICE_CONSUMPTION", Direction: -1, ProductID: productId, Qty: qty,
      UOM: product.IssueUOM, QtyBase: qty, LocationID: locationId, PersonID: technicianId,
      Amount: amount, Actor: actor, Status: "CONSUMED", Notes: `Service: ${service} | Client: ${clientName} | ${serviceRecordId}`,
      ProductName: product.Name, TotalAmount: amount,
    });
  }
  // One append + one sort for every product line in this service, not one full cycle per line.
  await appendRows(token, "LEDGER", ledgerRows);

  await appendRow(token, "SERVICE_RECORDS", {
    ServiceRecordID: serviceRecordId, Date: now, ClientName: clientName, Technician: technician.Name,
    Service: service, LocationID: locationId, Products: productSummaries.join(", "), TotalCost: totalCost, Actor: actor, Notes: String(data.notes || ""),
  });

  await auditWrite(token, actor, "service.record", serviceRecordId, { clientName, service, technicianId, totalCost });
  return { serviceRecordId, totalCost };
}

/**
 * Deducts a retail handover's quantity from the actor's own stock location (same rule as
 * stock.issue/the old stock.retailSale: your own location unless Admin). Called from
 * src/lib/sheets-fms.ts when a handover is recorded on the "Retail & Sale FMS" tab, so a
 * product handed out through that separate FMS tracker still moves real inventory here --
 * stored as a RETAIL_SALE ledger row (same Type the old retail-sale form used), so existing
 * history filters and the monthly inventory report keep recognizing it with no extra plumbing.
 *
 * Records one RETAIL_SALE ledger row per FMS handover line, for several product lines at once.
 * An earlier version awaited one appendRow (which re-sorts all of LEDGER) and one auditWrite per line,
 * sequentially -- a multi-product FMS handover paid for N full-sheet sorts and 2N network round
 * trips. As LEDGER grows, that sequential cost grows with it; a large enough handover plus a big
 * enough sheet made this the actual cause of the Vercel function hitting its 60s ceiling (seen in
 * production logs as a `fms.create` timeout, not a bug in any JSON parsing). This appends every
 * line's ledger row in one values:append call (one sort) and fires every audit write in parallel,
 * so the cost no longer scales with how many products are on the handover.
 */
export async function recordFmsRetailDeductionBatch(
  actor: string,
  ctx: Ctx,
  items: Array<{ productId: string; qty: number; notes?: string; handoverId: string; date?: string }>
): Promise<Array<{ newBalance: number; uom: string; locationId: string }>> {
  const token = await getWriteAccessToken();
  const user = getUser(ctx, actor);
  if (!user || !isTruthy(user.Active)) throw new Error("FORBIDDEN: Your account could not be found or is inactive.");
  const locationId = actorLocation(ctx, actor);

  const records: Record<string, unknown>[] = [];
  const results: Array<{ newBalance: number; uom: string; locationId: string }> = [];

  for (const item of items) {
    const product = getProduct(ctx, item.productId);
    if (!product) throw new Error(`UNKNOWN_PRODUCT: ${item.productId} is not in PRODUCTS.`);
    const qty = positiveQuantity(item.qty, product, false);
    const qtyBase = qty * (Number(product.ConvFactor) || 1);
    // Same ctx-snapshot balance check as the single-item version: it does not account for an
    // earlier line of the same product in this same batch, matching prior behavior exactly --
    // the aggregate pre-check in handleFmsCreate already caught real insufficient-stock cases.
    const balance = availableBalance(ctx, item.productId, locationId);
    if (qtyBase > balance) throw new Error(`INSUFFICIENT_STOCK: ${balance} ${product.IssueUOM} on hand at ${locationId}, tried to give ${qty} ${product.PurchaseUOM} for FMS handover ${item.handoverId}.`);

    const txnId = nextId("TXN");
    const amount = qtyBase * (Number(product.Cost) || 0);
    records.push({
      TxnID: txnId, Date: dateToSerial(resolveTxnDate(item)), Type: "RETAIL_SALE", Direction: -1, ProductID: item.productId, Qty: qty,
      UOM: product.PurchaseUOM || product.IssueUOM, QtyBase: qtyBase, LocationID: locationId, Amount: amount, Actor: actor, Status: "SOLD",
      Notes: `FMS handover ${item.handoverId}${item.notes ? ` | ${item.notes}` : ""}`, ProductName: product.Name, TotalAmount: amount,
    });
    results.push({ newBalance: balance - qtyBase, uom: String(product.PurchaseUOM || product.IssueUOM), locationId });
  }

  await appendRows(token, "LEDGER", records);
  await Promise.all(
    records.map((r) =>
      auditWrite(token, actor, "fms.create", String(r.TxnID), { productId: r.ProductID, qty: r.Qty, qtyBase: r.QtyBase, locationId, handoverId: r.Notes })
    )
  );

  return results;
}

/** Ported 1:1 from Operations.gs processStockAdjustment. */
async function handleStockAdjustment(token: string, actor: string, ctx: Ctx, data: Record<string, unknown>) {
  const role = appRole((getUser(ctx, actor) || {}).Role);
  const product = getProduct(ctx, data.productId);
  if (!product || !isTruthy(product.Active)) throw new Error("UNKNOWN_PRODUCT: Select an active product.");
  const loc = openingLocationForActor(ctx, actor, data.locationId);
  const kind = String(data.kind || "");
  if (!["RETURN", "DAMAGE", "COUNT_IN", "COUNT_OUT", "DISTRIBUTION", "VENDOR_RETURN"].includes(kind)) throw new Error("VALIDATION: Select a correction type.");
  // VENDOR_RETURN is entered in whole purchase units (bottles/tubes) -- you hand back whole
  // products, never a partial ml/gm fraction of one -- unlike every other correction here,
  // which works directly in stock units.
  let qty: number, qtyBase: number, uom: string;
  if (kind === "VENDOR_RETURN") {
    const purchaseQty = Number(data.qty);
    if (!isFinite(purchaseQty) || purchaseQty <= 0 || Math.floor(purchaseQty) !== purchaseQty) throw new Error("VALIDATION: Enter a whole number of purchase units (e.g. bottles) to return.");
    qty = purchaseQty;
    qtyBase = purchaseQty * (Number(product.ConvFactor) || 1);
    uom = String(product.PurchaseUOM || product.IssueUOM);
  } else {
    qty = positiveQuantity(data.qty, product, false);
    qtyBase = qty;
    uom = String(product.IssueUOM);
  }
  if (!String(data.notes || "").trim()) throw new Error("VALIDATION: Record the reason.");
  if (/^COUNT_/.test(kind) && role !== "Admin") throw new Error("FORBIDDEN: Only management can adjust a physical count.");
  const direction = kind === "RETURN" || kind === "COUNT_IN" ? 1 : -1;
  if (direction < 0 && qtyBase > availableBalance(ctx, data.productId, loc)) throw new Error("INSUFFICIENT_STOCK: Correction exceeds available stock.");
  if (kind === "RETURN") {
    const source = findRecord(ctx.ledger, "TxnID", data.sourceTxnId);
    if (!source || source.Type !== "ISSUE" || source.Status === "VOID" || source.ProductID !== data.productId || source.LocationID !== loc) {
      throw new Error("VALIDATION: Select the original issue from this location.");
    }
    const returned = ctx.ledger.filter((l) => l.Type === "RETURN" && l.PORef === data.sourceTxnId && l.Status !== "VOID").reduce((s, l) => s + Number(l.QtyBase), 0);
    if (returned + qty > Number(source.QtyBase)) throw new Error("VALIDATION: Return exceeds the quantity originally issued.");
  }
  // VENDOR_RETURN: goods handed back to the vendor (point-of-receiving rejection, a standalone
  // return, or a QC edit discovered later) -- unlike RETURN (a technician handing unused stock
  // back), this reverses a RECEIPT, not an ISSUE, and carries the vendor's Invoice/Amount/GST so
  // the purchase tracker can show what's actually still payable. Capped at the order+product
  // level (sourceReceipt.PORef), not per-individual-receipt, so a product delivered across two
  // invoices on the same order still can't be over-returned.
  let vendorReturnPORef = "", vendorReturnInvoiceNo = "", vendorReturnAmount = 0, vendorReturnGst = 0;
  if (kind === "VENDOR_RETURN") {
    const source = findRecord(ctx.ledger, "TxnID", data.sourceTxnId);
    if (!source || source.Type !== "RECEIPT" || source.Status === "VOID" || source.ProductID !== data.productId || source.LocationID !== loc) {
      throw new Error("VALIDATION: Select the original delivery for this product at this location.");
    }
    vendorReturnPORef = String(source.PORef || "");
    vendorReturnInvoiceNo = String(source.InvoiceNo || "");
    const receivedTotal = ctx.ledger.filter((l) => l.Type === "RECEIPT" && l.Status !== "VOID" && l.ProductID === data.productId && String(l.PORef || "") === vendorReturnPORef).reduce((s, l) => s + Number(l.QtyBase), 0);
    const returnedTotal = ctx.ledger.filter((l) => l.Type === "VENDOR_RETURN" && l.Status !== "VOID" && l.ProductID === data.productId && String(l.PORef || "") === vendorReturnPORef).reduce((s, l) => s + Number(l.QtyBase), 0);
    if (returnedTotal + qtyBase > receivedTotal) throw new Error("VALIDATION: Return exceeds the quantity received on this order.");
    const sourceQty = Number(source.QtyBase) || 0;
    const ratio = sourceQty > 0 ? qtyBase / sourceQty : 0;
    const defaultAmount = Math.round(Number(source.Amount || 0) * ratio * 100) / 100;
    const defaultGst = Math.round(Number(source.GSTAmount || 0) * ratio * 100) / 100;
    vendorReturnAmount = data.amount === "" || data.amount === undefined || data.amount === null ? defaultAmount : Number(data.amount);
    vendorReturnGst = data.gstAmount === "" || data.gstAmount === undefined || data.gstAmount === null ? defaultGst : Number(data.gstAmount);
    if (!isFinite(vendorReturnAmount) || vendorReturnAmount < 0) throw new Error("VALIDATION: Enter a valid deductible amount.");
    if (!isFinite(vendorReturnGst) || vendorReturnGst < 0) throw new Error("VALIDATION: Enter a valid GST amount.");
  }
  // DISTRIBUTION: stock given to someone outside the studio network (Marketing, a doctor, a
  // one-off recipient) -- a one-sided deduction, not a two-sided handover, since there is no
  // second location to recount and confirm it at, and it should never read as a "transfer" in
  // city-based reporting.
  let recipientName = "";
  if (kind === "DISTRIBUTION") {
    const recipient = ctx.lists.find((v) => v.Type === "RECIPIENT" && v.Code === data.recipientId && isTruthy(v.Active));
    if (!recipient) throw new Error("VALIDATION: Select who received this.");
    recipientName = String(recipient.Name);
  }
  const id = nextId("TXN");
  const record: Record<string, unknown> = {
    TxnID: id, Date: dateToSerial(resolveTxnDate(data)), Type: kind, Direction: direction, ProductID: data.productId,
    Qty: qty, UOM: uom, QtyBase: qtyBase, LocationID: loc,
    PORef: kind === "VENDOR_RETURN" ? vendorReturnPORef : (data.sourceTxnId || ""),
    Actor: actor, Status: "POSTED",
    Notes: kind === "DISTRIBUTION" ? `Given to: ${recipientName}${data.notes ? ` | ${data.notes}` : ""}`
      : kind === "VENDOR_RETURN" ? `Returned against ${data.sourceTxnId}${data.notes ? ` | ${data.notes}` : ""}`
        : data.notes,
    ProductName: product.Name,
  };
  if (kind === "DISTRIBUTION") {
    await ensureColumn(token, "LEDGER", "RecipientID");
    record.RecipientID = data.recipientId;
  }
  if (kind === "VENDOR_RETURN") {
    record.InvoiceNo = vendorReturnInvoiceNo;
    record.Amount = vendorReturnAmount;
    record.GSTAmount = vendorReturnGst;
    record.TotalAmount = Math.round((vendorReturnAmount + vendorReturnGst) * 100) / 100;
  }
  await appendRow(token, "LEDGER", record);
  await auditWrite(token, actor, "stock.adjust", id, data);
  return { txnId: id, deductedAmount: kind === "VENDOR_RETURN" ? vendorReturnAmount + vendorReturnGst : undefined };
}

/** Shared receiver/destination validation for stock.handover (single and multi-line). Ported 1:1 from Ledger.gs. */
function validateHandoverDestination(ctx: Ctx, actor: string, data: Record<string, unknown>) {
  const fromLocationId = actorLocation(ctx, actor);
  const salonId = getConfig(ctx, "SalonFloorLocationID", "LOC-02");
  const toLocationId = String(data.toLocationId || salonId);
  const destination = ctx.lists.find((v) => v.Type === "LOCATION" && v.Code === toLocationId && isTruthy(v.Active) && v.Extra);
  if (!destination || toLocationId === fromLocationId) throw new Error("VALIDATION: Choose an active destination studio.");
  const receiver = findRecord(ctx.people, "UserID", data.toUserId);
  const senderUser = getUser(ctx, actor);
  const selfConfirming = !!(senderUser && receiver && receiver.UserID === senderUser.UserID);
  if (!receiver || !isTruthy(receiver.Active) || (appRole(receiver.Role) !== "ProductDistributor" && !selfConfirming)) throw new Error("VALIDATION: Select a receiver.");
  if (toLocationId !== salonId && String(receiver.LocationID).trim() !== toLocationId && !selfConfirming) {
    throw new Error(`VALIDATION: Select a receiver based at ${destination.Name}, or yourself if you will confirm it once it arrives.`);
  }
  return { fromLocationId, toLocationId };
}

/**
 * Satvik hands physical stock from receiving over to Hitesh. Two ledger rows sharing one
 * HandoverID, both PENDING_CONFIRM until processConfirmHandover flips them. Ported 1:1 from
 * Ledger.gs processStockHandover/processStockHandoverLines.
 */
async function handleStockHandover(token: string, actor: string, ctx: Ctx, data: Record<string, unknown>): Promise<unknown> {
  if (data.lines) return handleStockHandoverLines(token, actor, ctx, data);
  if (!data.productId) throw new Error("VALIDATION: No product selected.");
  const qty = Number(data.qty) || 0;
  if (qty <= 0) throw new Error("VALIDATION: Quantity must be greater than zero.");
  const product = getProduct(ctx, data.productId);
  if (!product) throw new Error(`UNKNOWN_PRODUCT: ${data.productId} is not in PRODUCTS.`);
  const { fromLocationId, toLocationId } = validateHandoverDestination(ctx, actor, data);
  positiveQuantity(qty, product, false);
  const available = availableBalance(ctx, data.productId, fromLocationId);
  if (qty > available) throw new Error(`INSUFFICIENT_STOCK: ${available} ${product.IssueUOM} sitting at ${fromLocationId}, tried to hand over ${qty}.`);

  const handoverId = nextId("HND");
  const now = dateToSerial(resolveTxnDate(data));
  await appendRow(token, "LEDGER", {
    TxnID: nextId("TXN"), Date: now, Type: "HANDOVER", Direction: -1, ProductID: data.productId, Qty: qty,
    UOM: product.IssueUOM, QtyBase: qty, LocationID: fromLocationId, HandoverID: handoverId,
    PersonID: data.toUserId || "", Actor: actor, Status: "PENDING_CONFIRM", Notes: data.notes || "",
    ProductName: product.Name,
  });
  await appendRow(token, "LEDGER", {
    TxnID: nextId("TXN"), Date: now, Type: "HANDOVER", Direction: 1, ProductID: data.productId, Qty: qty,
    UOM: product.IssueUOM, QtyBase: qty, LocationID: toLocationId, HandoverID: handoverId,
    PersonID: data.toUserId || "", Actor: actor, Status: "PENDING_CONFIRM", Notes: data.notes || "",
    ProductName: product.Name,
  });
  await auditWrite(token, actor, "stock.handover", handoverId, { productId: data.productId, qty, fromLocationId, toLocationId });
  if (data.requestId) await updateRow(token, "REQUESTS", "RequestID", String(data.requestId), { Status: "SUPPLIED" });
  return { handoverId, qty, uom: product.IssueUOM };
}

/** Several products, one destination and one receiver. Ported 1:1 from Ledger.gs processStockHandoverLines. */
async function handleStockHandoverLines(token: string, actor: string, ctx: Ctx, data: Record<string, unknown>) {
  const lines = data.lines as Array<Record<string, unknown>> | undefined;
  if (!lines || !lines.length) throw new Error("VALIDATION: Add at least one product.");
  const { fromLocationId, toLocationId } = validateHandoverDestination(ctx, actor, data);

  const seen: Record<string, boolean> = {};
  const prepared = lines.map((line) => {
    if (!line.productId) throw new Error("VALIDATION: No product selected.");
    const product = getProduct(ctx, line.productId);
    if (!product || !isTruthy(product.Active)) throw new Error("UNKNOWN_PRODUCT: Select an active product.");
    if (seen[String(line.productId)]) throw new Error(`VALIDATION: ${product.Name} is already on this handover. Increase its quantity.`);
    seen[String(line.productId)] = true;
    const qty = positiveQuantity(line.qty, product, false);
    const available = availableBalance(ctx, line.productId, fromLocationId);
    if (qty > available) throw new Error(`INSUFFICIENT_STOCK: ${available} ${product.IssueUOM} sitting at ${fromLocationId}, tried to hand over ${qty} of ${product.Name}.`);
    return { product, productId: line.productId, qty, requestId: String(line.requestId || "").trim() };
  });

  const now = dateToSerial(resolveTxnDate(data));
  const ids: string[] = [];
  const handoverLedgerRows: Record<string, unknown>[] = [];
  for (const line of prepared) {
    const handoverId = nextId("HND");
    handoverLedgerRows.push({
      TxnID: nextId("TXN"), Date: now, Type: "HANDOVER", Direction: -1, ProductID: line.productId, Qty: line.qty,
      UOM: line.product.IssueUOM, QtyBase: line.qty, LocationID: fromLocationId, HandoverID: handoverId,
      PersonID: data.toUserId || "", Actor: actor, Status: "PENDING_CONFIRM", Notes: data.notes || "",
      ProductName: line.product.Name,
    }, {
      TxnID: nextId("TXN"), Date: now, Type: "HANDOVER", Direction: 1, ProductID: line.productId, Qty: line.qty,
      UOM: line.product.IssueUOM, QtyBase: line.qty, LocationID: toLocationId, HandoverID: handoverId,
      PersonID: data.toUserId || "", Actor: actor, Status: "PENDING_CONFIRM", Notes: data.notes || "",
      ProductName: line.product.Name,
    });
    ids.push(handoverId);
  }
  await appendRows(token, "LEDGER", handoverLedgerRows);
  const requestIdsToSupply = [...new Set(prepared.map((l) => l.requestId).filter(Boolean))];
  if (requestIdsToSupply.length) {
    await updateRowsBatch(
      token,
      "REQUESTS",
      "RequestID",
      requestIdsToSupply.map((reqId) => ({ keyValue: reqId, changes: { Status: "SUPPLIED" } }))
    );
  }
  await auditWrite(token, actor, "stock.handover", ids[0], { count: ids.length, fromLocationId, toLocationId });
  return { handoverIds: ids };
}

/**
 * Hitesh confirms a handover after his own recount. Ported from Ledger.gs processConfirmHandover,
 * with one deliberate drop: the source requires the two PENDING_CONFIRM rows to sit on physically
 * adjacent sheet rows (an artifact of writing them with one Range.setValues() call) and refuses
 * ("needs management review") otherwise. That adjacency has no business meaning and the Sheets
 * API has no equivalent single-range write anyway -- two independent appendRow calls creating a
 * handover's pair can legitimately land non-adjacent under concurrent writes from other actions.
 * This version keeps the real invariant (exactly one PENDING_CONFIRM row in each direction for
 * this HandoverID) and updates each row independently, verified immediately before writing.
 */
async function handleConfirmHandover(token: string, actor: string, ctx: Ctx, data: Record<string, unknown>) {
  const handoverId = String(data.handoverId || "").trim();
  if (!handoverId) throw new Error("VALIDATION: No handover selected.");
  const rows = ctx.ledger.filter((r) => String(r.HandoverID).trim() === handoverId);
  const incoming = rows.find((r) => Number(r.Direction) === 1);
  if (!incoming) throw new Error(`NOT_FOUND: No pending handover ${handoverId} to confirm.`);
  const expectedQty = Number(incoming.Qty);
  const expectedReceiverId = String(incoming.PersonID || "").trim();

  const actorUser = getUser(ctx, actor);
  const actorRole = appRole((actorUser || {}).Role);
  if (actorRole !== "Admin" && expectedReceiverId && String(actorUser?.UserID) !== expectedReceiverId) {
    throw new Error("FORBIDDEN: Only the selected receiver can confirm this handover.");
  }
  const countedQty = Number(data.countedQty);
  if (!isFinite(countedQty) || countedQty < 0) throw new Error("VALIDATION: Enter the quantity physically counted.");
  const isMismatch = Math.abs(countedQty - expectedQty) > 0.000001;

  const pending = rows.filter((r) => String(r.Status).trim() === "PENDING_CONFIRM");
  if (pending.length !== 2) throw new Error("VALIDATION: This handover is already decided or needs management review.");

  const confirmUpdates = pending
    .map((row) => {
      const changes: Record<string, unknown> = {};
      if (!isMismatch) changes.Status = "CONFIRMED";
      if (data.notes) changes.Notes = `${row.Notes ? `${row.Notes} | ` : ""}Receiver counted ${countedQty}: ${data.notes}`;
      return {
        keyValue: String(row.TxnID),
        changes,
        verify: (fresh: Row) => {
          if (String(fresh.Status).trim() !== "PENDING_CONFIRM") throw new Error("VALIDATION: This handover is already decided or needs management review.");
        },
      };
    })
    .filter((u) => Object.keys(u.changes).length > 0);
  await updateRowsBatch(token, "LEDGER", "TxnID", confirmUpdates);

  if (isMismatch) {
    await auditWrite(token, actor, "stock.confirmHandover.mismatch", handoverId, { expectedQty, countedQty, notes: data.notes || "" }, "REVIEW");
    throw new Error(`COUNT_MISMATCH: Satvik recorded ${expectedQty} but you counted ${countedQty}. The handover is still pending; add a note and resolve it together.`);
  }
  await auditWrite(token, actor, "stock.confirmHandover", handoverId, { rowsConfirmed: pending.length, countedQty, notes: data.notes || "" });
  return { handoverId, rowsConfirmed: pending.length };
}

/**
 * Only the sender can withdraw a still-unconfirmed handover. Receiver stock is unchanged.
 * Ported from Operations.gs processHandoverCancel, with the same adjacency drop as
 * handleConfirmHandover above, for the same reason.
 */
async function handleHandoverCancel(token: string, actor: string, ctx: Ctx, data: Record<string, unknown>) {
  const role = appRole((getUser(ctx, actor) || {}).Role);
  if (!String(data.notes || "").trim()) throw new Error("VALIDATION: Explain the cancellation.");
  const handoverId = String(data.handoverId || "");
  const matching = ctx.ledger.filter((r) => String(r.HandoverID) === handoverId && r.Type === "HANDOVER");
  if (matching.length !== 2 || matching.some((r) => r.Status !== "PENDING_CONFIRM")) throw new Error("VALIDATION: Only an unconfirmed handover can be cancelled.");
  if (role !== "Admin" && matching.some((r) => r.Actor !== actor)) throw new Error("FORBIDDEN: Only the sender can cancel.");
  await updateRowsBatch(
    token,
    "LEDGER",
    "TxnID",
    matching.map((row) => ({
      keyValue: String(row.TxnID),
      changes: { Status: "VOID", Notes: `${row.Notes || ""} | Cancelled: ${data.notes}` },
      verify: (fresh) => {
        if (String(fresh.Status) !== "PENDING_CONFIRM") throw new Error("VALIDATION: Only an unconfirmed handover can be cancelled.");
      },
    }))
  );
  await auditWrite(token, actor, "handover.cancel", handoverId, data);
  return { status: "CANCELLED" };
}

/**
 * Drive uploads from the service account hit Google's "Service Accounts do not have storage
 * quota" error -- a service account gets 0 bytes of personal Drive storage, and creating a
 * file in a folder merely shared with it (not a Shared Drive) still counts against that 0,
 * regardless of Editor access. Confirmed in production (2026-10-29). Until the folder moves to
 * a Shared Drive or the service account gets domain-wide delegation to act as a real user, a
 * photo-attached receipt falls back to Apps Script (which runs under the real deploying
 * account's quota), same as before Drive was ever ported. This check runs before any
 * read/write, so it's safe to throw even after beginOperation has marked the operation
 * STARTED: nothing has been written yet, and Code.gs's own OPERATIONS handling allows a FAILED
 * operation id to be retried.
 */
function assertNoPhotoAttached(data: Record<string, unknown>) {
  const hasPhoto = (v: unknown) => !!(v && typeof v === "object" && (v as Record<string, unknown>).base64);
  if (hasPhoto(data.photo) || hasPhoto(data.productPhoto)) throw new Error("DIRECT_WRITE_UNAVAILABLE: Action not yet ported.");
}

/** Records a delivery. Ported 1:1 from Ledger.gs processStockReceive (the no-photo path -- see assertNoPhotoAttached). */
async function handleStockReceive(token: string, actor: string, ctx: Ctx, data: Record<string, unknown>): Promise<unknown> {
  assertNoPhotoAttached(data);
  if (data.lines) return handleStockReceiveLines(token, actor, ctx, data);
  const headOfficeLocationId = getConfig(ctx, "HeadOfficeLocationID", "LOC-01");

  let order: ReturnType<typeof listPurchaseOrders>[number] | null = null;
  if (data.poId) {
    order = listPurchaseOrders(ctx).find((o) => o.orderId === data.poId) || null;
    if (!order || order.productId !== data.productId || order.vendorId !== data.vendorId || ["CANCELLED", "RECEIVED"].includes(order.status)) {
      throw new Error("VALIDATION: Select an open order matching product and vendor.");
    }
  }
  // An order's own chosen destination is the only source of truth for where it lands.
  const locationId = order ? String(order.deliveryLocationId) : String(data.locationId || headOfficeLocationId);
  if (!order && locationId === getConfig(ctx, "DispatchLocationID", "LOC-05")) throw new Error("VALIDATION: Dispatch is not a delivery destination.");
  if (!order && locationId !== headOfficeLocationId && !ctx.lists.some((v) => v.Type === "LOCATION" && v.Code === locationId && isTruthy(v.Active) && v.Extra)) {
    throw new Error("VALIDATION: Choose Head Office or an active studio to deliver to.");
  }
  if (locationId !== headOfficeLocationId && !["PurchaseCoordinator", "Admin"].includes(appRole((getUser(ctx, actor) || {}).Role))) {
    throw new Error("FORBIDDEN: Only purchasing or management can receive stock directly into a studio.");
  }
  if (!data.productId) throw new Error("VALIDATION: No product selected.");
  const product = getProduct(ctx, data.productId);
  if (!product) throw new Error(`UNKNOWN_PRODUCT: ${data.productId} is not in PRODUCTS.`);
  const qty = positiveQuantity(data.qty, product, false);
  if (qty <= 0) throw new Error("VALIDATION: Quantity must be greater than zero.");
  if (order) {
    if (qty > order.remaining) throw new Error("VALIDATION: Received quantity exceeds the outstanding order.");
    if (order.uom !== (product.PurchaseUOM || product.IssueUOM)) throw new Error("VALIDATION: Product units changed since ordering. Ask management to reconcile this order.");
  }

  const txnId = nextId("TXN");
  // Deliveries arrive in the purchase unit; the ledger stores issue units.
  const qtyBase = qty * (Number(product.ConvFactor) || 1);
  const amount = Number(data.amount) || qtyBase * (Number(product.Cost) || 0);
  await appendRow(token, "LEDGER", {
    TxnID: txnId, ReceiptID: txnId, Date: dateToSerial(resolveTxnDate(data)), Type: "RECEIPT", Direction: 1,
    ProductID: data.productId, Qty: qty, UOM: product.PurchaseUOM || product.IssueUOM, QtyBase: qtyBase,
    LocationID: locationId, CategoryID: data.categoryId || "", VendorID: data.vendorId || "", PORef: data.poId || "",
    InvoiceNo: data.invoiceNo || "", Amount: amount, BillPhotoURL: "", ProductPhotoURL: "",
    ReceivedByUserId: data.receivedByUserId || "", Actor: actor, Status: "RECEIVED",
    Notes: [String(data.notes || "").trim(), data.receivedByName ? `Received by: ${String(data.receivedByName).trim()}` : ""].filter(Boolean).join(" | "),
    ProductName: product.Name, TotalAmount: amount,
  });

  // The price actually paid is the most current cost there is.
  if (data.amount && qtyBase > 0) {
    await updateRow(token, "PRODUCTS", "ProductID", String(data.productId), { Cost: amount / qtyBase });
  }
  await auditWrite(token, actor, "stock.receive", txnId, data);
  return { txnId, qtyBase, uom: product.IssueUOM, billUrl: "", billFileId: "", billViewUrl: "", productPhotoUrl: "" };
}

/** One vendor bill, many products. Ported 1:1 from Ledger.gs processStockReceiveLines (the no-photo path -- see assertNoPhotoAttached). */
async function handleStockReceiveLines(token: string, actor: string, ctx: Ctx, data: Record<string, unknown>) {
  assertNoPhotoAttached(data);
  const headOfficeLocationId = getConfig(ctx, "HeadOfficeLocationID", "LOC-01");
  if (data.poId) throw new Error("VALIDATION: A multi-product bill cannot be tied to one order.");
  if (!data.vendorId || !ctx.lists.some((v) => v.Type === "VENDOR" && v.Code === data.vendorId && isTruthy(v.Active))) throw new Error("VALIDATION: Select a vendor.");
  const lines = data.lines as Array<Record<string, unknown>> | undefined;
  if (!lines || !lines.length) throw new Error("VALIDATION: Add at least one product.");
  const linked = lines.some((l) => !!l.poId);
  if (linked && lines.some((l) => !l.poId)) throw new Error("VALIDATION: Receive ordered and unordered products separately.");
  const orders = linked ? listPurchaseOrders(ctx) : [];
  const seenOrders: Record<string, boolean> = {};

  const locationId = String(data.locationId || headOfficeLocationId);
  if (locationId === getConfig(ctx, "DispatchLocationID", "LOC-05")) throw new Error("VALIDATION: Dispatch is not a delivery destination.");
  if (locationId !== headOfficeLocationId && !ctx.lists.some((v) => v.Type === "LOCATION" && v.Code === locationId && isTruthy(v.Active) && v.Extra)) {
    throw new Error("VALIDATION: Choose Head Office or an active studio to deliver to.");
  }
  if (locationId !== headOfficeLocationId && !["PurchaseCoordinator", "Admin"].includes(appRole((getUser(ctx, actor) || {}).Role))) {
    throw new Error("FORBIDDEN: Only purchasing or management can receive stock directly into a studio.");
  }

  const prepared = lines.map((line) => {
    if (!line.productId) throw new Error("VALIDATION: No product selected.");
    const product = getProduct(ctx, line.productId);
    if (!product) throw new Error(`UNKNOWN_PRODUCT: ${line.productId} is not in PRODUCTS.`);
    const qty = positiveQuantity(line.qty, product, false);
    let order: ReturnType<typeof listPurchaseOrders>[number] | null = null;
    if (linked) {
      if (seenOrders[String(line.poId)]) throw new Error("VALIDATION: An order can appear only once per receipt.");
      seenOrders[String(line.poId)] = true;
      order = orders.find((o) => o.orderId === line.poId) || null;
      if (!order || order.productId !== line.productId || order.vendorId !== data.vendorId || ["CANCELLED", "RECEIVED"].includes(order.status)) {
        throw new Error("VALIDATION: Select an open order matching product and vendor. Refresh the orders.");
      }
      if (qty > order.remaining) throw new Error(`VALIDATION: Received quantity exceeds the outstanding order for ${product.Name}. Refresh the orders.`);
      if (order.uom !== (product.PurchaseUOM || product.IssueUOM)) throw new Error("VALIDATION: Product units changed since ordering. Ask management to reconcile this order.");
    }
    const qtyBase = qty * (Number(product.ConvFactor) || 1);
    const rawAmount = line.amount;
    const hasAmount = rawAmount !== "" && rawAmount !== undefined && rawAmount !== null;
    const amount = hasAmount ? Number(rawAmount) : 0;
    if (!isFinite(amount) || amount < 0) throw new Error("VALIDATION: Enter a valid amount.");
    const gst = line.gstPercent === "" || line.gstPercent === undefined || line.gstPercent === null ? "" : Number(line.gstPercent);
    if (gst !== "" && (!isFinite(gst) || gst < 0 || gst > 28)) throw new Error("VALIDATION: GST must be between 0 and 28.");
    return { product, productId: line.productId, qty, qtyBase, amount, hasAmount, gst, poId: order ? order.orderId : "", locationId: order ? order.deliveryLocationId : locationId };
  });

  const discounted = data.discountedAmount === "" || data.discountedAmount === undefined || data.discountedAmount === null ? "" : Number(data.discountedAmount);
  if (discounted !== "" && (!isFinite(discounted) || discounted < 0)) throw new Error("VALIDATION: Enter a valid discounted price.");

  const firstTxn = nextId("TXN");
  const now = dateToSerial(resolveTxnDate(data));
  const rows = prepared.map((line, i) => {
    const amount = line.poId && !line.hasAmount ? line.qtyBase * (Number(line.product.Cost) || 0) : line.amount;
    const gst = line.gst;
    const gstAmount = gst === "" ? "" : Math.round(amount * Number(gst)) / 100;
    return {
      TxnID: i === 0 ? firstTxn : nextId("TXN"), ReceiptID: firstTxn, Date: now, Type: "RECEIPT", Direction: 1,
      ProductID: line.productId, Qty: line.qty, UOM: line.product.PurchaseUOM || line.product.IssueUOM, QtyBase: line.qtyBase,
      LocationID: line.locationId, PORef: line.poId, VendorID: data.vendorId, InvoiceNo: data.invoiceNo || "",
      Amount: amount, GSTPercent: gst, GSTAmount: gstAmount,
      BillPhotoURL: "", ReceivedByUserId: data.receivedByUserId || "", Actor: actor, Status: "RECEIVED",
      Notes: [String(data.notes || "").trim(), data.receivedByName ? `Received by: ${String(data.receivedByName).trim()}` : "", discounted === "" ? "" : `Discounted price ₹${discounted}`].filter(Boolean).join(" | "),
      ProductName: line.product.Name, TotalAmount: amount + (gstAmount === "" ? 0 : Number(gstAmount)),
    };
  });
  await appendRows(token, "LEDGER", rows);
  const costUpdates = new Map<string, number>();
  for (const line of prepared) {
    if (line.hasAmount && line.qtyBase > 0) costUpdates.set(String(line.productId), line.amount / line.qtyBase);
  }
  if (costUpdates.size) {
    await updateRowsBatch(
      token,
      "PRODUCTS",
      "ProductID",
      [...costUpdates.entries()].map(([productId, Cost]) => ({ keyValue: productId, changes: { Cost } }))
    );
  }
  await auditWrite(token, actor, "stock.receive", firstTxn, data);
  return { txnIds: rows.map((r) => r.TxnID), billUrl: "" };
}

/** Code.gs's stock.receiveOrders dispatch requires every line to carry a poId before ever reaching processStockReceiveLines. */
async function handleStockReceiveOrders(token: string, actor: string, ctx: Ctx, data: Record<string, unknown>) {
  const lines = data.lines as Array<Record<string, unknown>> | undefined;
  if (!Array.isArray(lines) || !lines.length || lines.some((l) => !l.poId)) throw new Error("VALIDATION: Select at least one outstanding order.");
  return handleStockReceiveLines(token, actor, ctx, data);
}

// ---------------------------------------------------------------- entry point

export const DIRECT_WRITE_ACTIONS = ["list.add", "person.add", "product.create", "product.setVendor", "product.editUnit", "product.delete", "product.restore", "order.create", "order.discardDraft", "order.cancel", "order.edit", "order.delete", "receipt.edit", "receipt.delete", "purchase.request", "purchase.approve", "purchase.approveMany", "opening.submit", "opening.approve", "stock.issue", "stock.adjust", "stock.handover", "stock.confirmHandover", "handover.cancel", "stock.receive", "stock.receiveOrders", "service.record"] as const;
export type DirectWriteAction = (typeof DIRECT_WRITE_ACTIONS)[number];

const WRITE_ROLES: Record<DirectWriteAction, string[]> = {
  "list.add": ["PurchaseCoordinator", "ProductDistributor", "Admin"],
  "person.add": ["PurchaseCoordinator", "ProductDistributor", "Admin"],
  "product.create": ["PurchaseCoordinator", "ProductDistributor", "Admin"],
  "product.setVendor": ["PurchaseCoordinator", "ProductDistributor", "Admin"],
  "product.editUnit": ["PurchaseCoordinator", "ProductDistributor", "Admin"],
  "product.delete": ["PurchaseCoordinator", "ProductDistributor", "Admin"],
  "product.restore": ["PurchaseCoordinator", "ProductDistributor", "Admin"],
  "order.create": ["PurchaseCoordinator", "Admin"],
  "order.discardDraft": ["PurchaseCoordinator", "Admin"],
  "order.cancel": ["PurchaseCoordinator", "Admin"],
  "order.edit": ["PurchaseCoordinator", "Admin"],
  "order.delete": ["PurchaseCoordinator", "Admin"],
  "receipt.edit": ["PurchaseCoordinator", "Admin"],
  "receipt.delete": ["PurchaseCoordinator", "Admin"],
  "purchase.request": ["PurchaseCoordinator", "ProductDistributor", "Admin"],
  "purchase.approve": ["PurchaseCoordinator", "Admin"],
  "purchase.approveMany": ["PurchaseCoordinator", "Admin"],
  "opening.submit": ["PurchaseCoordinator", "ProductDistributor", "Admin"],
  "opening.approve": ["Admin"],
  "stock.issue": ["PurchaseCoordinator", "ProductDistributor", "Admin"],
  "stock.adjust": ["PurchaseCoordinator", "ProductDistributor", "Admin"],
  "stock.handover": ["PurchaseCoordinator", "ProductDistributor", "Admin"],
  "stock.confirmHandover": ["PurchaseCoordinator", "ProductDistributor", "Admin"],
  "handover.cancel": ["PurchaseCoordinator", "Admin"],
  "stock.receive": ["PurchaseCoordinator", "Admin"],
  "stock.receiveOrders": ["PurchaseCoordinator", "Admin"],
  "service.record": ["PurchaseCoordinator", "ProductDistributor", "Admin"],
};

export async function writeDirect(action: DirectWriteAction, actor: string, data: Record<string, unknown>): Promise<unknown> {
  const roles = WRITE_ROLES[action];
  if (!roles) throw new Error("DIRECT_WRITE_UNAVAILABLE: Action not yet ported.");

  if (action === "stock.receive" || action === "stock.receiveOrders") {
    assertNoPhotoAttached(data);
  }

  const [token, ctx] = await Promise.all([getWriteAccessToken(), loadContext({ fresh: true })]);
  const user = getUser(ctx, actor);
  if (!user || !isTruthy(user.Active)) throw new Error("FORBIDDEN: Your account could not be found or is inactive.");
  if (!roles.includes(appRole(user.Role))) throw new Error("FORBIDDEN: This action is not available to your role.");

  const operationId = String(data.operationId || "");
  const begun = await beginOperation(token, operationId, actor, action);
  if (begun.cached !== undefined) return begun.cached;

  const audits: Promise<void>[] = [];
  return deferredAudits.run(audits, async () => {
    try {
      let result: unknown;
      switch (action) {
        case "list.add": result = await handleListAdd(token, actor, ctx, data); break;
        case "person.add": result = await handlePersonAdd(token, actor, ctx, data); break;
        case "product.create": result = await handleProductCreate(token, actor, ctx, data); break;
        case "product.setVendor": result = await handleProductSetVendor(token, actor, ctx, data); break;
        case "product.editUnit": result = await handleProductEditUnit(token, actor, ctx, data); break;
        case "product.delete": result = await handleProductDelete(token, actor, ctx, data); break;
        case "product.restore": result = await handleProductRestore(token, actor, ctx, data); break;
        case "order.create": result = await handleOrderCreate(token, actor, ctx, data); break;
        case "order.discardDraft": result = await handleOrderDiscardDraft(token, actor, ctx, data); break;
        case "order.cancel": result = await handleOrderCancel(token, actor, ctx, data); break;
        case "order.edit": result = await handleOrderEdit(token, actor, ctx, data); break;
        case "order.delete": result = await handleOrderDelete(token, actor, ctx, data); break;
        case "receipt.edit": result = await handleReceiptChange(token, actor, ctx, data, false); break;
        case "receipt.delete": result = await handleReceiptChange(token, actor, ctx, data, true); break;
        case "purchase.request": result = await handlePurchaseRequest(token, actor, ctx, data); break;
        case "purchase.approve": result = await handleDecidePurchaseRequest(token, actor, ctx, data); break;
        case "purchase.approveMany": result = await handleDecidePurchaseRequestMany(token, actor, ctx, data); break;
        case "opening.submit": result = await handleOpeningStockSubmit(token, actor, ctx, data); break;
        case "opening.approve": result = await handleOpeningStockApprove(token, actor, ctx, data); break;
        case "stock.issue": result = await handleStockIssue(token, actor, ctx, data); break;
        case "stock.adjust": result = await handleStockAdjustment(token, actor, ctx, data); break;
        case "stock.handover": result = await handleStockHandover(token, actor, ctx, data); break;
        case "stock.confirmHandover": result = await handleConfirmHandover(token, actor, ctx, data); break;
        case "handover.cancel": result = await handleHandoverCancel(token, actor, ctx, data); break;
        case "stock.receive": result = await handleStockReceive(token, actor, ctx, data); break;
        case "stock.receiveOrders": result = await handleStockReceiveOrders(token, actor, ctx, data); break;
        case "service.record": result = await handleServiceRecord(token, actor, ctx, data); break;
      }
      if (/^(product\.|list\.|person\.|stock\.receive)/.test(action)) invalidateStaticCache();
      await Promise.all([completeOperation(token, operationId, result, begun), ...audits]);
      return result;
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      const split = raw.indexOf(":");
      const coded = split > 0 && /^[A-Z_]+$/.test(raw.slice(0, split));
      await auditWrite(token, actor, action, "", raw, "FAILED");
      await Promise.all([
        failOperation(token, operationId, { error: coded ? raw.slice(0, split) : "HANDLER_ERROR", message: coded ? raw.slice(split + 1).trim() : raw }, begun),
        ...audits,
      ]);
      throw err;
    }
  });
}
