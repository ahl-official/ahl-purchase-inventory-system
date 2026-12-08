# Hitesh Salon Stock — handover bridge

The AHL mens and ALC womens IMS sheets are untouched so far — the `.gs`
file here is still only a local text file, not pasted into either
sheet's Apps Script editor yet. The app side is fully built and live
(see "App integration" below); only the Apps Script half still needs
installing on the two source sheets, per the steps at the bottom of
this file.

## Where the data lives

Salon stock is a tab, **"AHL & ALC In/Out"**, inside the main AHL Flow
app spreadsheet (`GOOGLE_SHEET_ID` in `.env.local` — the same
spreadsheet that holds PRODUCTS/PEOPLE/LEDGER etc.), not a separate
spreadsheet. There is no standalone "Hitesh spreadsheet" anymore — an
earlier version of this bridge created one, but it's been superseded
by this tab and is no longer used by the app or `source-handover.gs`.

## App integration

Built and live in AHL Flow: a "Salon Stock" tab in the app (next to
"Retail Sell FMS") visible to anyone logged in as a non-Head-Office
user (same role gate as FMS: PurchaseCoordinator/ProductDistributor/
Admin). It lists every row from the "AHL & ALC In/Out" sheet tab above,
lets Hitesh flip Status (`In Salon Stock` -> `Handed to Desk` /
`Returned to HQ`) and add notes, and links straight to each piece's QR
label. See `src/lib/sheets-salon.ts`, `src/components/salon-stock.tsx`,
and the `salon.*` wiring in `src/app/api/gas/route.ts` /
`src/lib/api.ts`.

The app never creates a row itself — only the Apps Script bridge below
does that, by reading the two source IMS sheets.

## What this does

Prashant (AHL mens) and Anthony (ALC womens) each already mark a piece as
transferred to a salon branch in their own `Transfer Logs` tab — that's
the existing, real signal that a piece is headed to Hitesh. This bridge:

1. Watches each source sheet's `Transfer Logs` tab automatically. The
   moment someone sets `Transferred To Branch` to a branch marked `Salon`
   in `Branch Master` (e.g. "Mumbai (Salon)"), the script fires on its
   own — no button needed.
2. It reads that row's Unique ID + SKU Code, looks up the piece's current
   Client Name / Contact / Order No from `Stock In Hand` (joined on
   Unique ID), and appends one row into the main app spreadsheet's
   "AHL & ALC In/Out" tab — tagged with which system it came from (AHL / ALC).
3. Nothing is deleted or changed in the source sheet. The source IMS stays
   exactly as it is today; this only reads from it.
4. Hitesh works entirely inside the AHL Flow app's "Salon Stock" tab (see
   App integration above). He flips a `Status` dropdown per row:
   `In Salon Stock` -> `Handed to Desk` / `Returned to HQ`. He never
   needs access to either source IMS, and never opens the raw Google
   Sheet directly.
5. A piece already present (same Source System + Unique ID, still
   `In Salon Stock`) is not re-added if the branch cell is edited again by
   mistake. A manual "Resend Selected Row to Hitesh" menu item is still
   there as a fallback, in case a row needs re-sending for some other
   reason (e.g. the automatic trigger was added after that row was
   already set).

## Files

- `source-handover.gs` — paste into **both** the AHL mens and ALC womens
  sheet's Apps Script editor. Only `SOURCE_SYSTEM` differs between the two
  copies ("AHL" / "ALC"). `HITESH_SHEET_ID` inside it points at the main
  AHL Flow app spreadsheet, `HITESH_TAB_NAME` is `"AHL & ALC In/Out"`.

The "AHL & ALC In/Out" tab itself (headers, Status dropdown, formatting
matching the rest of the spreadsheet) already exists in the main
spreadsheet — it was built directly, so there's no setup script to run
for it.

## Setup steps, once you're ready to go live

For **each** of the AHL mens and ALC womens sheets:
1. Open the sheet > Extensions > Apps Script.
2. Paste in `source-handover.gs`'s contents (set `SOURCE_SYSTEM` to `"AHL"`
   or `"ALC"` as appropriate).
3. In the Apps Script editor, click the clock icon (Triggers) > Add
   Trigger: function `onTransferLogsEdit`, event source "From
   spreadsheet", event type "On edit". Save, then approve the Google
   permission prompt once (it needs to write to the main app
   spreadsheet's "AHL & ALC In/Out" tab).

Nothing above has been done yet — say go and I'll walk through confirming
each step with you, or you can do it yourself from this file.
