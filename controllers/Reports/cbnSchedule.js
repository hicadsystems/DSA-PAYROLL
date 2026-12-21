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
    filters: { Bank: filters.bankName },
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
  };
}

function letterDescription(filters) {
  return `${cbnConfig.purpose} ${periodText(filters)}`.trim().toUpperCase();
}

function addDsaLetterSheet(workbook, rows, filters, profile) {
  const ws = workbook.addWorksheet("CBN Letter", {
    pageSetup: {
      paperSize: 9, orientation: "portrait", fitToPage: true, fitToWidth: 1, fitToHeight: 0,
      margins: { left: 0.3, right: 0.3, top: 0.4, bottom: 0.4, header: 0.2, footer: 0.2 },
    },
    views: [{ showGridLines: false }],
  });
  // A..G: the list; H: room for the right-hand thumb print boxes
  const widths = [6, 18, 10, 30, 16, 15, 44, 16];
  widths.forEach((w, i) => (ws.getColumn(i + 1).width = w));
  const FONT = { name: "Calibri", size: 11 };
  const cell = (r, c, value, font = {}, align) => {
    const x = ws.getCell(r, c);
    x.value = value;
    x.font = { ...FONT, ...font };
    if (align) x.alignment = align;
    return x;
  };
  const total = round2(rows.reduce((s, r) => s + r.amount, 0));
  const names = letterNames(filters);
  const description = letterDescription(filters);
  const acct = str(cbnConfig.cbnAccountNumber);

  let r = 1;
  ws.mergeCells(r, 1, r, 7);
  cell(r, 1, "RESTRICTED", { size: 9 }, { horizontal: "center" });
  r += 2;
  ws.mergeCells(r, 1, r, 7);
  cell(r, 1, profile.name.toUpperCase(), { size: 15, bold: true }, { horizontal: "center" });
  r++;
  // Logo (bigger), centred over the list, from this row down
  const logoTop = r;
  const logoRows = 9;
  for (let i = 0; i < logoRows; i++) ws.getRow(r + i).height = 17;
  addCentredLogo(workbook, ws, profile, widths.slice(0, 7), logoTop - 1 + 0.1, 150);
  cell(r, 1, { richText: [{ text: "Ref No: ", font: FONT }, { text: "________________________", font: FONT }] });
  const branch = cbnConfig.cbnBranchLines || [];
  branch.forEach((b, i) => cell(r + 2 + i, 1, b, { bold: true }));
  const dateRow = r + 5;
  cell(dateRow, 6, "Date:");
  cell(dateRow, 7, titleCase(periodText(filters)));
  r += logoRows + 1;

  ws.mergeCells(r, 1, r, 7);
  const words = titleCase(amountInWords(total, { only: false }));
  cell(r, 1, {
    richText: [
      { text: `Please credit the account of the underlisted beneficiaries and debit our ${cbnConfig.accountLabel || "Account"} number `, font: FONT },
      { text: acct || "________________", font: { ...FONT, bold: true } },
      { text: " with the total sum of ", font: FONT },
      { text: `${words} (\u20A6${money(total)})`, font: { ...FONT, bold: true } },
      { text: " only as per the details shown below:", font: FONT },
    ],
  }, {}, { wrapText: true, vertical: "top" });
  ws.getRow(r).height = 34;
  r += 1;

  const heads = ["S/N", "BANK", "BANK CODE", "BENEFICIARY NAME/INITIALS", "ACCOUNT NUMBER", "AMOUNT (\u20A6)", "DESCRIPTION"];
  heads.forEach((h, i) => {
    const x = cell(r, i + 1, h, { bold: true }, { horizontal: "center", vertical: "middle", wrapText: true });
    x.border = BOX;
  });
  ws.getRow(r).height = 30;
  const headRow = r;
  r++;
  rows.forEach((row, i) => {
    const vals = [i + 1, row.bank, row.code, row.name, row.account, row.amount, description];
    vals.forEach((v, c) => {
      const x = cell(r, c + 1, v);
      x.border = BOX;
      if (c === 0) x.alignment = { horizontal: "right", indent: 1 };
      if (c === 1 || c === 3 || c === 4 || c === 6) x.alignment = { indent: 1 };
      if (c === 2) { x.numFmt = "@"; x.alignment = { horizontal: "center" }; }
      if (c === 4) x.numFmt = "@";
      if (c === 5) { x.numFmt = "0.00"; x.alignment = { horizontal: "right", indent: 1 }; }
    });
    r++;
  });
  ws.pageSetup.printTitlesRow = `${headRow}:${headRow}`;
  r += 1;

  // Signatures: left A..D (thumb box in D), right E..H (thumb box in H)
  const box = (top, col) => {
    ws.mergeCells(top, col, top + 2, col);
    const x = ws.getCell(top, col);
    x.border = BOX;
    cell(top + 3, col, "Thumb Print", { size: 10 }, { horizontal: "center" });
  };
  const nameValue = (name) => ({
    richText: [{ text: "Name:  ", font: FONT }, { text: name ? name.toUpperCase() : "______________________", font: { ...FONT, bold: !!name } }],
  });
  // title, Name, Signature, Date one under the other; thumb box beside Name..Date
  const block = (top, col, boxCol, title, name, bold) => {
    cell(top, col, title, { bold });
    cell(top + 1, col, nameValue(name));
    cell(top + 2, col, "Signature:");
    cell(top + 3, col, "Date:");
    box(top + 1, boxCol);
  };
  cell(r, 1, "ALL DUE PROCESS COMPLIED WITH");
  const first = r + 1;
  for (let i = r; i < first + 12; i++) ws.getRow(i).height = 22;
  block(first, 1, 4, "Authorized Signatory:", names.signatories[0], true);
  block(r, 6, 8, "Submitted for Confirmation by", names.submittedBy, false);
  block(first + 6, 1, 4, "Authorized Signatory:", names.signatories[1], true);
  block(first + 5, 6, 8, "Confirmed Before Me:", names.confirmedBy, true);
  ws.pageSetup.printArea = `A1:H${first + 11}`;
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
    addDsaLetterSheet(workbook, rows, filters, profile);
  } else {
    addScheduleSheet(workbook, exporter, rows, filters, valueDate, profile);
    if ((cbnConfig.excel || {}).letterSheet) addLetterSheet(workbook, exporter, rows, filters, profile);
    addUploadSheet(workbook, rows, valueDate);
  }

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
  const { purpose, banks, total } = letterFigures(rows, filters);
  const primary = exporter.config.colors.primary;
  const ws = workbook.addWorksheet("Cover Letter", {
    pageSetup: { paperSize: 9, orientation: "portrait", fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
  });
  const columns = [
    { header: "Serial", key: "sn", width: 9, align: "center" },
    { header: "Bank", key: "bank", width: 30 },
    { header: "No. of Beneficiary", key: "items", width: 16, align: "center", wrapText: true },
    { header: "Amount", key: "amount", width: 20, align: "right", numFmt: "\u20A6#,##0.00" },
    { header: "Purpose", key: "purpose", width: 40, wrapText: true },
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
  text(r, 1, "Ref No: ");
  // Company logo in the middle, beside Ref No and the addressee
  addCentredLogo(workbook, ws, profile, columns.map((c) => c.width), r - 1 + 0.1, 80);
  r += 2;
  const branch = cbnConfig.cbnBranchLines || [];
  branch.forEach((b, i) => {
    text(r, 1, b, { bold: true });
    if (i === branch.length - 1) text(r, 5, "Date: ");
    r++;
  });
  r++;
  ws.mergeCells(r, 1, r, columns.length);
  const p = text(r, 1, letterParagraph(total));
  p.alignment = { wrapText: true, vertical: "top" };
  ws.getRow(r).height = 48;
  r += 2;

  exporter.addColumnHeaders(ws, columns, r);
  r++;
  const lettersRow = ws.getRow(r);
  columns.forEach((_, i) => {
    const c = lettersRow.getCell(i + 1);
    c.value = `(${LETTERS[i]})`;
    c.font = { size: 9, color: { argb: "FF4A4A4A" } };
    c.alignment = { horizontal: "center" };
    c.border = LIGHT_BOX;
  });
  r++;
  const data = banks.map((b, i) => ({ sn: i + 1, bank: b.bank, items: b.items, amount: b.amount, purpose }));
  r = exporter.addDataRows(ws, data, columns, r);
  exporter.addTotalsRow(
    ws,
    { label: "Total", values: { 3: rows.length, 4: total } },
    columns,
    r,
  );
  ws.getCell(r, 3).numFmt = "0";
  ws.getCell(r, 3).alignment = { horizontal: "center" };
  ws.getCell(r, 5).value = cbnConfig.debitNarration || "";
  ws.getCell(r, 5).font = { bold: true };
  r += 2;

  text(r, 1, "ALL DUE PROCESS COMPLIED WITH", { bold: true, color: { argb: primary } });
  r += 2;
  const pair = (left, right, head = false) => {
    ws.mergeCells(r, 1, r, 2);
    ws.mergeCells(r, 4, r, 5);
    const font = head ? { bold: true, color: { argb: primary } } : {};
    const a = text(r, 1, left, font);
    const b = text(r, 4, right, font);
    if (head) {
      const line = { bottom: { style: "thin", color: { argb: primary } } };
      a.border = line;
      b.border = line;
    }
    ws.getRow(r).height = head ? 20 : 24;
    r++;
  };
  const block = (leftHead, rightHead) => {
    pair(leftHead, rightHead, true);
    pair("Name: ", "Name: ");
    pair("Signature: ______________   Thumb Print", "Signature: ______________   Thumb Print");
    pair("Date: ", "Date: ");
    pair("GSM No: ", "GSM No: ");
    r++;
  };
  block("Authorised Signatory", "Submitted for Confirmation by");
  block("Authorised Signatory", "Confirmed Before Me");
}

// ── PDF: E-Payment Schedule + beneficiary list ───────────────────────────
async function sendPdf(controller, rows, filters, req, res) {
  const { period, purpose, banks, total } = letterFigures(rows, filters);
  const valueDate = todayDDMMYYYY();
  const profile = await companySettings.getProfile();

  const isLetter = cbnConfig.letterStyle === "letter";
  if (isLetter) {
    const names = letterNames(filters);
    const description = letterDescription(filters);
    const pdf = await controller.generatePDFWithFallback(
      path.join(__dirname, "../../templates/cbn-letter.html"),
      {
        agencyName: profile.name.toUpperCase(),
        logoDataUrl: profile.logo || "",
        cbnBranchLines: cbnConfig.cbnBranchLines || [],
        period: titleCase(period),
        accountLabel: cbnConfig.accountLabel || "Account",
        cbnAccountNumber: str(cbnConfig.cbnAccountNumber),
        amountWordsTitle: titleCase(amountInWords(total, { only: false })),
        totalAmount: money(total),
        details: rows.map((r, i) => ({
          sn: i + 1, bank: r.bank, code: r.code, name: r.name, account: r.account,
          amount: plainAmount(r.amount), description,
        })),
        signatories: names.signatories,
        submittedBy: names.submittedBy,
        confirmedBy: names.confirmedBy,
      },
      { format: "A4", landscape: false, marginTop: "8mm", marginBottom: "10mm", marginLeft: "8mm", marginRight: "8mm" },
    );
    exportFilename.setDownloadHeaders(res, await fileName(req, filters, "pdf"));
    return res.send(pdf);
  }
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

  const pdfBuffer = await controller.generatePDFWithFallback(
    path.join(__dirname, "../../templates/cbn-schedule.html"),
    templateData,
    {
      format: "A4",
      landscape: false,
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
