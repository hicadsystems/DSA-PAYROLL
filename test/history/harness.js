// ============================================================================
// test/history/harness.js
//
// Loads the real report services with a fake database pool (no MySQL
// needed) and records every SQL statement they send. The tests then rewrite
// those statements for a past month and check the result.
// ============================================================================
"use strict";

const path = require("path");
const Module = require("module");

const ROOT = path.join(__dirname, "..", "..");

// ── Fake rows ───────────────────────────────────────────────────────────────
// One row that answers any column the services read, with values that keep
// their code paths going (calculation finished, one employee, one batch...).
const ROW_VALUES = {
  sun: 999,
  count: 1,
  total: 1,
  n: 1,
  year: 2026,
  ord: 2026,
  month: 5,
  mth: 5,
  pmth: 4,
  dateleft: null,
  empl_id: "E001",
  his_empno: "E001",
  employee_id: "E001",
  numb: "E001",
  his_type: "BP001",
  amtthismth: 1000,
  db_name: "hicaddata",
  classname: "OFFICERS",
  classcode: "1",
};

function fakeRow() {
  return new Proxy(
    {},
    {
      get(_t, key) {
        if (typeof key !== "string") return undefined;
        if (key === "then" || key === "toJSON" || key === "length") return undefined;
        const k = key.toLowerCase();
        if (k in ROW_VALUES) return ROW_VALUES[k];
        return "1";
      },
      has() {
        return true;
      },
    },
  );
}

// ── Fake pool ───────────────────────────────────────────────────────────────
function createFakePool() {
  const captured = [];
  let currentDb = "hicaddata";
  const record = async (sql, params) => {
    const text = typeof sql === "string" ? sql : sql && sql.sql;
    captured.push({ sql: text, params, label: pool.label, db: currentDb });
    if (pool.responder) return pool.responder(text, params);
    if (/^\s*CALL\b/i.test(text)) return [[[fakeRow()], []], []];
    return [[fakeRow()], []];
  };
  const pool = {
    label: null,
    responder: null, // optional (sql, params) => result, for tests
    captured,
    query: record,
    execute: record,
    smartQuery: record,
    getCurrentDatabase: () => currentDb,
    getMasterDb: () => "hicaddata",
    getDatabaseFromPayrollClass: () => "hicaddata1",
    useDatabase(db) {
      currentDb = db;
    },
    clearSession() {},
    _getSessionContext: () => null,
    getConnection: async () => ({
      query: record,
      execute: record,
      release() {},
      beginTransaction: async () => {},
      commit: async () => {},
      rollback: async () => {},
    }),
  };
  return pool;
}

function stubModule(relPath, exports) {
  const file = require.resolve(path.join(ROOT, relPath));
  const m = new Module(file, module);
  m.filename = file;
  m.loaded = true;
  m.exports = exports;
  require.cache[file] = m;
  return file;
}

let installed = null;

/**
 * Replace config/db (and db-config) with a fake pool; returns the pool.
 * Call before requiring anything that loads config/db. Same pool every call.
 */
function installFakePool() {
  if (installed) return installed;
  const pool = createFakePool();
  installed = pool;
  stubModule("config/db.js", pool);
  const fakeConfig = {
    databases: { officers: "hicaddata", wofficers: "hicaddata1" },
  };
  stubModule("config/db-config.js", {
    getConfigSync: () => fakeConfig,
    getConfig: async () => fakeConfig,
  });
  return pool;
}

function load(relPath) {
  try {
    return require(path.join(ROOT, relPath));
  } catch (err) {
    if (err.code === "MODULE_NOT_FOUND" && err.message.includes(relPath.replace(/\.js$/, ""))) {
      return null; // this app has no such service
    }
    throw err;
  }
}

// ── Report calls that can run for a past month ──────────────────────────────
// Every route that has historicalReportMiddleware ends up in one of these
// service methods (controllers only add a py_payrollclass lookup). Each is
// called with the filter combinations the screens send, so all branches of
// the dynamic SQL are recorded. Tax is included although its screen sends
// no year (so it never enters history mode today).
const Y = 2026;
const M = 5;
const base = { year: Y, month: M };

