// ============================================================================
// routes/file-upload-helper/variationUpload.js   (mounted at /batchvariation)
//
// Batch upload for Variation to Payments/Deductions.
//
//   GET  /template  Excel template: a Variations sheet to fill in (with drop-down
//                   lists), the payment types of this payroll class, and notes.
//   POST /upload    form field "file" (.xlsx, .xls or .csv). Each row holds
//                   Service No | Payment Type | Action (Add/Deduct) | Amount.
//
// A variation is a py_payded row with amtad = 'Add' or 'Deduct' and amt = the
// amount, as the single "Create New" form on the Variation page saves it.
//
// The upload is all or nothing: every row is checked first, and if any row is
// wrong nothing is saved and the reply lists each problem with its sheet and
// row number. Otherwise all rows are saved in one transaction:
//   - no row for that employee and payment type yet  → a new variation;
//   - the employee already has a variation of that type → its action and
//     amount are replaced (so a corrected file can simply be uploaded again);
//   - the employee has a regular payment/deduction of that type → error: a
//     variation would overwrite it.
// Rows are only accepted for active employees of the payroll class the user
// is working in, the same list the single form offers.
// ============================================================================

const express = require("express");
const router = express.Router();
const multer = require("multer");
const XLSX = require("xlsx");
const ExcelJS = require("exceljs");
const path = require("path");
const pool = require("../../config/db");
const verifyToken = require("../../middware/authentication");
const companySettings = require("../../controllers/helpers/companySettings");
const exportFilename = require("../../controllers/helpers/exportFilename");

const MAX_ROWS = 5000;
const MAX_FILE_MB = 5;
const TEMPLATE_ROWS = 1000;
const HEADER_ROW = 4; // banner on rows 1-2, as in the Payments/Deductions template

// Banner colours of this organisation's Excel templates (name and address
// come from the Company Profile).
const BRAND = {
  dark: "FF1F4E78",
  header: "FF2E5C8A",
};

// A variation's amtad is a word; a regular payment's amtad is a number or empty
// (the same test the variation list uses).
const isVariation = (amtad) => {
  const v = String(amtad ?? "").trim();
  return v !== "" && !["n/a", "null", "0", "0.0", "0.00"].includes(v.toLowerCase()) && /[^0-9.,]/.test(v);
};

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_MB * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || "").toLowerCase();
    if ([".xlsx", ".xls", ".csv"].includes(ext)) return cb(null, true);
    cb(new Error("Only .xlsx, .xls and .csv files can be uploaded"));
  },
});

function receiveFile(req, res, next) {
  upload.single("file")(req, res, (err) => {
    if (!err) return next();
    const message =
      err.code === "LIMIT_FILE_SIZE" ? `The file is larger than ${MAX_FILE_MB} MB` : err.message || "Upload failed";
    res.status(400).json({ success: false, error: message });
  });
}

// The database chosen for this user is kept in an async context that a file
// upload's stream callbacks can lose; run the handler inside it again.
function inUserSession(handler) {
  return (req, res) => {
    const ctx = pool._getSessionContext ? pool._getSessionContext() : null;
    const run = () =>
      Promise.resolve(handler(req, res)).catch((err) => {
        console.error("❌ [batchvariation]", err);
        if (!res.headersSent) res.status(500).json({ success: false, error: err.message || "Server error" });
      });
    return ctx && req.session_id ? ctx.run(req.session_id, run) : run();
  };
}

/** The payroll class code of the database the user is working in. */
async function currentClass(req) {
  const db = pool.getCurrentDatabase(String(req.user_id));
  if (!db) return { db: null, code: null };
  const [rows] = await pool.query("SELECT classcode, classname FROM py_payrollclass WHERE db_name = ? LIMIT 1", [db]);
  return { db, code: rows[0]?.classcode ?? null, name: rows[0]?.classname ?? db };
}

/** A connection to the class database (py_payded lives there, not in master). */
async function classConnection(db) {
  const conn = await pool.getConnection();
  try {
    await conn.query(`USE \`${String(db).replace(/`/g, "``")}\``);
  } catch (err) {
    conn.release();
    throw err;
  }
  return conn;
}

