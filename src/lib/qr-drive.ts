/**
 * Stores each product's canonical QR label JPEG in Drive, link written into PRODUCTS' "QR Code"
 * column. One file per product, named "<Product Name> QR.jpg", kept up to date: regenerating a
 * product's label overwrites the same file (same Drive link) rather than creating a duplicate.
 *
 * Own token cache, like every other write module in this app (sheets-write.ts, sheets-fms.ts,
 * drive-write.ts) -- never shared, so one module's auth failure can't take another down.
 *
 * SERVER ONLY. GOOGLE_SERVICE_ACCOUNT_KEY must never reach the client.
 */
import { createSign } from "node:crypto";
import { requireEnv } from "./sheets-direct";

const QR_ROOT_FOLDER_NAME = "AHL Flow QR Labels";
const SHARED_DRIVE_PARAMS = "supportsAllDrives=true&includeItemsFromAllDrives=true";

let cachedToken: { token: string; exp: number } | null = null;

async function getToken(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && cachedToken.exp > now + 60) return cachedToken.token;
  const key = JSON.parse(Buffer.from(requireEnv("GOOGLE_SERVICE_ACCOUNT_KEY"), "base64").toString("utf8"));
  const b64url = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const unsigned = `${b64url({ alg: "RS256", typ: "JWT" })}.${b64url({
    iss: key.client_email, scope: "https://www.googleapis.com/auth/drive",
    aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3000,
  })}`;
  const sig = createSign("RSA-SHA256").update(unsigned).sign(key.private_key, "base64url");
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${sig}` }),
  });
  const json = await res.json();
  if (!json.access_token) throw new Error("DRIVE_AUTH_FAILED: Service account auth failed for Drive.");
  cachedToken = { token: json.access_token, exp: now + (Number(json.expires_in) || 3000) };
  return cachedToken.token;
}

async function driveFetch(token: string, path: string, init?: RequestInit) {
  const res = await fetch(`https://www.googleapis.com/drive/v3${path}`, {
    ...init, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(init?.headers || {}) }, cache: "no-store",
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`DRIVE_API_ERROR: ${json.error?.message || res.status}`);
  return json;
}

async function findFolder(token: string, name: string): Promise<string | null> {
  const q = `name = '${name.replace(/'/g, "\\'")}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
  const json = await driveFetch(token, `/files?q=${encodeURIComponent(q)}&fields=files(id,name)&${SHARED_DRIVE_PARAMS}&corpora=allDrives`);
  return json.files?.[0]?.id || null;
}

/** A bare service account has zero personal Drive storage, so creating a brand-new top-level
 * folder with no parent always fails with "Service Accounts do not have storage quota" --
 * every folder it creates must live inside a Shared Drive it already has access to. The same
 * Shared Drive that holds "AHL Flow Bills" (AHL-Flow-Master) is used here too, found by name
 * rather than a hardcoded id, same spirit as findFolder() above. */
async function getHomeSharedDriveId(token: string): Promise<string> {
  const json = await driveFetch(token, `/drives?fields=drives(id,name)`);
  const drive = (json.drives as { id: string; name: string }[] | undefined)?.find((d) => d.name === "AHL-Flow-Master");
  if (!drive) throw new Error("DRIVE_API_ERROR: Shared Drive 'AHL-Flow-Master' not found or not shared with the service account.");
  return drive.id;
}

async function createFolder(token: string, name: string, parentId: string): Promise<string> {
  const json = await driveFetch(token, `/files?fields=id&${SHARED_DRIVE_PARAMS}`, {
    method: "POST", body: JSON.stringify({ name, mimeType: "application/vnd.google-apps.folder", parents: [parentId] }),
  });
  return json.id;
}

let cachedRootFolderId: string | null = null;

async function getRootFolder(token: string): Promise<string> {
  if (cachedRootFolderId) return cachedRootFolderId;
  const found = await findFolder(token, QR_ROOT_FOLDER_NAME);
  cachedRootFolderId = found || (await createFolder(token, QR_ROOT_FOLDER_NAME, await getHomeSharedDriveId(token)));
  return cachedRootFolderId;
}

/** Exact, non-trashed filename match inside the QR root folder, so regenerating a label updates
 * the one file in place instead of leaving old copies behind under the same name. */
async function findExistingFile(token: string, rootId: string, name: string): Promise<string | null> {
  const q = `name = '${name.replace(/'/g, "\\'")}' and '${rootId}' in parents and trashed = false`;
  const json = await driveFetch(token, `/files?q=${encodeURIComponent(q)}&fields=files(id)&${SHARED_DRIVE_PARAMS}`);
  return json.files?.[0]?.id || null;
}

