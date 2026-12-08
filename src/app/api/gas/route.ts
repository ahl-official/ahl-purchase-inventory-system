/**
 * Signed proxy to the Apps Script backend.
 *
 * Why this exists instead of signing in the browser:
 *   1. HMAC_SECRET is a shared secret. Anything shipped to the client is public,
 *      so signing client-side would hand every visitor the ability to forge writes.
 *   2. `actor` is the identity Apps Script trusts (isActiveUser gates on it). It is
 *      read from the NextAuth session here, so the client cannot impersonate anyone.
 *   3. A browser POST straight to script.google.com fails CORS preflight anyway.
 */

import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { callAppsScript, type AppsScriptAction } from "@/lib/api";
import { readDirect, DIRECT_READ_ACTIONS, type DirectReadAction } from "@/lib/sheets-direct";
import { writeDirect, DIRECT_WRITE_ACTIONS, type DirectWriteAction } from "@/lib/sheets-write";
import { readFms, writeFms, DIRECT_FMS_READ_ACTIONS, DIRECT_FMS_WRITE_ACTIONS, type DirectFmsReadAction, type DirectFmsWriteAction } from "@/lib/sheets-fms";
import { readSalon, writeSalon, DIRECT_SALON_READ_ACTIONS, DIRECT_SALON_WRITE_ACTIONS, type DirectSalonReadAction, type DirectSalonWriteAction } from "@/lib/sheets-salon";

/** fms.billTally alone chains loadContext() (the whole main sheet) + the FMS sheet's own
 * read/write + a multi-step Drive upload (JWT mint, folder lookups, the upload itself) --
 * easily 8-10 sequential round trips. Vercel's default serverless timeout (as low as 10s on
 * some plans) can kill that mid-flight on a slow connection, after the Drive upload already
 * succeeded but before the sheet write lands, looking exactly like "nothing saved". */
export const maxDuration = 60;

function isDirectReadAction(action: AppsScriptAction): action is DirectReadAction {
  return (DIRECT_READ_ACTIONS as readonly string[]).includes(action);
}
function isDirectWriteAction(action: AppsScriptAction): action is DirectWriteAction {
  return (DIRECT_WRITE_ACTIONS as readonly string[]).includes(action);
}
function isDirectFmsReadAction(action: AppsScriptAction): action is DirectFmsReadAction {
  return (DIRECT_FMS_READ_ACTIONS as readonly string[]).includes(action);
}
function isDirectFmsWriteAction(action: AppsScriptAction): action is DirectFmsWriteAction {
  return (DIRECT_FMS_WRITE_ACTIONS as readonly string[]).includes(action);
}
function isDirectSalonReadAction(action: AppsScriptAction): action is DirectSalonReadAction {
  return (DIRECT_SALON_READ_ACTIONS as readonly string[]).includes(action);
}
function isDirectSalonWriteAction(action: AppsScriptAction): action is DirectSalonWriteAction {
  return (DIRECT_SALON_WRITE_ACTIONS as readonly string[]).includes(action);
}

/** `CODE: message` -> {error, message}, the same split Code.gs does for a thrown handler error. */
function splitError(raw: string) {
  const i = raw.indexOf(":");
  const coded = i > 0 && /^[A-Z_]+$/.test(raw.slice(0, i));
  return coded ? { error: raw.slice(0, i), message: raw.slice(i + 1).trim() } : { error: "HANDLER_ERROR", message: raw };
}

// Which roles may invoke which action. Mirrors the middleware's route gating so
// a PurchaseCoordinator cannot issue stock by hand-crafting a fetch.
type SessionAction = Exclude<AppsScriptAction, "auth.login">;

function hasAttachedPhoto(data: unknown): boolean {
  if (!data || typeof data !== "object") return false;
  const d = data as Record<string, unknown>;
  const has = (v: unknown) => !!(v && typeof v === "object" && (v as Record<string, unknown>).base64);
  return has(d.photo) || has(d.productPhoto);
}