async function elementTypes() {
  const [rows] = await pool.query("SELECT PaymentType, elmDesc FROM py_elementtype ORDER BY PaymentType");
  return rows
    .map((r) => ({ code: String(r.PaymentType ?? "").trim(), desc: String(r.elmDesc ?? "").trim() }))
    .filter((r) => r.code);
}

// ── template ────────────────────────────────────────────────────────────────
router.get(
  "/template",
  verifyToken,
  inUserSession(async (req, res) => {
    const types = await elementTypes();
    const cls = await currentClass(req);
    const company = await companySettings.getProfile();

    // Same look as the Payments/Deductions batch template (paydedUpload.js).
    const wb = new ExcelJS.Workbook();
    wb.creator = "Payroll";
    const thin = (argb) => ({ style: "thin", color: { argb } });
    const grid = { top: thin("FFD3D3D3"), left: thin("FFD3D3D3"), bottom: thin("FFD3D3D3"), right: thin("FFD3D3D3") };
    const solid = (argb) => ({ type: "pattern", pattern: "solid", fgColor: { argb } });

    // Rows 1-2 banner, row 3 spacer, row 4 column headings.
    function banner(ws, lastCol, heading) {
      ws.mergeCells(`A1:${lastCol}1`);
      const h1 = ws.getCell("A1");
      h1.value = company.name;
      h1.font = { name: "Arial", size: 13, bold: true, color: { argb: "FFFFFFFF" } };
      h1.alignment = { horizontal: "center", vertical: "middle" };
      h1.fill = solid(BRAND.dark);
      h1.border = { bottom: thin("FF000000") };
      ws.getRow(1).height = 22;
      ws.mergeCells(`A2:${lastCol}2`);
      const h2 = ws.getCell("A2");
      h2.value = heading;
      h2.font = { name: "Arial", size: 11, bold: true, color: { argb: "FF000000" } };
      h2.alignment = { horizontal: "center", vertical: "middle" };
      h2.fill = solid("FFD9D9D9");
      h2.border = { bottom: thin("FF000000") };
      ws.getRow(2).height = 18;
      ws.getRow(3).height = 5;
    }
    function headings(ws, labels) {
      const row = ws.getRow(HEADER_ROW);
      labels.forEach((label, i) => {
        const cell = row.getCell(i + 1);
        cell.value = label;
        cell.font = { name: "Arial", size: 10, bold: true, color: { argb: "FFFFFFFF" } };
        cell.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
        cell.fill = solid(BRAND.header);
        cell.border = { top: thin("FF000000"), left: thin("FFFFFFFF"), bottom: thin("FF000000"), right: thin("FFFFFFFF") };
      });
      row.height = 19.5;
    }

    // ── Variations sheet ──
    const ws = wb.addWorksheet("Variations", { views: [{ state: "frozen", ySplit: HEADER_ROW }] });
    ws.columns = [{ width: 18 }, { width: 18 }, { width: 15 }, { width: 18 }];
    banner(ws, "D", company.address);
    headings(ws, ["Svc. No.", "Payment Type", "Action", "Amount"]);
    const first = HEADER_ROW + 1;
    const lastRow = HEADER_ROW + TEMPLATE_ROWS;
    for (let r = first; r < first + 50; r++) {
      const row = ws.getRow(r);
      for (let col = 1; col <= 4; col++) row.getCell(col).border = grid;
      row.height = 22;
    }
    for (let r = first; r <= lastRow; r++) {
      const row = ws.getRow(r);
      row.getCell(1).numFmt = "@"; // keep leading zeros in service numbers
      row.getCell(4).numFmt = "#,##0.00";
      for (let col = 1; col <= 4; col++) {
        row.getCell(col).font = { name: "Arial", size: 10 };
        row.getCell(col).alignment = { horizontal: "center", vertical: "middle" };
      }
    }

    const lastType = Math.max(types.length + HEADER_ROW, HEADER_ROW + 1);
    const rules = [
      [`B${first}:B${lastRow}`, { type: "list", formulae: [`'Payment Types'!$A$${first}:$A$${lastType}`], errorTitle: "Invalid Payment Type", error: "Pick a code from the Payment Types sheet." }],
      [`C${first}:C${lastRow}`, { type: "list", formulae: ['"Add,Deduct"'], errorTitle: "Invalid Action", error: "Please select Add or Deduct." }],
      [`D${first}:D${lastRow}`, { type: "decimal", operator: "greaterThan", formulae: [0], errorTitle: "Invalid Amount", error: "Enter an amount greater than 0." }],
    ];
    for (const [range, rule] of rules) {
      const full = { allowBlank: true, showErrorMessage: true, ...rule };
      if (ws.dataValidations && typeof ws.dataValidations.add === "function") {
        ws.dataValidations.add(range, full);
      } else {
        const [from, to] = range.split(":").map((c) => parseInt(c.slice(1), 10));
        for (let r = from; r <= to; r++) ws.getCell(`${range[0]}${r}`).dataValidation = full;
      }
    }

    // ── Payment Types sheet ──
    const pt = wb.addWorksheet("Payment Types", { views: [{ state: "frozen", ySplit: HEADER_ROW }] });
    pt.columns = [{ width: 16 }, { width: 50 }];
    banner(pt, "B", `PAYMENT TYPES${cls.name ? ` - ${cls.name}` : ""}`);
    headings(pt, ["Code", "Description"]);
    types.forEach((t, i) => {
      const row = pt.getRow(first + i);
      row.getCell(1).value = t.code;
      row.getCell(2).value = t.desc;
      for (let col = 1; col <= 2; col++) {
        row.getCell(col).font = { name: "Arial", size: 10 };
        row.getCell(col).border = grid;
      }
      row.getCell(1).alignment = { horizontal: "center", vertical: "middle" };
    });

    // ── Instructions sheet ──
    const notes = wb.addWorksheet("Instructions");
    notes.mergeCells("A1:D1");
    const ih = notes.getCell("A1");
    ih.value = "INSTRUCTIONS FOR FILLING THE VARIATION TO PAYMENTS/DEDUCTIONS TEMPLATE";
    ih.font = { size: 13, bold: true, color: { argb: "FFFFFFFF" } };
    ih.alignment = { horizontal: "center", vertical: "middle" };
    ih.fill = solid(BRAND.dark);
    notes.getRow(1).height = 25;
    notes.getRow(2).height = 10;
    notes.columns = [{ width: 22 }, { width: 22 }, { width: 22 }, { width: 40 }];
    [
      `Payroll class: ${cls.name || "(the class you are working in)"}`,
      `1. Do not modify the header rows (rows 1-${HEADER_ROW}) of the Variations sheet`,
      `2. Fill data starting from row ${first}, one variation per row`,
      "3. Svc. No.: the employee's service number; the employee must be active in this payroll class",
      "4. Payment Type: a code from the Payment Types sheet (pick it from the drop-down list)",
      "5. Action: Add or Deduct",
      "6. Amount: numeric value greater than 0 (e.g., 5000.00)",
      "7. Each employee and payment type may appear only once in the file",
      "8. An existing variation for the same employee and payment type is replaced",
      "9. A regular payment/deduction of the same type cannot be turned into a variation",
      "10. All or nothing: if any row is wrong, nothing is saved and every problem is listed by row",
    ].forEach((line, i) => {
      notes.mergeCells(`A${i + 3}:D${i + 3}`);
      const cell = notes.getCell(`A${i + 3}`);
      cell.value = line;
      cell.font = { name: "Arial", size: 11, bold: i === 0 };
      cell.alignment = { horizontal: "left", vertical: "middle" };
    });
    // A worked example here, not on the Variations sheet, so it is never uploaded by mistake.
    const exTop = 16;
    notes.mergeCells(`A${exTop}:D${exTop}`);
    notes.getCell(`A${exTop}`).value = "Example";
    notes.getCell(`A${exTop}`).font = { name: "Arial", size: 11, bold: true };
    const exHead = notes.getRow(exTop + 1);
    ["Svc. No.", "Payment Type", "Action", "Amount"].forEach((label, i) => {
      const cell = exHead.getCell(i + 1);
      cell.value = label;
      cell.font = { name: "Arial", size: 10, bold: true, color: { argb: "FFFFFFFF" } };
      cell.alignment = { horizontal: "center", vertical: "middle" };
      cell.fill = solid(BRAND.header);
    });
    const exCode = types[0]?.code || "PT330";
    [["NN001", exCode, "Add", 5000], ["NN002", exCode, "Deduct", 2500]].forEach((vals, j) => {
      const row = notes.getRow(exTop + 2 + j);
      vals.forEach((v, i) => {
        const cell = row.getCell(i + 1);
        cell.value = v;
        cell.font = { name: "Arial", size: 10 };
        cell.alignment = { horizontal: "center", vertical: "middle" };
        cell.border = grid;
        if (i === 3) cell.numFmt = "#,##0.00";
      });
    });

    const buffer = await wb.xlsx.writeBuffer();
    exportFilename.setDownloadHeaders(res, exportFilename.build({ report: "variation_upload_template", ext: "xlsx" }));
    res.send(Buffer.from(buffer));
  }),
);

