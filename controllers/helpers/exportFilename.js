// ============================================================================
// controllers/helpers/exportFilename.js
//
// Server side of the download-name rule. The naming itself lives in
// public/script/export-filename.js, which the browser loads too, so server and
// browser always produce the same name:
//
//   control_sheet_Officers_Location-Abuja_Nov-2026.pdf
//
//   const exportFilename = require("../helpers/exportFilename");
//   const name = await exportFilename.forRequest(req, {
//     report: "control_sheet",
//     filters: { Location: req.query.location },
//     period: { year, month },
//     ext: "pdf",
//   });
//   exportFilename.setDownloadHeaders(res, name);  // Content-Type + Content-Disposition
// ============================================================================

const shared = require("../../public/script/export-filename.js");
const pool = require("../../config/db");
const companySettings = require("./companySettings");

const CONTENT_TYPES = {
  pdf: "application/pdf",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xls: "application/vnd.ms-excel",
  csv: "text/csv; charset=utf-8",
  zip: "application/zip",
  txt: "text/plain; charset=utf-8",
  html: "text/html; charset=utf-8",
  json: "application/json",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};

const classNameCache = new Map(); // db_name -> classname

/**
 * Display name of the payroll class the request is working in
 * (py_payrollclass.classname for req.current_class), cached.
 */
async function getPayrollClassName(reqOrDb) {
  const db =
    typeof reqOrDb === "string" ? reqOrDb : reqOrDb && (reqOrDb.current_class || reqOrDb.query?.payrollClass);
  if (!db) return "";
  if (classNameCache.has(db)) return classNameCache.get(db);
  let name = db;
  try {
    const [rows] = await pool.rawQuery(
      `SELECT classname FROM ${companySettings.masterTable("py_payrollclass")} WHERE db_name = ? LIMIT 1`,
      [db],
    );
    if (rows && rows[0] && rows[0].classname) name = String(rows[0].classname).trim();
    else if (typeof pool.getPayrollClassFromDatabase === "function") {
      name = pool.getPayrollClassFromDatabase(db) || db;
    }
  } catch (e) {
    try {
      name = (pool.getPayrollClassFromDatabase && pool.getPayrollClassFromDatabase(db)) || db;
    } catch (_) {}
  }
  classNameCache.set(db, name);
  return name;
}

/** Build a file name (sync). See public/script/export-filename.js for options. */
function buildExportFilename(opts) {
  return shared.build(opts);
}

/**
 * Build a file name using the request's payroll class unless opts.payrollClass
 * is given (pass "" to leave the class out).
 */
async function forRequest(req, opts = {}) {
  const o = { ...opts };
  if (o.payrollClass === undefined) o.payrollClass = await getPayrollClassName(req);
  if (o.period === "current") o.period = await currentPeriod();
  return shared.build(o);
}

/**
 * Processing month/year from the Company Profile, for reports that have no
 * period filter of their own (listings, audit checks). Falls back to today.
 * forRequest() accepts period: "current" as a shorthand for this.
 */
async function currentPeriod() {
  try {
    const p = await companySettings.getProfile();
    if (p && p.processYear && p.processMonth) return { year: p.processYear, month: p.processMonth };
  } catch (_) {}
  const d = new Date();
  return { year: d.getFullYear(), month: d.getMonth() + 1 };
}

/**
 * Turn request values into name filters: pickFilters(req.query, { Location: "location",
 * Bank: ["bank", "bankName"] }) -> { Location: <first non-empty value>, Bank: ... }.
 * Empty / "All" values are dropped later by build().
 */
function pickFilters(source, map) {
  const out = {};
  if (!source || !map) return out;
  Object.keys(map).forEach((label) => {
    const keys = Array.isArray(map[label]) ? map[label] : [map[label]];
    for (const k of keys) {
      const v = source[k];
      if (v !== undefined && v !== null && String(v).trim() !== "") {
        out[label] = v;
        break;
      }
    }
  });
  return out;
}

/** Content-Disposition value safe for any file name. */
function contentDisposition(filename, type = "attachment") {
  const ascii = String(filename).replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

/** Set Content-Type (from the extension unless given) and Content-Disposition. */
function setDownloadHeaders(res, filename, contentType, disposition = "attachment") {
  const ext = String(filename).split(".").pop().toLowerCase();
  const type = contentType || CONTENT_TYPES[ext];
  if (type) res.setHeader("Content-Type", type);
  res.setHeader("Content-Disposition", contentDisposition(filename, disposition));
  return filename;
}

module.exports = {
  buildExportFilename,
  build: buildExportFilename,
  forRequest,
  currentPeriod,
  pickFilters,
  formatPeriod: shared.formatPeriod,
  getPayrollClassName,
  contentDisposition,
  setDownloadHeaders,
  CONTENT_TYPES,
};