const SCENARIOS = [
  ["services/Reports/controlSheetService.js", "getControlSheet", [
    [base],
    [{ ...base, location: "LOC1" }],
    [{ ...base, payrollClass: "1" }],
  ]],
  ["services/Reports/reportServices.js", "getPaymentsByBank", [
    [{ ...base, summaryOnly: "true" }],
    [{ ...base, summaryOnly: "false" }],
    [{ ...base, summaryOnly: "false", cbnFormat: "true" }],
    [{ ...base, summaryOnly: "false", cbnFormat: "true", paymentType: "PT312", location: "LOC1" }],
    [{ ...base, summaryOnly: "true", paymentType: "PT312" }],
    [{ ...base, summaryOnly: "false", cbnFormat: "true", paymentType: "DSS_SALARY", location: "LOC1" }],
    [{ ...base, summaryOnly: "false", cbnFormat: "true", paymentType: "PT302,PT312", location: "LOC1" }],
    [{ ...base, summaryOnly: "true", paymentType: "PT302,PT312" }],
    [{ ...base, summaryOnly: "true", paymentType: "DSS_SALARY", location: "__NONE__" }],
    [{ ...base, summaryOnly: "false", location: "__NONE__" }],
    [{ ...base, summaryOnly: "true", bankName: "011" }],
    [{ ...base, summaryOnly: "false", bankName: "011", location: "LOC1" }],
    [{ ...base, allClasses: "true", specificClass: "2" }],
    [{ ...base, allClasses: "true" }],
  ]],
  ["services/Reports/reportServices.js", "getEarningsDeductionsAnalysis", [
    [{ ...base, summaryOnly: "true" }],
    [{ ...base, summaryOnly: "false" }],
    [{ ...base, summaryOnly: "false", paymentType: "PR306", location: "LOC1" }],
  ]],
  ["services/Reports/reportServices.js", "getLoanAnalysis", [
    [base],
    [{ ...base, location: "LOC1" }],
  ]],
  ["services/Reports/reportServices.js", "getPaymentsDeductionsByBank", [
    [{ ...base, summaryOnly: "true" }],
    [{ ...base, summaryOnly: "false" }],
    [{ ...base, summaryOnly: "false", bankName: "011", paymentType: "BP001", location: "LOC1" }],
  ]],
  ["services/Reports/reportServices.js", "getAvailableBanks", [[]]],
  // DSA only (location filter); skipped where the method does not exist.
  ["services/Reports/reportServices.js", "getAvailableLocations", [[]]],
  ["services/Reports/reportServices.js", "getLocationName", [["LOC1"]]],
  ["services/Reports/salarySummaryService.js", "getSalarySummary", [
    [base],
    [{ ...base, location: "LOC1" }],
  ]],
  ["services/Reports/salarySummaryService.js", "getAvailableLocations", [[]]],
  ["services/Reports/nhfReportService.js", "getNHFReport", [
    [{ ...base, summaryOnly: "true" }],
    [{ ...base, summaryOnly: "false" }],
    [{ ...base, summaryOnly: "false", location: "LOC1" }],
  ]],
  ["services/Reports/nsitfReportService.js", "getNSITFReport", [
    [{ ...base, summaryOnly: "true" }],
    [{ ...base, summaryOnly: "false" }],
    [{ ...base, summaryOnly: "true", pfaCode: "P1", paymentCodes: "PR310,PR311" }],
    [{ ...base, summaryOnly: "false", pfaCode: "P1", paymentCodes: ["PR310"], location: "LOC1" }],
  ]],
  ["services/Reports/nsitfReportService.js", "getAvailablePFAs", [[]]],
  ["services/Reports/nsitfReportService.js", "getNSITFPaymentCodes", [[]]],
  ["services/Reports/taxReportServices.js", "getTaxReport", [
    [{ ...base, summaryOnly: "true" }],
    [{ ...base, summaryOnly: "false" }],
    [{ ...base, summaryOnly: "false", taxState: "LA", location: "LOC1" }],
  ]],
  ["services/Reports/taxReportServices.js", "getAvailableTaxStates", [[]]],
  ["services/audit-trail/rangePaymentServices.js", "getPaymentsByBankInRange", [
    [{ ...base, summaryOnly: "true", minAmount: 0, maxAmount: 100000 }],
    [{ ...base, summaryOnly: "false", minAmount: 0, maxAmount: 100000, bankName: "011" }],
    [{ ...base, allClasses: "true", minAmount: 0, maxAmount: 100000 }],
  ]],
  ["services/audit-trail/rangePaymentServices.js", "getAvailableBanks", [[]]],
  ["services/Reports/payslipGenerationService.js", "generatePayslips", [
    [{ ...base, station: "TEST", optall: "1", wxdate: "20260531" }],
    [{ ...base, station: "TEST", optrange: "1", empno1: "E001", empno2: "E999", branch: "1" }],
    [{ ...base, station: "TEST", optbank: "1", empno1: "011" }],
    [{ ...base, station: "TEST", optloc: "1", empno1: "LOC1" }],
    [{ ...base, station: "TEST", optindividual: "1", empno1: "E001" }],
    [{ ...base, station: "TEST", empIds: ["E001", "E002"] }],
    [{ ...base, station: "TEST", optall: "1", location: "LOC1" }],
  ]],
  ["services/Reports/payrollRegisterService.js", "generatePayrollRegister", [
    [{ period: "202605", username: "TEST", reportType: "both" }],
  ]],
  ["services/Reports/salaryHistoryService.js", "generateSalaryHistory", [
    [{ fromPeriod: "202601", toPeriod: "202605", username: "TEST" }],
  ]],
];

/**
 * Run every scenario against the fake pool.
 * Returns { queries: [{sql, params, label}], skipped: [string], errors: [] }.
 */
async function captureReportQueries() {
  const pool = installFakePool();
  pool.captured.length = 0;
  const skipped = [];
  const errors = [];
  for (const [file, method, argSets] of SCENARIOS) {
    const svc = load(file);
    if (!svc || typeof svc[method] !== "function") {
      skipped.push(`${file} ${method}`);
      continue;
    }
    for (const args of argSets) {
      pool.label = `${path.basename(file, ".js")}.${method}(${JSON.stringify(args[0] || {})})`;
      try {
        await svc[method](...args);
      } catch (err) {
        errors.push(`${pool.label}: ${err.message}`);
      }
    }
  }
  pool.label = null;
  return { queries: pool.captured.slice(), skipped, errors, pool };
}

module.exports = {
  ROOT,
  installFakePool,
  createFakePool,
  captureReportQueries,
  fakeRow,
  SCENARIOS,
};