// ── reading the file ────────────────────────────────────────────────────────
const norm = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
const HEADERS = {
  svc: ["serviceno", "servicenumber", "svcno", "svcnumber", "svc", "emplid", "employeeid", "employeeno", "staffno", "staffid", "regno", "personnelno", "forceno", "armyno"],
  type: ["paymenttype", "type", "elementtype", "element", "paymentcode", "paycode", "code", "paymentdeductiontype"],
  action: ["action", "actiontype", "addordeduct", "adddeduct", "amtad", "variation", "variationtype"],
  amount: ["amount", "amt", "value", "variationamount"],
};
const SKIP_SHEET = /instruction|payment\s*types?|^codes?$|^lists?$/i;

function findHeader(rows) {
  for (let i = 0; i < Math.min(rows.length, 15); i++) {
    const cells = (rows[i] || []).map(norm);
    const at = {};
    for (const [field, names] of Object.entries(HEADERS)) {
      const idx = cells.findIndex((c) => c && names.includes(c));
      if (idx !== -1) at[field] = idx;
    }
    if (at.svc !== undefined && at.type !== undefined && at.amount !== undefined) return { index: i, at };
  }
  return null;
}

const text = (v) => (v === null || v === undefined ? "" : typeof v === "number" ? String(v) : String(v).trim());

