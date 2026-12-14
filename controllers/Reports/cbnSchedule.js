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
//            debiting the agency's CBN account with the total.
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

function amountInWords(amount) {
  const total = round2(Math.abs(amount));
  const naira = Math.floor(total);
  const kobo = Math.round((total - naira) * 100);
  let w = `${integerWords(naira)} NAIRA`;
  if (kobo) w += `, ${integerWords(kobo)} KOBO`;
  return `${w} ONLY`;
}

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
async function sendExcel(rows, filters, res) {
  const valueDate = todayDDMMYYYY();
  const workbook = new ExcelJS.Workbook();
  workbook.creator = cbnConfig.agencyName;
  workbook.created = new Date();
  const ws = workbook.addWorksheet("CBN Schedule");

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
  ws.getColumn(5).numFmt = "#,##0.00";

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

// ── PDF: E-Payment Schedule + beneficiary list ───────────────────────────
async function sendPdf(controller, rows, filters, res) {
  const period = periodText(filters);
  const banks = bankSummary(rows);
  const total = round2(rows.reduce((s, r) => s + r.amount, 0));
  const purpose = `${cbnConfig.purpose} ${period}`.trim();
  const valueDate = todayDDMMYYYY();
  const image = await companySettings.getSettingsFromFile("./public/photos/logo.png");

  const templateData = {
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
