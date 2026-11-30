"use client";

/**
 * Browser-side counterpart to src/lib/api.ts.
 *
 * Client components call this; it hits the same-origin /api/gas route handler,
 * which authenticates the session, injects `actor`, and performs the HMAC
 * signing on the server. No secret ever reaches the bundle.
 */

import type { ApiResult, AppsScriptAction } from "@/lib/api";

export type { ApiResult };

/** Strips preview dataUrl from anywhere in the payload before transmission. */
function cleanPayload(value: unknown): unknown {
  if (!value || typeof value !== "object") return value;
  if (value instanceof Date) return value;
  if (Array.isArray(value)) return value.map(cleanPayload);
  if (value.constructor && value.constructor !== Object) return value;
  const obj = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === "dataUrl") continue; // Strip preview dataUrl: never needed by backend
    out[k] = cleanPayload(v);
  }
  return out;
}

/** Generates a compact dedupe key without storing massive base64 strings in sessionStorage. */
function getDedupeKey(action: string, data: unknown): string {
  try {
    const sanitized = JSON.stringify(data, (key, value) => {
      if (key === "dataUrl") return undefined;
      if (key === "base64" && typeof value === "string") {
        return `[b64:${value.length}]`;
      }
      return value;
    });
    return `ahl-submit:${action}:${sanitized}`;
  } catch {
    return `ahl-submit:${action}`;
  }
}

export async function postAction<TResponse = unknown>(
  action: AppsScriptAction,
  data: unknown
): Promise<ApiResult<TResponse>> {
  const mutation = action !== 'auth.login' && !/\.(read|list)$/.test(action);
  if (!navigator.onLine) return { ok:false, error:'OFFLINE', message:'Connect to the internet to view or change live stock.' };
  const key = getDedupeKey(action, data);
  let operationId = '';
  try {
    if (mutation) {
      try {
        operationId = sessionStorage.getItem(key) || crypto.randomUUID();
        sessionStorage.setItem(key, operationId);
      } catch {
        operationId = crypto.randomUUID();
      }
    }
    const cleanData = cleanPayload(mutation ? { ...(data as object), operationId } : data);
    const res = await fetch("/api/gas", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, data: cleanData }),
    });

    const parsed = (await res.json()) as ApiResult<TResponse>;
    if (mutation && (parsed.ok || !['TIMEOUT','NETWORK_ERROR','BAD_GATEWAY','OUTCOME_UNKNOWN'].includes(parsed.error))) {
      try { sessionStorage.removeItem(key); } catch {}
    }
    return parsed;
  } catch (err) {
    return {
      ok: false,
      error: "NETWORK_ERROR",
      message:
        err instanceof Error
          ? err.message
          : "Could not reach the server. Check your connection.",
    };
  }
}
