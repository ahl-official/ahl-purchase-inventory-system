/**
 * Direct Google Sheets integration for Hitesh's combined salon stock -- a
 * TAB ("Salon Stock") inside the main AHL Flow spreadsheet (GOOGLE_SHEET_ID),
 * written with its own write-scope token cache, same pattern as
 * sheets-write.ts.
 *
 * Rows arrive here from two external, unrelated IMS spreadsheets (AHL mens
 * hair patches, ALC womens extensions) via a small Apps Script bridge on
 * each of those sheets (see salon-handover/ at the repo root) -- this app
 * never writes a new row, only reads them and updates a row's Status/Notes
 * once Hitesh hands a piece to a client or returns it.
 *
 * SERVER ONLY. GOOGLE_SERVICE_ACCOUNT_KEY must never reach the client.
 */
import { createSign } from "node:crypto";
import { requireEnv, loadContext, getUser, appRole, isTruthy } from "./sheets-direct";

const SALON_TAB = "AHL & ALC In/Out";
const SALON_ROLES = ["PurchaseCoordinator", "ProductDistributor", "Admin"];
const STATUS_OPTIONS = ["In Salon Stock", "Handed to Desk", "Returned to HQ"] as const;

// ---------------------------------------------------------------- auth (own write-scope cache)

let cachedSalonToken: { token: string; exp: number } | null = null;

async function getSalonToken(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  if (cachedSalonToken && cachedSalonToken.exp > now + 60) return cachedSalonToken.token;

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
  if (!json.access_token) throw new Error("SALON_AUTH_FAILED: Service account auth failed for the salon stock tab.");
  cachedSalonToken = { token: json.access_token, exp: now + (Number(json.expires_in) || 3000) };
  return cachedSalonToken.token;
}

async function salonFetch(token: string, path: string, init?: RequestInit) {
  const sheetId = requireEnv("GOOGLE_SHEET_ID");
  const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(init?.headers || {}) },
    cache: "no-store",
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`SALON_SHEETS_API_ERROR: ${json.error?.message || res.status}`);
  return json;
}

// ---------------------------------------------------------------- row I/O

type SalonCell = string | number;
interface SalonRow { rowNumber: number; data: Record<string, SalonCell>; }

async function readHeaders(token: string): Promise<string[]> {
  const json = await salonFetch(token, `/values/${encodeURIComponent(SALON_TAB)}!A1:K1?valueRenderOption=UNFORMATTED_VALUE`);
  return ((json.values?.[0] as unknown[]) || []).map((h) => String(h ?? "").trim());
}

async function readRows(token: string, headers: string[]): Promise<SalonRow[]> {
  const json = await salonFetch(token, `/values/${encodeURIComponent(SALON_TAB)}!A2:K?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=SERIAL_NUMBER`);
  const values: unknown[][] = json.values || [];
  return values.map((r, i) => {
    const data: Record<string, SalonCell> = {};
    headers.forEach((h, ci) => { if (h) data[h] = ((r as unknown[])[ci] as SalonCell) ?? ""; });
    return { rowNumber: 2 + i, data };
  });
}

