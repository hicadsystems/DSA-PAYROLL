// ============================================================================
// CBN FORMAT for the Payments by Bank report
// ----------------------------------------------------------------------------
// Ticking "CBN Format" on the Payments by Bank screen sends cbnFormat=true.
// The same rows the detailed report uses are then laid out the way the
// Central Bank of Nigeria takes them:
//   - PDF:   the E-Payment Schedule (cover letter with one line per bank, total,
//            amount in words and blank signatory blocks to sign by hand),
//            followed by the beneficiary list.
//   - Excel: the beneficiary upload sheet, no header row:
//            Bank | CBN Code | Name | Account No | Amount | CR | Narration |
//            Reference | Value Date
//            and, where the agency settings ask for it, a closing DR line
//            debiting the agency's CBN account with the total, and a second
//            sheet holding the cover letter.
// Two cover-letter layouts: "schedule" (E-Payment Schedule, as DIA sends it)
// and "letter" (DSA's letter to the Branch Controller, Garki).
// Agency name, address and logo come from the Company Profile
// (controllers/helpers/companySettings.js); the other agency-specific text
// (CBN account, narration...) lives in config/cbn-schedule.js.
// ============================================================================
const path = require("path");
const ExcelJS = require("exceljs");
const companySettings = require("../helpers/companySettings");
const exportFilename = require("../helpers/exportFilename");
const { GenericExcelExporter } = require("../helpers/excel");
const cbnConfig = require("../../config/cbn-schedule");

const MONTHS = [
  "JANUARY", "FEBRUARY", "MARCH", "APRIL", "MAY", "JUNE",
  "JULY", "AUGUST", "SEPTEMBER", "OCTOBER", "NOVEMBER", "DECEMBER",
];