// Keep this in sync with the `roles` map in apps-script/Code.gs -- a role granted there but not
// here never reaches the backend at all (rejected here first), which is easy to miss since the
// automated tests call Apps Script directly and skip this route entirely.
const ACTION_ROLES: Record<SessionAction, string[]> = {
  "operations.read": ["PurchaseCoordinator", "ProductDistributor", "Admin"],
  "catalogue.read": ["PurchaseCoordinator", "ProductDistributor", "Admin"],
  "order.create": ["PurchaseCoordinator", "Admin"],
  "order.discardDraft": ["PurchaseCoordinator", "Admin"],
  "order.cancel": ["PurchaseCoordinator", "Admin"],
  "order.edit": ["PurchaseCoordinator", "Admin"],
  "order.delete": ["PurchaseCoordinator", "Admin"],
  "receipt.edit": ["PurchaseCoordinator", "Admin"],
  "receipt.delete": ["PurchaseCoordinator", "Admin"],
  "handover.cancel": ["PurchaseCoordinator", "Admin"],
  "stock.adjust": ["PurchaseCoordinator", "ProductDistributor", "Admin"],
  "product.create": ["PurchaseCoordinator", "ProductDistributor", "Admin"],
  "product.setVendor": ["PurchaseCoordinator", "ProductDistributor", "Admin"],
  "product.editUnit": ["PurchaseCoordinator", "ProductDistributor", "Admin"],
  "product.delete": ["PurchaseCoordinator", "ProductDistributor", "Admin"],
  "product.restore": ["PurchaseCoordinator", "ProductDistributor", "Admin"],
  "list.add": ["PurchaseCoordinator", "ProductDistributor", "Admin"],
  "person.add": ["PurchaseCoordinator", "ProductDistributor", "Admin"],
  "inventoryReport.read": ["PurchaseCoordinator", "Admin"],
  "stock.issue": ["PurchaseCoordinator", "ProductDistributor", "Admin"],
  "stock.receive": ["PurchaseCoordinator", "Admin"],
  "stock.receiveOrders": ["PurchaseCoordinator", "Admin"],
  // Hitesh can raise his own requests here; processPurchaseRequest on the
  // Apps Script side is what actually forces his rows to PENDING_APPROVAL
  // rather than letting him self-approve like Satvik can.
  "purchase.request": ["PurchaseCoordinator", "ProductDistributor", "Admin"],
  "purchase.approve": ["PurchaseCoordinator", "Admin"],
  "purchase.approveMany": ["PurchaseCoordinator", "Admin"],
  "stock.handover": ["PurchaseCoordinator", "ProductDistributor", "Admin"],
  "stock.confirmHandover": ["PurchaseCoordinator", "ProductDistributor", "Admin"],
  "handover.list": ["PurchaseCoordinator", "ProductDistributor", "Admin"],
  "opening.submit": ["PurchaseCoordinator", "ProductDistributor", "Admin"],
  "opening.list": ["PurchaseCoordinator", "ProductDistributor", "Admin"],
  "opening.approve": ["Admin"],
  "dashboard.read": ["PurchaseCoordinator", "ProductDistributor", "Admin"],
  "service.record": ["PurchaseCoordinator", "ProductDistributor", "Admin"],
  "fms.list": ["PurchaseCoordinator", "ProductDistributor", "Admin"],
  "fms.create": ["PurchaseCoordinator", "ProductDistributor", "Admin"],
  "fms.applied": ["PurchaseCoordinator", "ProductDistributor", "Admin"],
  "fms.billTally": ["PurchaseCoordinator", "ProductDistributor", "Admin"],
  "fms.investigate": ["PurchaseCoordinator", "ProductDistributor", "Admin"],
  "fms.return": ["PurchaseCoordinator", "ProductDistributor", "Admin"],
  "salon.list": ["PurchaseCoordinator", "ProductDistributor", "Admin"],
  "salon.updateStatus": ["PurchaseCoordinator", "ProductDistributor", "Admin"],
};

function isKnownAction(value: unknown): value is SessionAction {
  return typeof value === "string" && value in ACTION_ROLES;
}