function parseAction(v) {
  const s = norm(v);
  if (["add", "addition", "a", "plus", "credit", "increase"].includes(s) || String(v).trim() === "+") return "Add";
  if (["deduct", "deduction", "d", "minus", "less", "debit", "decrease"].includes(s) || String(v).trim() === "-")
    return "Deduct";
  return null;
}

function parseAmount(v) {
  if (typeof v === "number") return Number.isFinite(v) ? Math.round(v * 100) / 100 : NaN;
  let s = String(v ?? "").trim().replace(/^(NGN|N|₦)\s*/i, "").replace(/[,\s₦]/g, "");
  if (/^\(.*\)$/.test(s)) s = "-" + s.slice(1, -1);
  if (!/^-?\d+(\.\d+)?$/.test(s)) return NaN;
  return Math.round(parseFloat(s) * 100) / 100;
}

function readRows(buffer, filename) {
  const isCsv = path.extname(filename || "").toLowerCase() === ".csv";
  // raw for CSV keeps service numbers such as 00123 as typed
  const wb = XLSX.read(buffer, { type: "buffer", raw: isCsv, cellDates: false });
  const out = [];
  let sheetsWithHeader = 0;
  for (const name of wb.SheetNames) {
    if (!isCsv && SKIP_SHEET.test(name.trim())) continue;
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, defval: "", raw: true, blankrows: true });
    const header = findHeader(rows);
    if (!header) continue;
    sheetsWithHeader++;
    const { index, at } = header;
    for (let i = index + 1; i < rows.length; i++) {
      const r = rows[i] || [];
      const cell = (k) => (at[k] === undefined ? "" : r[at[k]]);
      const svc = text(cell("svc"));
      const type = text(cell("type"));
      const action = text(cell("action"));
      const amount = cell("amount");
      if (!svc && !type && !action && text(amount) === "") continue; // blank row
      out.push({ sheet: isCsv ? "CSV" : name, row: i + 1, svc, type, action, amount, hasAction: at.action !== undefined });
    }
  }
  return { rows: out, sheetsWithHeader };
}