const str = (v) => (v === null || v === undefined ? "" : String(v).trim());
const round2 = (n) => Math.round((parseFloat(n) || 0) * 100) / 100;
const money = (n) =>
  round2(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function todayDDMMYYYY() {
  const d = new Date();
  const p = (x) => String(x).padStart(2, "0");
  return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()}`;
}

// ── Amount in words (Naira and Kobo) ──────────────────────────────────────
const ONES = [
  "", "ONE", "TWO", "THREE", "FOUR", "FIVE", "SIX", "SEVEN", "EIGHT", "NINE", "TEN",
  "ELEVEN", "TWELVE", "THIRTEEN", "FOURTEEN", "FIFTEEN", "SIXTEEN", "SEVENTEEN",
  "EIGHTEEN", "NINETEEN",
];
const TENS = ["", "", "TWENTY", "THIRTY", "FORTY", "FIFTY", "SIXTY", "SEVENTY", "EIGHTY", "NINETY"];

function below1000(n) {
  const h = Math.floor(n / 100);
  const r = n % 100;
  const parts = [];
  if (h) parts.push(`${ONES[h]} HUNDRED`);
  if (r) {
    const t = r < 20 ? ONES[r] : TENS[Math.floor(r / 10)] + (r % 10 ? `-${ONES[r % 10]}` : "");
    parts.push(h ? `AND ${t}` : t);
  }
  return parts.join(" ");
}

function integerWords(n) {
  if (n === 0) return "ZERO";
  const scales = ["", "THOUSAND", "MILLION", "BILLION", "TRILLION"];
  const groups = [];
  let i = 0;
  while (n > 0 && i < scales.length) {
    const g = n % 1000;
    if (g) groups.unshift({ g, scale: scales[i] });
    n = Math.floor(n / 1000);
    i++;
  }
  // "ONE MILLION AND FIFTY": a last group with no hundreds is joined by AND
  return groups
    .map(({ g, scale }, idx) => {
      const w = `${below1000(g)}${scale ? ` ${scale}` : ""}`;
      if (idx === 0) return w;
      return idx === groups.length - 1 && g < 100 ? ` AND ${w}` : `, ${w}`;
    })
    .join("");
}

function amountInWords(amount, { only = true } = {}) {
  const total = round2(Math.abs(amount));
  const naira = Math.floor(total);
  const kobo = Math.round((total - naira) * 100);
  let w = `${integerWords(naira)} NAIRA`;
  if (kobo) w += `, ${integerWords(kobo)} KOBO`;
  return only ? `${w} ONLY` : w;
}

// "FIVE HUNDRED AND TWENTY-THREE" -> "Five Hundred and Twenty-Three"
function titleCase(text) {
  return text
    .toLowerCase()
    .replace(/(^|[\s-])([a-z])/g, (m, sep, ch) => sep + ch.toUpperCase())
    .replace(/\bAnd\b/g, "and");
}

const LETTERS = "abcdefghijklmnopqrstuvwxyz";

// ── Rows ──────────────────────────────────────────────────────────────────
// data is the detailed Payments by Bank result: an array of rows for one
// class, or [{ payrollClass, data: [...] }] for all classes. All classes go
// into one schedule: CBN debits one account for the whole month.
function flattenRows(data, isMultiClass) {
  const raw = isMultiClass ? data.flatMap((c) => c.data || []) : data || [];
  const rows = raw.map((r) => ({
    bank: str(r.bank_name) || str(r.Bankcode) || "UNKNOWN BANK",
    code: str(r.cbn_code),
    name: str(r.fullname).replace(/\s+/g, " "),
    account: str(r.BankACNumber),
    amount: round2(r.total_net),
    payTypeName: str(r.pay_type_name),
  }));
  // Stable sort by bank name: staff keep the report's order inside each bank
  return rows
    .map((r, i) => ({ r, i }))
    .sort((a, b) => {
      const x = a.r.bank.toUpperCase();
      const y = b.r.bank.toUpperCase();
      return x < y ? -1 : x > y ? 1 : a.i - b.i;
    })
    .map(({ r }) => r);
}

function bankSummary(rows) {
  const byBank = new Map();
  for (const r of rows) {
    const k = r.bank.toUpperCase();
    if (!byBank.has(k)) byBank.set(k, { bank: r.bank, code: r.code, items: 0, amount: 0 });
    const b = byBank.get(k);
    b.items++;
    b.amount += r.amount;
    if (!b.code && r.code) b.code = r.code;
  }
  return [...byBank.values()].map((b) => ({ ...b, amount: round2(b.amount) }));
}

// "Location: <name>" line under the Excel title, as the other reports show it
function locationLine(filters) {
  const name = str(filters.locationName);
  if (!name) return null;
  return {
    richText: [
      { text: "Location: ", font: { size: 10, italic: true } },
      { text: name, font: { size: 10, bold: true, italic: true } },
    ],
  };
}

function periodText(filters) {
  const m = MONTHS[(parseInt(filters.month, 10) || 0) - 1] || "";
  return `${m} ${str(filters.year)}`.trim();
}

// Download name: cbn_schedule_<class>_Bank-<bank>_<Mon-YYYY>.<ext>
// (all classes: the chosen class, else "All-Classes")
function fileName(req, filters, ext) {
  const isMultiClass = filters.allClasses === "true" || filters.allClasses === true;
  return exportFilename.forRequest(req, {
    report: "cbn_schedule",
    ...(isMultiClass ? { payrollClass: filters.specificClass || "All Classes" } : {}),
    filters: {
      Bank: filters.bankName,
      Location: filters.locationName || filters.location,
      Payment: filters.paymentTypeName || filters.paymentType,
    },
    period: { year: filters.year, month: filters.month },
    ext,
  });
}

// ── Excel ─────────────────────────────────────────────────────────────────
// Sheets, in order:
//   1. "CBN Schedule": the beneficiary list in the house style of every other
//      export (GenericExcelExporter: agency header, coloured column headings,
//      alternating rows, totals row).
//   2. "Cover Letter" (agencies with excel.letterSheet, DSA): the letter to
//      the Branch Controller, same house style.
//   3. "CBN Upload": the bare upload list CBN takes: no title or heading
//      rows, so it must stay plain. DSA's keeps the borders and large font
//      of the DSA sample.
const LIGHT = { style: "thin", color: { argb: "FFD1D5DB" } };
const LIGHT_BOX = { top: LIGHT, bottom: LIGHT, left: LIGHT, right: LIGHT };
const THIN = { style: "thin" };
const BOX = { top: THIN, bottom: THIN, left: THIN, right: THIN };

// ── Company logo on the Excel sheets ──────────────────────────────────────
// Pixel size of a PNG or JPEG, to keep the logo's proportions.
function imageSize(buf) {
  try {
    if (buf[0] === 0x89 && buf[1] === 0x50) return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
    if (buf[0] === 0xff && buf[1] === 0xd8) {
      for (let i = 2; i < buf.length - 9; ) {
        if (buf[i] !== 0xff) { i++; continue; }
        const m = buf[i + 1];
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
          return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
        }
        i += 2 + buf.readUInt16BE(i + 2);
      }
    }
  } catch (_) { /* unknown format */ }
  return { w: 1, h: 1 };
}

// Places the Company Profile logo with its centre at the middle of the used
// columns, its top at the given (0-based) row. Returns false when there is no
// usable logo.
function addCentredLogo(workbook, ws, profile, columnWidths, topRow, heightPx) {
  const buf = profile && profile.logoBuffer;
  let ext = String((profile && profile.logoExtension) || "").toLowerCase();
  if (ext === "jpg") ext = "jpeg";
  if (!buf || !["png", "jpeg", "gif"].includes(ext)) return false;
  const size = imageSize(buf);
  const width = Math.round(heightPx * (size.w / (size.h || 1)));
  const px = columnWidths.map((w) => w * 7 + 5); // Excel column width -> pixels (approx.)
  let x = px.reduce((s, w) => s + w, 0) / 2 - width / 2;
  let col = 0;
  while (col < px.length - 1 && x > px[col]) { x -= px[col]; col++; }
  const id = workbook.addImage({ buffer: buf, extension: ext });
  // Offsets in EMU (9525 per pixel): a fractional column would be measured in
  // default-width columns, not the real ones.
  const row = Math.floor(topRow);
  ws.addImage(id, {
    tl: { nativeCol: col, nativeColOff: Math.round(x * 9525), nativeRow: row, nativeRowOff: Math.round((topRow - row) * 20 * 9525) },
    ext: { width, height: heightPx },
    editAs: "oneCell",
  });
  return true;
}

function addScheduleSheet(workbook, exporter, rows, filters, valueDate, profile) {
  const ws = workbook.addWorksheet("CBN Schedule", {
    pageSetup: { paperSize: 9, orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
  });
  const columns = [
    { header: "S/N", key: "sn", width: 7, align: "center" },
    { header: "Bank", key: "bank", width: 26 },
    { header: "CBN Code", key: "code", width: 11, align: "center", numFmt: "@" },
    { header: "Beneficiary Name", key: "name", width: 38 },
    { header: "Account No", key: "account", width: 16, numFmt: "@" },
    { header: "Amount", key: "amount", width: 18, align: "right", numFmt: "\u20A6#,##0.00" },
    { header: "CR/DR", key: "crdr", width: 8, align: "center" },
    { header: "Narration", key: "narration", width: 26 },
    { header: "Reference", key: "reference", width: 20 },
    { header: "Value Date", key: "date", width: 12, align: "center" },
  ];
  columns.forEach((c, i) => (ws.getColumn(i + 1).width = c.width));

  let row = exporter.addHeaderSection(
    ws,
    "CBN E-PAYMENT SCHEDULE",
    `${cbnConfig.purpose} ${periodText(filters)}`.trim(),
    { year: filters.year, month: filters.month },
    locationLine(filters),
    columns.length,
  );
  // Company logo, centred under the header (rows are 1-based, the image anchor 0-based)
  if (addCentredLogo(workbook, ws, profile, columns.map((c) => c.width), row - 1 + 0.15, 64)) {
    for (let i = 0; i < 4; i++) ws.getRow(row + i).height = 15;
    row += 4;
  }
  exporter.addColumnHeaders(ws, columns, row);
  ws.views = [{ state: "frozen", ySplit: row, topLeftCell: `A${row + 1}` }];
  row++;

  const data = rows.map((r, i) => ({
    sn: i + 1,
    bank: r.bank,
    code: r.code,
    name: r.name,
    account: r.account,
    amount: r.amount,
    crdr: "CR",
    narration: cbnConfig.detailNarration,
    reference: cbnConfig.reference,
    date: valueDate,
  }));
  const total = round2(rows.reduce((s, r) => s + r.amount, 0));
  if (cbnConfig.addDebitLine) {
    data.push({
      sn: "",
      bank: "CBN",
      code: "",
      name: "",
      account: str(cbnConfig.cbnAccountNumber),
      amount: total,
      crdr: "DR",
      narration: cbnConfig.debitNarration,
      reference: cbnConfig.reference,
      date: valueDate,
    });
  }
  // addDataRows blanks zero cells; keep a zero amount visible as 0.00
  const next = exporter.addDataRows(ws, data, columns, row);
  data.forEach((d, i) => {
    if (d.amount === 0) ws.getCell(row + i, 6).value = 0;
  });
  if (cbnConfig.addDebitLine) {
    const dr = ws.getRow(next - 1);
    for (let c = 1; c <= columns.length; c++) dr.getCell(c).font = { bold: true };
  }

  exporter.addTotalsRow(
    ws,
    { label: `TOTAL (${rows.length} BENEFICIARIES)`, values: { 6: total } },
    columns,
    next,
  );
}

function addUploadSheet(workbook, rows, valueDate) {
  const xl = cbnConfig.excel || {};
  const ws = workbook.addWorksheet("CBN Upload");
  for (const r of rows) {
    ws.addRow([
      r.bank, r.code, r.name, r.account, r.amount, "CR",
      cbnConfig.detailNarration, cbnConfig.reference, valueDate,
    ]);
  }
  if (cbnConfig.addDebitLine) {
    const total = round2(rows.reduce((s, r) => s + r.amount, 0));
    const dr = ws.addRow([
      "CBN", str(cbnConfig.cbnAccountNumber), "", "", total, "DR",
      cbnConfig.debitNarration, cbnConfig.reference, valueDate,
    ]);
    dr.font = { bold: true };
  }

  [28, 16, 40, 16, 18, 6, 26, 22, 12].forEach((w, i) => (ws.getColumn(i + 1).width = w));
  // Codes and account numbers as text so leading zeros stay
  for (const c of [2, 4, 9]) ws.getColumn(c).numFmt = "@";
  ws.getColumn(5).numFmt = xl.amountFormat || "#,##0.00";

  if (xl.fontSize || xl.borders) {
    ws.eachRow((row) => {
      for (let c = 1; c <= 9; c++) {
        const cell = row.getCell(c);
        if (xl.fontSize) cell.font = { ...(cell.font || {}), name: "Calibri", size: xl.fontSize };
        if (xl.borders) cell.border = BOX;
      }
    });
    if (xl.fontSize > 11) {
      [36, 14, 50, 21, 20, 8, 70, 34, 17].forEach((w, i) => (ws.getColumn(i + 1).width = w));
    }
  }
}

// ── DSA letter layout (letterStyle "letter") ──────────────────────────────
// One letter to the Branch Controller with every beneficiary listed under it
// and the signatory blocks at the end, the same in the PDF
// (templates/cbn-letter.html) and the Excel sheet below. Signatory names are
// typed on the Payments by Bank screen at each print; blank names print a line.
const plainAmount = (n) => round2(n).toFixed(2); // 2500000.00, as CBN's list shows it

function letterNames(filters) {
  return {
    signatories: [str(filters.signatory1), str(filters.signatory2)],
    submittedBy: str(filters.submittedBy),
    confirmedBy: str(filters.confirmedBy),
    refNo: str(filters.refNo),
    letterDate: str(filters.letterDate),
  };
}

function letterDescription(filters, row) {
  // Payment type(s) chosen: "PMT of <payment type> for the Month of Dec 26",
  // naming each row's own payment type when several were picked.
  const typeName = str(row && row.payTypeName) || str(filters.paymentTypeName);
  if (typeName) {
    const m = MONTHS[(parseInt(filters.month, 10) || 0) - 1] || "";
    const mon = m ? m.charAt(0) + m.slice(1, 3).toLowerCase() : "";
    const yy = str(filters.year).slice(-2);
    return `PMT of ${typeName} for the Month of ${mon} ${yy}`.replace(/\s+/g, " ").trim();
  }
  return `${cbnConfig.purpose} ${periodText(filters)}`.trim().toUpperCase();
}


async function sendExcel(rows, filters, req, res) {
  const valueDate = todayDDMMYYYY();
  const exporter = new GenericExcelExporter();
  await exporter.loadCompany(); // agency name/address for the sheet headers
  const workbook = new ExcelJS.Workbook();
  const profile = await companySettings.getProfile();
  workbook.creator = profile.name.toUpperCase();
  workbook.created = new Date();

  if (cbnConfig.letterStyle === "letter") {
    // DSA: the letter lists every beneficiary, so no separate schedule sheet
    addLetterSheet(workbook, exporter, rows, filters, profile);
  } else {
    addScheduleSheet(workbook, exporter, rows, filters, valueDate, profile);
    if ((cbnConfig.excel || {}).letterSheet) addLetterSheet(workbook, exporter, rows, filters, profile);
  }
  addUploadSheet(workbook, rows, valueDate);

  exportFilename.setDownloadHeaders(res, await fileName(req, filters, "xlsx"));
  await workbook.xlsx.write(res);
  res.end();
}

// Figures shared by the PDF cover and the Excel letter sheet
function letterFigures(rows, filters) {
  const period = periodText(filters);
  const purpose = `${cbnConfig.purpose} ${period}`.trim();
  const banks = bankSummary(rows);
  const total = round2(rows.reduce((s, r) => s + r.amount, 0));
  return { period, purpose, banks, total };
}

function letterParagraph(total) {
  const acct = str(cbnConfig.cbnAccountNumber) || "____________";
  return (
    `Please credit the account of the underlisted beneficiaries and debit our ` +
    `${cbnConfig.accountLabel || "Account"} number ${acct} with the total sum of ` +
    `${titleCase(amountInWords(total, { only: false }))} (\u20A6${money(total)}) Only ` +
    `as per the details shown below:`
  );
}

// Cover letter as an Excel sheet (DSA), styled like the other exports
function addLetterSheet(workbook, exporter, rows, filters, profile) {
  const { total } = letterFigures(rows, filters);
  const primary = exporter.config.colors.primary;
  const ws = workbook.addWorksheet("Cover Letter", {
    pageSetup: { paperSize: 9, orientation: "portrait", fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
  });
  const columns = [
    { header: "S/N", key: "sn", width: 6, align: "right" },
    { header: "BANK", key: "bank", width: 18 },
    { header: "BANK CODE", key: "code", width: 13, align: "center", wrapText: true },
    { header: "BENEFICIARY NAME/INITIALS", key: "name", width: 30, wrapText: true },
    { header: "ACCOUNT NUMBER", key: "account", width: 16, wrapText: true },
    { header: "AMOUNT (\u20A6)", key: "amount", width: 15, align: "right" },
    { header: "DESCRIPTION", key: "description", width: 36 },
  ];
  columns.forEach((c, i) => (ws.getColumn(i + 1).width = c.width));

  // Agency name / title / period, as every other export
  let r = exporter.addHeaderSection(
    ws, "CBN PAYMENT LETTER", null, { year: filters.year, month: filters.month }, locationLine(filters), columns.length,
  );

  const text = (row, col, value, font = {}) => {
    const c = ws.getCell(row, col);
    c.value = value;
    c.font = { size: 10, ...font };
    return c;
  };
  const letterInfo = letterNames(filters);
  text(r, 1, letterInfo.refNo
    ? { richText: [{ text: "Ref No: ", font: { size: 10 } }, { text: letterInfo.refNo, font: { size: 10, bold: true } }] }
    : "Ref No: ");
  // Company logo in the middle, beside Ref No and the addressee (bigger than before)
  addCentredLogo(workbook, ws, profile, columns.map((c) => c.width), r - 1 + 0.1, 120);
  r += 2;
  const branch = cbnConfig.cbnBranchLines || [];
  branch.forEach((b, i) => {
    text(r, 1, b, { bold: true });
    if (i === branch.length - 1) {
      text(r, 6, letterInfo.letterDate
        ? { richText: [{ text: "Date: ", font: { size: 10 } }, { text: letterInfo.letterDate, font: { size: 10, bold: true } }] }
        : "Date: ");
    }
    r++;
  });
  r += 2;
  ws.mergeCells(r, 1, r, columns.length);
  const p = text(r, 1, letterParagraph(total));
  p.alignment = { wrapText: true, vertical: "top" };
  ws.getRow(r).height = 40;
  r += 2;

  // Beneficiary list, black borders, amounts as 2500000.00, no total row
  exporter.addColumnHeaders(ws, columns, r);
  ws.getRow(r).eachCell((c) => (c.border = BOX));
  ws.getRow(r).height = 30;
  const headRow = r;
  r++;
  rows.forEach((row, i) => {
    const vals = [i + 1, row.bank, row.code, row.name, row.account, row.amount, letterDescription(filters, row)];
    vals.forEach((v, c) => {
      const x = ws.getCell(r, c + 1);
      x.value = v;
      x.font = { size: 10 };
      x.border = BOX;
      if (c === 0) x.alignment = { horizontal: "right" };
      if (c === 2) { x.numFmt = "@"; x.alignment = { horizontal: "center" }; }
      if (c === 4) x.numFmt = "@";
      if (c === 5) { x.numFmt = "0.00"; x.alignment = { horizontal: "right" }; }
      if (c === 6) x.alignment = { wrapText: true, vertical: "middle" };
    });
    r++;
  });
  // Total under the bank column, as in the PDF
  for (let c = 1; c <= columns.length; c++) {
    const x = ws.getCell(r, c);
    x.border = BOX;
    x.font = { size: 10, bold: true };
  }
  ws.getCell(r, 2).value = "TOTAL";
  ws.getCell(r, 2).alignment = { horizontal: "left" };
  ws.getCell(r, 6).value = round2(total);
  ws.getCell(r, 6).numFmt = "0.00";
  ws.getCell(r, 6).alignment = { horizontal: "right" };
  r++;
  ws.pageSetup.printTitlesRow = `${headRow}:${headRow}`;
  r += 1;

  text(r, 1, "ALL DUE PROCESS COMPLIED WITH", { bold: true, color: { argb: primary } });
  r += 2;

  // Signature blocks: left text A:B with the thumb box in C, right text D:E with the box in F
  const names = letterNames(filters);
  const line = { bottom: { style: "thin", color: { argb: primary } } };
  const block = (top, from, to, boxCol, title, name) => {
    const row = (i, value, font) => {
      ws.mergeCells(top + i, from, top + i, to);
      return text(top + i, from, value, font);
    };
    row(0, title, { bold: true, color: { argb: primary } }).border = line;
    row(1, name
      ? { richText: [{ text: "Name: ", font: { size: 10 } }, { text: name.toUpperCase(), font: { size: 10, bold: true } }] }
      : "Name: ______________________");
    row(2, "Signature: ______________________");
    row(3, "Date: ______________________");
    ws.mergeCells(top + 1, boxCol, top + 3, boxCol);
    ws.getCell(top + 1, boxCol).border = BOX;
    const cap = text(top + 4, boxCol, "Thumb Print", { size: 9 });
    cap.alignment = { horizontal: "center" };
  };
  for (let i = r; i < r + 11; i++) ws.getRow(i).height = 22;
  block(r, 1, 2, 3, "Authorized Signatory:", names.signatories[0]);
  block(r, 4, 5, 6, "Submitted for Confirmation by", names.submittedBy);
  block(r + 6, 1, 2, 3, "Authorized Signatory:", names.signatories[1]);
  block(r + 6, 4, 5, 6, "Confirmed Before Me:", names.confirmedBy);
}

// ── PDF: E-Payment Schedule + beneficiary list ───────────────────────────
async function sendPdf(controller, rows, filters, req, res) {
  const { period, purpose, banks, total } = letterFigures(rows, filters);
  const valueDate = todayDDMMYYYY();
  const profile = await companySettings.getProfile();

  const isLetter = cbnConfig.letterStyle === "letter";
  const isMultiClass = filters.allClasses === "true" || filters.allClasses === true;
  let className = "";
  try {
    className = isMultiClass
      ? filters.specificClass || "All Classes"
      : (await controller.getDatabaseNameFromRequest(req)) || "";
  } catch (e) {
    className = "";
  }
  const now = new Date();
  const templateData = {
    className,
    locationName: str(filters.locationName),
    producedDate: now.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" }),
    producedTime: now.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }),
    theme: str(cbnConfig.theme) || "#000000",
    pdfLandscape: !!cbnConfig.pdfLandscape,
    isLetter,
    letterParagraph: isLetter ? letterParagraph(total) : "",
    debitNarrationTitle: cbnConfig.debitNarration || "",
    letters: ["a", "b", "c", "d", "e"],
    logoDataUrl: profile.logo || "",
    agencyName: profile.name.toUpperCase(),
    addressLines: profile.addressLines.map((l) => l.toUpperCase()),
    cbnAccountNumber: str(cbnConfig.cbnAccountNumber),
    cbnBranchLines: cbnConfig.cbnBranchLines,
    period,
    purpose,
    banks: banks.map((b, i) => ({
      sn: i + 1,
      bank: b.bank,
      items: b.items.toLocaleString("en-US"),
      amount: money(b.amount),
      purpose,
    })),
    totalItems: rows.length.toLocaleString("en-US"),
    totalAmount: money(total),
    amountWords: amountInWords(total),
    details: rows.map((r, i) => ({
      sn: i + 1,
      bank: r.bank,
      code: r.code,
      name: r.name,
      account: r.account,
      amount: money(r.amount),
    })),
    detailNarration: cbnConfig.detailNarration,
    reference: cbnConfig.reference,
    valueDate,
    addDebitLine: !!cbnConfig.addDebitLine,
    debitNarration: cbnConfig.debitNarration,
  };
  if (isLetter) {
    // DSA letter: the beneficiaries are listed in the letter itself, with the
    // signature and thumb print blocks under them (names typed at print).
    templateData.letterList = rows.map((r, i) => ({
      sn: i + 1, bank: r.bank, code: r.code, name: r.name, account: r.account,
      amount: plainAmount(r.amount), description: letterDescription(filters, r),
    }));
    templateData.letterTotal = plainAmount(total);
    Object.assign(templateData, letterNames(filters));
  }

  const pdfBuffer = await controller.generatePDFWithFallback(
    path.join(__dirname, "../../templates/cbn-schedule.html"),
    templateData,
    {
      format: "A4",
      landscape: !!cbnConfig.pdfLandscape,
      marginTop: "5mm",
      marginBottom: "5mm",
      marginLeft: "5mm",
      marginRight: "5mm",
    },
  );

  exportFilename.setDownloadHeaders(res, await fileName(req, filters, "pdf"));
  res.send(pdfBuffer);
}

// Entry point used by ReportController.generatePaymentsByBank
async function generate(controller, data, filters, format, req, res) {
  const isMultiClass = filters.allClasses === "true" || filters.allClasses === true;
  const rows = flattenRows(data, isMultiClass);
  if (rows.length === 0) {
    throw new Error("No data available for the selected filters");
  }
  if (format === "excel") return sendExcel(rows, filters, req, res);
  return sendPdf(controller, rows, filters, req, res);
}

module.exports = { generate, amountInWords, flattenRows, bankSummary };
