/**
 * Paste this into: Extensions > Apps Script, on EACH of the AHL mens and
 * ALC womens IMS spreadsheets. Only SOURCE_SYSTEM differs between the two
 * copies. Nothing else in either spreadsheet is touched by this file --
 * it only reads "Transfer Logs", "Stock In Hand" and "Branch Master", and
 * writes to the "AHL & ALC In/Out" tab inside the main AHL Flow app spreadsheet.
 *
 * One-time setup after pasting (per sheet), required because writing to
 * another spreadsheet needs authorization a simple onEdit can't have:
 *   Apps Script editor > Triggers (clock icon) > Add Trigger
 *     Function: onTransferLogsEdit
 *     Event source: From spreadsheet
 *     Event type: On edit
 *   Save, then approve the permission prompt once.
 */

// Change to "ALC" when pasting into the womens sheet.
const SOURCE_SYSTEM = "AHL";

// The main AHL Flow app spreadsheet (same one with PRODUCTS/PEOPLE/LEDGER tabs).
const HITESH_SHEET_ID = "16LFKuCYPOk46dWalYXHcoDYuqPf6mn213pfSp0ukEe4";
const HITESH_TAB_NAME = "AHL & ALC In/Out";

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu("Hitesh Handover")
    .addItem("Resend Selected Row to Hitesh", "sendSelectedRowToHitesh")
    .addToUi();
}

/**
 * Installable trigger (see setup note above) -- fires on every edit to
 * this spreadsheet. Only acts when the edit lands in Transfer Logs'
 * "Transferred To Branch" column and the branch is a salon.
 */
function onTransferLogsEdit(e) {
  const sheet = e.range.getSheet();
  if (sheet.getName() !== "Transfer Logs") return;

  const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  const branchCol = headers.indexOf("Transferred To Branch") + 1;
  if (branchCol === 0) return;

  const editedRange = e.range;
  const touchesBranchCol =
    editedRange.getColumn() <= branchCol &&
    editedRange.getColumn() + editedRange.getNumColumns() - 1 >= branchCol;
  if (!touchesBranchCol) return;

  for (let r = editedRange.getRow(); r < editedRange.getRow() + editedRange.getNumRows(); r++) {
    if (r <= 1) continue;
    const branchName = sheet.getRange(r, branchCol).getValue();
    if (branchName && isSalonBranch(branchName)) {
      sendRowToHitesh(sheet, r, (msg) => SpreadsheetApp.getActiveSpreadsheet().toast(msg, "Hitesh Handover"));
    }
  }
}

function isSalonBranch(branchName) {
  const branchSheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName("Branch Master");
  if (!branchSheet) return false;
  const data = branchSheet.getRange(2, 1, Math.max(branchSheet.getLastRow() - 1, 0), 2).getValues();
  for (const [name, type] of data) {
    if (String(name).trim() === String(branchName).trim()) return String(type).trim() === "Salon";
  }
  return false;
}

/** Manual fallback -- same logic, for re-sending a row if the automatic trigger missed it. */
function sendSelectedRowToHitesh() {
  const ui = SpreadsheetApp.getUi();
  const sheet = SpreadsheetApp.getActiveSheet();
  if (sheet.getName() !== "Transfer Logs") {
    ui.alert('Select a row in the "Transfer Logs" tab first, then click this again.');
    return;
  }
  const rowIndex = SpreadsheetApp.getActiveRange().getRow();
  if (rowIndex <= 1) {
    ui.alert("Select a data row, not the header row.");
    return;
  }
  sendRowToHitesh(sheet, rowIndex, (msg) => ui.alert(msg));
}

/** Row -> {header: value}, using the sheet's own header row (row 1). */
function rowAsRecord(sheet, rowIndex) {
  const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  const values = sheet.getRange(rowIndex, 1, 1, sheet.getLastColumn()).getValues()[0];
  const record = {};
  headers.forEach((h, i) => { record[String(h).trim()] = values[i]; });
  return record;
}

/** First row in `sheet` whose Unique ID matches, read the same way as rowAsRecord. */
function findByUniqueId(sheet, uniqueId) {
  const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  const idCol = headers.indexOf("Unique ID");
  if (idCol === -1) return null;
  const data = sheet.getRange(2, 1, Math.max(sheet.getLastRow() - 1, 0), sheet.getLastColumn()).getValues();
  for (const row of data) {
    if (String(row[idCol]).trim() === String(uniqueId).trim()) {
      const record = {};
      headers.forEach((h, i) => { record[String(h).trim()] = row[i]; });
      return record;
    }
  }
  return null;
}

function sendRowToHitesh(sheet, rowIndex, notify) {
  const transfer = rowAsRecord(sheet, rowIndex);
  const uniqueId = String(transfer["Unique ID"] || "").trim();
  if (!uniqueId) {
    notify("Row " + rowIndex + " has no Unique ID -- nothing sent.");
    return;
  }

  // Transfer Logs often leaves Client Name/Contact/Order blank; Stock In Hand
  // has the piece's current client assignment, so fill in from there.
  const stockSheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName("Stock In Hand");
  const stock = stockSheet ? findByUniqueId(stockSheet, uniqueId) : null;

  const clientName = transfer["Client Name"] || (stock && stock["Client Name"]) || "";
  const contact = transfer["Contact Number"] || (stock && stock["Contact Number"]) || "";
  const orderNo = transfer["Order No"] || (stock && stock["Order No"]) || "";
  const qrCode = (stock && stock["QR Code"]) || "";
  const skuCode = transfer["SKU Code"] || (stock && stock["SKU Code"]) || "";

  const hiteshSheet = SpreadsheetApp.openById(HITESH_SHEET_ID).getSheetByName(HITESH_TAB_NAME);
  if (!hiteshSheet) {
    notify('Hitesh\'s spreadsheet has no "' + HITESH_TAB_NAME + '" tab yet. Run setupSheet() there first.');
    return;
  }

  if (alreadyInSalonStock(hiteshSheet, SOURCE_SYSTEM, uniqueId)) {
    notify(uniqueId + " is already in Hitesh's salon stock -- not sent again.");
    return;
  }

  hiteshSheet.appendRow([
    Utilities.getUuid(),   // Record ID
    new Date(),            // Received Date
    SOURCE_SYSTEM,         // Source System
    uniqueId,              // Unique ID
    skuCode,
    clientName,
    contact,
    orderNo,
    "In Salon Stock",      // Status
    qrCode,
    "",                     // Notes
  ]);

  notify(uniqueId + " sent to Hitesh's salon stock.");
}

function alreadyInSalonStock(hiteshSheet, sourceSystem, uniqueId) {
  const headers = hiteshSheet.getRange(1, 1, 1, hiteshSheet.getLastColumn()).getValues()[0];
  const sourceCol = headers.indexOf("Source System");
  const idCol = headers.indexOf("Unique ID");
  const statusCol = headers.indexOf("Status");
  if (sourceCol === -1 || idCol === -1 || statusCol === -1) return false;
  const data = hiteshSheet.getRange(2, 1, Math.max(hiteshSheet.getLastRow() - 1, 0), hiteshSheet.getLastColumn()).getValues();
  return data.some((row) =>
    String(row[sourceCol]).trim() === sourceSystem &&
    String(row[idCol]).trim() === uniqueId &&
    row[statusCol] === "In Salon Stock"
  );
}