function colLetter(n: number): string {
  let s = "";
  while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

function colFor(headers: string[], name: string): string {
  const idx = headers.indexOf(name);
  if (idx < 0) throw new Error(`SALON_SCHEMA_ERROR: "${SALON_TAB}" has no column '${name}'.`);
  return colLetter(idx + 1);
}

async function writeCells(token: string, headers: string[], rowNumber: number, values: Record<string, unknown>): Promise<void> {
  const data = Object.entries(values).map(([column, value]) => ({
    range: `${SALON_TAB}!${colFor(headers, column)}${rowNumber}`,
    values: [[value]],
  }));
  await salonFetch(token, "/values:batchUpdate", { method: "POST", body: JSON.stringify({ valueInputOption: "RAW", data }) });
}

function findRowByRecordId(rows: SalonRow[], recordId: string): SalonRow {
  const target = String(recordId).trim().toLowerCase();
  const row = rows.find((r) => String(r.data["Record ID"] || "").trim().toLowerCase() === target);
  if (!row) throw new Error("NOT_FOUND: Salon stock record not found.");
  return row;
}

// ---------------------------------------------------------------- shape returned to the UI

const IST_OFFSET_MS = 330 * 60 * 1000;
function serialToIso(v: SalonCell): string {
  if (!v) return "";
  const n = Number(v);
  if (!isFinite(n)) return String(v);
  const d = new Date(Math.round((n - 25569) * 86400000) - IST_OFFSET_MS);
  return isNaN(d.getTime()) ? "" : d.toISOString();
}

export interface SalonStockRow {
  recordId: string; receivedDate: string; sourceSystem: string; uniqueId: string; skuCode: string;
  clientName: string; contactNumber: string; orderNo: string; status: string; qrCode: string; notes: string;
}

function mapRow(row: SalonRow): SalonStockRow {
  const d = row.data;
  return {
    recordId: String(d["Record ID"] || ""), receivedDate: serialToIso(d["Received Date"]),
    sourceSystem: String(d["Source System"] || ""), uniqueId: String(d["Unique ID"] || ""),
    skuCode: String(d["SKU Code"] || ""), clientName: String(d["Client Name"] || ""),
    contactNumber: String(d["Contact Number"] || ""), orderNo: String(d["Order No"] || ""),
    status: String(d["Status"] || ""), qrCode: String(d["QR Code"] || ""), notes: String(d["Notes"] || ""),
  };
}

// ---------------------------------------------------------------- handlers

async function handleSalonUpdateStatus(token: string, headers: string[], rows: SalonRow[], data: Record<string, unknown>) {
  const status = String(data.status || "");
  if (!(STATUS_OPTIONS as readonly string[]).includes(status)) throw new Error("VALIDATION: Choose a valid status.");
  const row = findRowByRecordId(rows, String(data.recordId || ""));
  await writeCells(token, headers, row.rowNumber, { Status: status, Notes: String(data.notes ?? row.data["Notes"] ?? "").trim() });
  return { recordId: row.data["Record ID"] };
}

// ---------------------------------------------------------------- entry points

export const DIRECT_SALON_READ_ACTIONS = ["salon.list"] as const;
export type DirectSalonReadAction = (typeof DIRECT_SALON_READ_ACTIONS)[number];
export const DIRECT_SALON_WRITE_ACTIONS = ["salon.updateStatus"] as const;
export type DirectSalonWriteAction = (typeof DIRECT_SALON_WRITE_ACTIONS)[number];

/** Salon stock has no PEOPLE/role concept of its own -- role comes from the main sheet's PEOPLE tab, same as FMS. */
async function requireSalonUser(actor: string): Promise<void> {
  const ctx = await loadContext();
  const user = getUser(ctx, actor);
  if (!user || !isTruthy(user.Active)) throw new Error("FORBIDDEN: Your account could not be found or is inactive.");
  if (!SALON_ROLES.includes(appRole(user.Role))) throw new Error("FORBIDDEN: This action is not available to your role.");
}

export async function readSalon(action: DirectSalonReadAction, actor: string): Promise<SalonStockRow[]> {
  await requireSalonUser(actor);
  const token = await getSalonToken();
  void action;
  const headers = await readHeaders(token);
  const rows = await readRows(token, headers);
  return rows.filter((r) => String(r.data["Record ID"] || "").trim()).map(mapRow).reverse();
}

export async function writeSalon(action: DirectSalonWriteAction, actor: string, data: Record<string, unknown>): Promise<unknown> {
  await requireSalonUser(actor);
  const token = await getSalonToken();
  const headers = await readHeaders(token);
  const rows = await readRows(token, headers);
  switch (action) {
    case "salon.updateStatus": return handleSalonUpdateStatus(token, headers, rows, data);
  }
}