// ── upload ──────────────────────────────────────────────────────────────────
router.post(
  "/upload",
  verifyToken,
  receiveFile,
  inUserSession(async (req, res) => {
    if (!req.file) return res.status(400).json({ success: false, error: "Choose a file to upload (field name: file)" });

    let parsed;
    try {
      parsed = readRows(req.file.buffer, req.file.originalname);
    } catch (err) {
      return res.status(400).json({ success: false, error: `The file could not be read: ${err.message}` });
    }
    if (!parsed.sheetsWithHeader) {
      return res.status(400).json({
        success: false,
        error: "No header row found. The first row must have the headings Service No, Payment Type, Action and Amount (download the template).",
      });
    }
    const items = parsed.rows;
    if (!items.length) return res.status(400).json({ success: false, error: "The file has no rows to upload." });
    if (items.length > MAX_ROWS) {
      return res.status(400).json({ success: false, error: `The file has ${items.length} rows; upload at most ${MAX_ROWS} at a time.` });
    }

    const cls = await currentClass(req);
    if (!cls.db || !cls.code) {
      return res.status(400).json({ success: false, error: "Could not tell which payroll class you are working in. Sign in again and retry." });
    }

    const errors = [];
    const fail = (it, error) => errors.push({ sheet: it.sheet, row: it.row, svc: it.svc, type: it.type, error });

    // Payment types: by code, or by a description that names one type only.
    const types = await elementTypes();
    const byCode = new Map(types.map((t) => [t.code.toUpperCase(), t]));
    const byDesc = new Map();
    for (const t of types) {
      const k = norm(t.desc);
      if (k) byDesc.set(k, byDesc.has(k) ? null : t);
    }
    const resolveType = (v) => {
      const s = v.trim();
      if (!s) return null;
      if (byCode.has(s.toUpperCase())) return byCode.get(s.toUpperCase());
      const lead = s.split(/\s+[-–:]\s+|\s+/)[0]; // "PT201 - Some Allowance"
      if (lead && byCode.has(lead.toUpperCase())) return byCode.get(lead.toUpperCase());
      const d = byDesc.get(norm(s));
      return d === null ? "ambiguous" : d || null;
    };

    // Employees named in the file, in any class, to explain any refusal.
    const ids = [...new Set(items.map((it) => it.svc).filter(Boolean))];
    const employees = new Map();
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const [rows] = await pool.query(
        `SELECT Empl_ID, Surname, OtherName, payrollclass, DateLeft, exittype,
                ((DateLeft IS NULL OR DateLeft = '' OR DateLeft > DATE_FORMAT(CURDATE(), '%Y%m%d'))
                  AND (exittype IS NULL OR exittype = '')) AS active
           FROM hr_employees WHERE Empl_ID IN (?)`,
        [chunk],
      );
      for (const r of rows) employees.set(String(r.Empl_ID).trim().toUpperCase(), r);
    }

    // Rows whose employee and payment type are known, to check against what is
    // already saved (even if the row has other problems, so every problem is
    // reported in one go).
    const known = [];
    const seen = new Map();
    for (const it of items) {
      const before = errors.length;
      if (!it.svc) fail(it, "Service No is empty");
      if (!it.type) fail(it, "Payment Type is empty");

      let action = null;
      if (!it.hasAction) fail(it, "The file has no Action column (Add or Deduct)");
      else if (!it.action) fail(it, "Action is empty: enter Add or Deduct");
      else if (!(action = parseAction(it.action))) fail(it, `Action "${it.action}" is not Add or Deduct`);

      const amount = parseAmount(it.amount);
      if (text(it.amount) === "") fail(it, "Amount is empty");
      else if (Number.isNaN(amount)) fail(it, `Amount "${text(it.amount)}" is not a number`);
      else if (amount <= 0) fail(it, "Amount must be greater than 0 (use Action to deduct)");
      else if (amount >= 1e13) fail(it, "Amount is too large");

      let emp = null;
      if (it.svc) {
        const found = employees.get(it.svc.toUpperCase());
        if (!found) fail(it, "No employee has this Service No");
        else if (String(found.payrollclass ?? "").trim() !== String(cls.code).trim())
          fail(it, `The employee is not in the ${cls.name} payroll class`);
        else if (!Number(found.active))
          fail(it, found.exittype ? `The employee has exited (${found.exittype})` : "The employee has left");
        else emp = found;
      }

      let type = null;
      if (it.type) {
        const t = resolveType(it.type);
        if (t === "ambiguous") fail(it, `Payment Type "${it.type}" matches more than one description: use the code`);
        else if (!t) fail(it, `Payment Type "${it.type}" is not on the Payment Types list`);
        else type = t;
      }

      if (emp && type) {
        const key = `${String(emp.Empl_ID).toUpperCase()}|${type.code.toUpperCase()}`;
        if (seen.has(key)) {
          const first = seen.get(key);
          fail(it, `Repeats ${type.code} for this employee (already on ${first.sheet} row ${first.row})`);
        } else seen.set(key, it);
        known.push({ it, emp, type, action, amount, key, ok: errors.length === before });
      }
    }

    // What the employees already have for these payment types.
    const existing = new Map();
    if (known.length) {
      const conn = await classConnection(cls.db);
      try {
        const emplIds = [...new Set(known.map((k) => String(k.emp.Empl_ID)))];
        for (let i = 0; i < emplIds.length; i += 500) {
          const [rows] = await conn.query("SELECT Empl_id, type, amt, amtad FROM py_payded WHERE Empl_id IN (?)", [
            emplIds.slice(i, i + 500),
          ]);
          for (const r of rows) existing.set(`${String(r.Empl_id).trim().toUpperCase()}|${String(r.type).trim().toUpperCase()}`, r);
        }
      } finally {
        conn.release();
      }
    }
    const valid = [];
    for (const k of known) {
      const cur = existing.get(k.key);
      if (cur && !isVariation(cur.amtad)) {
        fail(k.it, `The employee has a regular payment/deduction of ${k.type.code}; a variation would overwrite it`);
        continue;
      }
      if (!k.ok) continue;
      valid.push({
        sheet: k.it.sheet,
        row: k.it.row,
        emplId: String(k.emp.Empl_ID),
        name: [k.emp.Surname, k.emp.OtherName].filter(Boolean).join(" ").trim(),
        type: k.type.code,
        typeDesc: k.type.desc,
        action: k.action,
        amount: k.amount,
        status: cur ? "updated" : "new",
        previous: cur ? { action: cur.amtad, amount: cur.amt } : undefined,
      });
    }

    const summary = { rows: items.length, errors: errors.length };
    if (errors.length) {
      errors.sort((a, b) => (a.sheet === b.sheet ? a.row - b.row : String(a.sheet).localeCompare(String(b.sheet))));
      const badRows = new Set(errors.map((e) => `${e.sheet}|${e.row}`)).size;
      return res.status(400).json({
        success: false,
        error: `Nothing was saved: ${badRows} of ${items.length} row(s) need correcting.`,
        errors,
        summary: { ...summary, badRows },
      });
    }

    // Save every row, or none.
    const createdby = req.user_fullname || req.user_id || "batch upload";
    const conn = await classConnection(cls.db);
    let added = 0;
    let updated = 0;
    try {
      await conn.beginTransaction();
      for (const v of valid) {
        if (v.status === "updated") {
          await conn.query("UPDATE py_payded SET amt = ?, amtad = ?, datecreated = NOW() WHERE Empl_id = ? AND type = ?", [
            v.amount,
            v.action,
            v.emplId,
            v.type,
          ]);
          updated++;
        } else {
          await conn.query(
            "INSERT INTO py_payded (Empl_id, type, amt, amtad, createdby, datecreated) VALUES (?, ?, ?, ?, ?, NOW())",
            [v.emplId, v.type, v.amount, v.action, createdby],
          );
          added++;
        }
      }
      await conn.commit();
    } catch (err) {
      try {
        await conn.rollback();
      } catch {
        /* the connection may be gone; nothing was committed */
      }
      console.error("❌ [batchvariation] save failed, rolled back:", err.message);
      return res.status(500).json({ success: false, error: `Nothing was saved: ${err.message}` });
    } finally {
      conn.release();
    }

    console.log(
      `✅ [batchvariation] ${req.user_id} uploaded ${valid.length} variation(s) to ${cls.db}: ${added} new, ${updated} updated`,
    );
    res.json({
      success: true,
      message: `${valid.length} variation(s) saved: ${added} new, ${updated} updated.`,
      summary: { ...summary, saved: valid.length, added, updated },
      rows: valid.map(({ sheet, row, emplId, name, type, typeDesc, action, amount, status, previous }) => ({
        sheet,
        row,
        emplId,
        name,
        type,
        typeDesc,
        action,
        amount,
        status,
        previous,
      })),
    });
  }),
);

module.exports = router;