/** Older stored labels were PDFs, named "<Product Name> QR.pdf" -- when regenerating as JPEG
 * (a different file name), find and trash any leftover PDF(s) for this product so they don't
 * sit around orphaned once the "QR Code" column link moves to the new JPEG file. */
async function trashStaleFiles(token: string, rootId: string, productName: string, keepName: string): Promise<void> {
  const base = productName.replace(/[\\/:*?"<>|]+/g, " ").trim().slice(0, 150).replace(/'/g, "\\'");
  const q = `name contains '${base} QR.' and '${rootId}' in parents and trashed = false`;
  const json = await driveFetch(token, `/files?q=${encodeURIComponent(q)}&fields=files(id,name)&${SHARED_DRIVE_PARAMS}`);
  const stale = (json.files as { id: string; name: string }[] | undefined)?.filter((f) => f.name !== keepName) || [];
  await Promise.all(stale.map((f) => driveFetch(token, `/files/${f.id}?${SHARED_DRIVE_PARAMS}`, { method: "PATCH", body: JSON.stringify({ trashed: true }) })));
}

async function setAnyoneReader(token: string, fileId: string): Promise<void> {
  try {
    await driveFetch(token, `/files/${fileId}/permissions?supportsAllDrives=true`, { method: "POST", body: JSON.stringify({ role: "reader", type: "anyone" }) });
  } catch (err) {
    console.warn(`Could not set link sharing on ${fileId}:`, err);
  }
}

/** A file name can't carry Drive/filesystem-hostile characters -- strip them rather than fail. */
function safeFileName(productName: string): string {
  return `${productName.replace(/[\\/:*?"<>|]+/g, " ").trim().slice(0, 150)} QR.jpg`;
}

export interface SavedQrLabel { fileId: string; url: string }

/** Creates (or, if a same-named file already exists, overwrites) this product's QR label JPEG,
 * returning its Drive view link -- what gets written into PRODUCTS' "QR Code" column. */
export async function saveQrLabelImage(productName: string, imageBytes: Uint8Array): Promise<SavedQrLabel> {
  const token = await getToken();
  const rootId = await getRootFolder(token);
  const name = safeFileName(productName);
  const existingId = await findExistingFile(token, rootId, name);
  await trashStaleFiles(token, rootId, productName, name);
  const bytes = Buffer.from(imageBytes);

  if (existingId) {
    await fetch(`https://www.googleapis.com/upload/drive/v3/files/${existingId}?uploadType=media&${SHARED_DRIVE_PARAMS}`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "image/jpeg" },
      body: bytes as unknown as BodyInit,
      cache: "no-store",
    });
    return { fileId: existingId, url: `https://drive.google.com/file/d/${existingId}/view` };
  }

  const boundary = `ahlflow_${Date.now()}`;
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name, parents: [rootId] })}\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Type: image/jpeg\r\n\r\n`),
    bytes,
    Buffer.from(`\r\n--${boundary}--`),
  ]);
  const res = await fetch(`https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id&${SHARED_DRIVE_PARAMS}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": `multipart/related; boundary=${boundary}` },
    body: body as unknown as BodyInit,
    cache: "no-store",
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`DRIVE_API_ERROR: ${json.error?.message || res.status}`);
  await setAnyoneReader(token, json.id);
  return { fileId: json.id, url: `https://drive.google.com/file/d/${json.id}/view` };
}