export async function POST(request: Request) {
  const session = await auth();

  if (!session?.user?.email) {
    return NextResponse.json(
      { ok: false, error: "UNAUTHENTICATED", message: "Sign in to continue." },
      { status: 401 }
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { ok: false, error: "BAD_REQUEST", message: "Body must be JSON." },
      { status: 400 }
    );
  }

  const { action, data } = (body ?? {}) as { action?: unknown; data?: unknown };

  if (!isKnownAction(action)) {
    return NextResponse.json(
      { ok: false, error: "UNKNOWN_ACTION", message: `Action "${String(action)}" is not supported.` },
      { status: 400 }
    );
  }

  const role = session.user.role;
  if (!ACTION_ROLES[action].includes(role)) {
    return NextResponse.json(
      { ok: false, error: "FORBIDDEN", message: `Role ${role} may not perform ${action}.` },
      { status: 403 }
    );
  }

  // actor comes from the session, never from the request body.
  const actor = session.user.email;
  console.log(`[POST /api/gas] action=${action} actor=${actor}`);

  // Reads only: try Sheets directly first (no Apps Script round trip -- the slow part).
  // Any failure here (missing env, quota, a bug) falls straight back to the proven
  // Apps Script path below, so this can only make reads faster, never less reliable.
  if (isDirectReadAction(action)) {
    try {
      const data_ = await readDirect(action, actor, (data as Record<string, unknown>) ?? {});
      return NextResponse.json({ ok: true, data: data_ }, { status: 200 });
    } catch (err) {
      console.error(`[POST /api/gas] directRead failed for ${action}:`, err);
      const raw = err instanceof Error ? err.message : String(err);
      if (!raw.startsWith("DIRECT_READ_UNAVAILABLE")) {
        // A real business rejection (e.g. FORBIDDEN, VALIDATION) -- report it as-is,
        // same as Apps Script would, rather than silently retrying against Apps Script.
        return NextResponse.json({ ok: false, ...splitError(raw) }, { status: 200 });
      }
      // else: infra problem with the direct path itself -- fall through to Apps Script.
    }
  }

  // Mutations ported to the service-account write path: try it first, but unlike reads,
  // only an "action not yet ported" result falls back to Apps Script. Once writeDirect
  // has marked an operation STARTED, a failure is a real answer -- silently retrying a
  // mutation through a second path is a correctness risk reads don't have.
  // When a bill or product photo is attached, service-account direct write has no Drive
  // quota and always falls back to Apps Script. Bypassing directWrite upfront saves 5-8s of
  // loadContext, beginOperation, and audit roundtrips.
  const photoAttached = (action === "stock.receive" || action === "stock.receiveOrders") && hasAttachedPhoto(data);
  if (isDirectWriteAction(action) && !photoAttached) {
    try {
      const data_ = await writeDirect(action, actor, (data as Record<string, unknown>) ?? {});
      return NextResponse.json({ ok: true, data: data_ }, { status: 200 });
    } catch (err) {
      console.error(`[POST /api/gas] directWrite failed for ${action}:`, err);
      const raw = err instanceof Error ? err.message : String(err);
      if (!raw.startsWith("DIRECT_WRITE_UNAVAILABLE")) {
        return NextResponse.json({ ok: false, ...splitError(raw) }, { status: 200 });
      }
      // else: not yet ported -- fall through to Apps Script.
    }
  }

  // FMS actions live entirely in the separate Inventory_FMS spreadsheet (see sheets-fms.ts).
  // Apps Script has no concept of that sheet, so these never fall through to it -- any
  // failure here is the final answer, same as a direct write once it has started.
  if (isDirectFmsReadAction(action)) {
    try {
      const data_ = await readFms(action, actor);
      return NextResponse.json({ ok: true, data: data_ }, { status: 200 });
    } catch (err) {
      console.error(`[POST /api/gas] readFms failed for ${action}:`, err);
      const raw = err instanceof Error ? err.message : String(err);
      return NextResponse.json({ ok: false, ...splitError(raw) }, { status: 200 });
    }
  }
  if (isDirectFmsWriteAction(action)) {
    try {
      const data_ = await writeFms(action, actor, (data as Record<string, unknown>) ?? {});
      return NextResponse.json({ ok: true, data: data_ }, { status: 200 });
    } catch (err) {
      console.error(`[POST /api/gas] writeFms failed for ${action}:`, err);
      const raw = err instanceof Error ? err.message : String(err);
      return NextResponse.json({ ok: false, ...splitError(raw) }, { status: 200 });
    }
  }

  // Salon stock lives entirely in its own spreadsheet (see sheets-salon.ts), fed by an Apps
  // Script bridge on the AHL mens and ALC womens IMS sheets -- Apps Script here has no concept
  // of it, so these never fall through either.
  if (isDirectSalonReadAction(action)) {
    try {
      const data_ = await readSalon(action, actor);
      return NextResponse.json({ ok: true, data: data_ }, { status: 200 });
    } catch (err) {
      console.error(`[POST /api/gas] readSalon failed for ${action}:`, err);
      const raw = err instanceof Error ? err.message : String(err);
      return NextResponse.json({ ok: false, ...splitError(raw) }, { status: 200 });
    }
  }
  if (isDirectSalonWriteAction(action)) {
    try {
      const data_ = await writeSalon(action, actor, (data as Record<string, unknown>) ?? {});
      return NextResponse.json({ ok: true, data: data_ }, { status: 200 });
    } catch (err) {
      console.error(`[POST /api/gas] writeSalon failed for ${action}:`, err);
      const raw = err instanceof Error ? err.message : String(err);
      return NextResponse.json({ ok: false, ...splitError(raw) }, { status: 200 });
    }
  }

  console.log(`[POST /api/gas] calling Apps Script for ${action}`);
  const result = await callAppsScript({
    action,
    actor,
    data: data ?? {},
  });
  if (!result.ok) {
    console.error(`[POST /api/gas] callAppsScript failed for ${action}:`, result);
  }

  if (action === "stock.receiveOrders" && !result.ok && result.error === "UNKNOWN_ACTION") {
    return NextResponse.json({ ...result, message: "Order receiving needs the updated Apps Script backend. Ask the administrator to deploy it, then try again." }, { status: 200 });
  }

  // Always HTTP 200 for a business-level rejection; the client reads result.ok.
  // Reserved 4xx/5xx above are transport/authz failures the client cannot retry.
  return NextResponse.json(result, { status: 200 });
}
