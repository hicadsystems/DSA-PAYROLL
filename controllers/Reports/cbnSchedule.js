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
// Agency-specific text (address, CBN account, narration...) lives in
// config/cbn-schedule.js.
// ============================================================================
const path = require("path");
const ExcelJS = require("exceljs");
const companySettings = require("../helpers/companySettings");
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

function periodText(filters) {
  const m = MONTHS[(parseInt(filters.month, 10) || 0) - 1] || "";
  return `${m} ${str(filters.year)}`.trim();
}

function fileTag(filters) {
  return `${str(filters.month).padStart(2, "0")}_${str(filters.year)}`;
}

// ── Excel upload sheet ────────────────────────────────────────────────────
const THIN = { style: "thin" };
const BOX = { top: THIN, bottom: THIN, left: THIN, right: THIN };

async function sendExcel(rows, filters, res) {
  const valueDate = todayDDMMYYYY();
  const xl = cbnConfig.excel || {};
  const workbook = new ExcelJS.Workbook();
  workbook.creator = cbnConfig.agencyName;
  workbook.created = new Date();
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

  if (xl.letterSheet) addLetterSheet(workbook, rows, filters);

  res.setHeader(
    "Content-Type",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  );
  res.setHeader(
    "Content-Disposition",
    `attachment; filename=cbn_schedule_${fileTag(filters)}.xlsx`,
  );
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

// Cover letter as an Excel sheet (DSA): per-bank totals, blanks to fill by hand
function addLetterSheet(workbook, rows, filters) {
  const { purpose, banks, total } = letterFigures(rows, filters);
  const theme = str(cbnConfig.theme).replace("#", "").toUpperCase() || "000000";
  const FONT = "Century Gothic";
  const ws = workbook.addWorksheet("Cover Letter", {
    pageSetup: { paperSize: 9, orientation: "portrait", fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
  });
  [9, 30, 16, 24, 46].forEach((w, i) => (ws.getColumn(i + 1).width = w));
  const f = (size, bold = false, color) => ({ name: FONT, size, bold, ...(color ? { color: { argb: "FF" + color } } : {}) });
  let r = 1;
  const line = (text, opts = {}) => {
    ws.mergeCells(r, 1, r, 5);
    const c = ws.getCell(r, 1);
    c.value = text;
    c.font = opts.font || f(14);
    c.alignment = { horizontal: opts.align || "left", vertical: "middle", wrapText: !!opts.wrap };
    if (opts.height) ws.getRow(r).height = opts.height;
    r++;
  };

  line(cbnConfig.agencyName, { font: f(22, true, theme), align: "center", height: 32 });
  for (const a of cbnConfig.addressLines || []) line(a, { font: f(12, true), align: "center" });
  r++;
  line("Ref No: ");
  r++;
  const branch = cbnConfig.cbnBranchLines || [];
  branch.forEach((b, i) => {
    ws.getCell(r, 1).value = b;
    ws.getCell(r, 1).font = f(14, true);
    if (i === branch.length - 1) {
      ws.getCell(r, 5).value = "Date: ";
      ws.getCell(r, 5).font = f(14);
    }
    r++;
  });
  r++;
  line(letterParagraph(total), { wrap: true, height: 92 });
  r++;

  const head = ["Serial", "Bank", "No. of Beneficiary", "Amount (\u20A6)", "Purpose"];
  const headRow = ws.getRow(r);
  head.forEach((h, i) => {
    const c = headRow.getCell(i + 1);
    c.value = h;
    c.font = f(14, true, "FFFFFF");
    c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF" + theme } };
    c.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
    c.border = BOX;
  });
  headRow.height = 40;
  r++;
  const lettersRow = ws.getRow(r);
  head.forEach((_, i) => {
    const c = lettersRow.getCell(i + 1);
    c.value = `(${LETTERS[i]})`;
    c.font = f(14, true);
    c.alignment = { horizontal: "center" };
    c.border = BOX;
  });
  r++;
  banks.forEach((b, i) => {
    const row = ws.getRow(r++);
    [i + 1, b.bank, b.items, b.amount, purpose].forEach((v, k) => {
      const c = row.getCell(k + 1);
      c.value = v;
      c.font = f(14);
      c.border = BOX;
      c.alignment = {
        vertical: "middle",
        wrapText: k === 4,
        indent: k === 1 || k === 3 || k === 4 ? 1 : 0,
        horizontal: k === 0 || k === 2 ? "center" : k === 3 ? "right" : "left",
      };
    });
    row.getCell(4).numFmt = "#,##0.00";
    row.height = 40;
  });
  const tot = ws.getRow(r++);
  ["", "Total", rows.length, total, cbnConfig.debitNarration || ""].forEach((v, k) => {
    const c = tot.getCell(k + 1);
    c.value = v;
    c.font = f(14, true, k === 4 ? undefined : theme);
    c.border = BOX;
    c.alignment = {
      vertical: "middle",
      indent: k === 1 || k === 3 || k === 4 ? 1 : 0,
      horizontal: k === 2 ? "center" : k === 3 ? "right" : "left",
    };
  });
  tot.getCell(4).numFmt = "#,##0.00";
  tot.height = 26;
  r++;

  line("ALL DUE PROCESS COMPLIED WITH", { font: f(14, true) });
  r++;
  const pair = (left, right, bold = false) => {
    ws.mergeCells(r, 1, r, 3);
    ws.getCell(r, 1).value = left;
    ws.getCell(r, 1).font = f(14, bold);
    ws.mergeCells(r, 4, r, 5);
    ws.getCell(r, 4).value = right;
    ws.getCell(r, 4).font = f(14, bold);
    ws.getRow(r).height = bold ? 22 : 28;
    r++;
  };
  const block = (leftHead, rightHead) => {
    pair(leftHead, rightHead, true);
    pair("Name: ", "Name: ");
    pair("Signature: ____________     Thumb Print", "Signature: ____________     Thumb Print");
    pair("Date: ", "Date: ");
    pair("GSM No: ", "GSM No: ");
    r++;
  };
  block("Authorised Signatory:", "Submitted for Confirmation by:");
  block("Authorised Signatory:", "Confirmed Before Me:");
}

// ── PDF: E-Payment Schedule + beneficiary list ───────────────────────────
async function sendPdf(controller, rows, filters, res) {
  const { period, purpose, banks, total } = letterFigures(rows, filters);
  const valueDate = todayDDMMYYYY();
  const image = await companySettings.getSettingsFromFile("./public/photos/logo.png");

  const isLetter = cbnConfig.letterStyle === "letter";
  const templateData = {
    theme: str(cbnConfig.theme) || "#000000",
    isLetter,
    letterParagraph: isLetter ? letterParagraph(total) : "",
    debitNarrationTitle: cbnConfig.debitNarration || "",
    letters: ["a", "b", "c", "d", "e"],
    logoDataUrl: image.logoDataUrl || "",
    agencyName: cbnConfig.agencyName,
    addressLines: cbnConfig.addressLines,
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
      marginTop: "10mm",
      marginBottom: "10mm",
      marginLeft: "10mm",
      marginRight: "10mm",
    },
  );

  res.setHeader("Content-Type", "application/pdf");
  res.setHeader(
    "Content-Disposition",
    `attachment; filename=cbn_schedule_${fileTag(filters)}.pdf`,
  );
  res.send(pdfBuffer);
}

// Entry point used by ReportController.generatePaymentsByBank
async function generate(controller, data, filters, format, res) {
  const isMultiClass = filters.allClasses === "true" || filters.allClasses === true;
  const rows = flattenRows(data, isMultiClass);
  if (rows.length === 0) {
    throw new Error("No data available for the selected filters");
  }
  if (format === "excel") return sendExcel(rows, filters, res);
  return sendPdf(controller, rows, filters, res);
}

module.exports = { generate, amountInWords, flattenRows, bankSummary };
