// ============================================================================
// services/helpers/historicalReportWrapper.js
//
// Lets the report services, written for the current payroll month, produce
// reports for a closed (past) month: pool.query is intercepted and, while a
// request is in "history mode", each query is rewritten by
// historicalSqlTransform.js to read py_payhistory instead of the current
// month's tables.
//
// History mode belongs to ONE request: it is kept in an AsyncLocalStorage
// context that the history middleware opens around the rest of that request
// (runWithPeriod). Other requests running at the same time (another user's
// current-month report, data entry, payroll calculation, ...) never see it,
// and it ends with the request, so it cannot leak into the next request or
// session. There is no global on/off switch to forget to reset.
// ============================================================================

const { AsyncLocalStorage } = require("async_hooks");
const pool = require("../../config/db");
const periodValidatorService = require("./periodValidatorService");
const { transformSqlDetailed } = require("./historicalSqlTransform");

// NHF deduction code of this app (NAVY: PR309, DIA/DSA: PR306)
const NHF_CODE = "PR306";

const MONTHS = [
  "", "January", "February", "March", "April", "May", "June", "July",
  "August", "September", "October", "November", "December",
];

const trace = () => process.env.DB_TRACE_QUERIES === "1";

class HistoricalReportWrapper {
  constructor() {
    this.storage = new AsyncLocalStorage();
    this.originalQuery = null;
    // Legacy fields: a copy made with Object.create(wrapper) may set these
    // and call transformQuery(sql) (self-service payslip engine).
    this.currentYear = null;
    this.currentMonth = null;
    this.cumulativeKept = false;
  }

  /**
   * Install the interceptor on pool.query. Call once at start-up; calling
   * again does nothing.
   */
  async initialize() {
    if (this.originalQuery) return;
    this.originalQuery = pool.query.bind(pool);
    const self = this;
    pool.query = function historicalAwareQuery(sql, params, sessionId) {
      return self.interceptQuery(sql, params, sessionId);
    };
    console.log("✅ [WRAPPER] Historical report wrapper initialized");
  }

  /** The period of the current request when it is in history mode, else null. */
  getContext() {
    return this.storage.getStore() || null;
  }

  /**
   * Run fn (and everything it starts) in history mode for ctx.
   * ctx: { year, month, keepMasterCum }
   */
  runWithPeriod(ctx, fn) {
    const store = {
      year: ctx.year,
      month: ctx.month,
      keepMasterCum: !!ctx.keepMasterCum,
      queryCount: 0,
      transformCount: 0,
    };
    return this.storage.run(store, fn);
  }

  /** Run fn outside history mode (e.g. a lookup that must read current data). */
  runCurrent(fn) {
    return this.storage.run(null, fn);
  }

  async interceptQuery(sql, params, sessionId) {
    const ctx = this.getContext();
    if (!ctx) return this.originalQuery(sql, params, sessionId);

    ctx.queryCount++;
    const text = typeof sql === "string" ? sql : sql && sql.sql;
    let result;
    try {
      result = transformSqlDetailed(text, { ...ctx, nhfCode: NHF_CODE });
    } catch (err) {
      throw this.historyError(ctx, err);
    }

    if (result.changes.length === 0) {
      return this.originalQuery(sql, params, sessionId);
    }

    ctx.transformCount++;
    if (trace()) {
      console.log(
        `   🔄 [WRAPPER] ${MONTHS[ctx.month]} ${ctx.year}: ${result.changes.join(", ")}`,
      );
      console.log(`      ${this.truncateSQL(result.sql, 400)}`);
    }

    const finalSql =
      typeof sql === "string" ? result.sql : { ...sql, sql: result.sql };
    try {
      return await this.originalQuery(finalSql, params, sessionId);
    } catch (err) {
      throw this.historyError(ctx, err);
    }
  }

  /** A query error with a message that says which past month failed. */
  historyError(ctx, err) {
    const e = new Error(
      `The report for ${MONTHS[ctx.month] || ctx.month} ${ctx.year} could not be read from pay history: ${err.message}`,
    );
    e.code = err.code;
    e.errno = err.errno;
    e.sqlMessage = err.sqlMessage;
    e.cause = err;
    e.historical = { year: ctx.year, month: ctx.month };
    return e;
  }

  /**
   * Rewrite one query for a past month.
   * With ctx: that period. Without: the current request's period, or the
   * legacy fields (currentYear/currentMonth/cumulativeKept) of a copy made
   * with Object.create(wrapper). Returns sql unchanged when no period is set.
   */
  transformQuery(sql, ctx = null) {
    const period =
      ctx ||
      this.getContext() ||
      (this.currentYear && this.currentMonth
        ? {
            year: this.currentYear,
            month: this.currentMonth,
            keepMasterCum: this.cumulativeKept,
          }
        : null);
    if (!period) return sql;
    return transformSqlDetailed(sql, { ...period, nhfCode: NHF_CODE }).sql;
  }

  /** True when the query would be changed for a past month. */
  needsTransformation(sql) {
    return (
      transformSqlDetailed(sql, { year: 2000, month: 1, nhfCode: NHF_CODE })
        .changes.length > 0
    );
  }

  /**
   * Check the requested period and work out how to read it.
   * Returns { isValid, code, errorMessage, dataSource, ctx }:
   *   dataSource "current": no rewriting needed (ctx null)
   *   dataSource "history": ctx = { year, month, keepMasterCum }
   */
  async resolvePeriod(year, month, database = null) {
    const validation = await this.runCurrent(() =>
      periodValidatorService.validateAndGetDataSource(year, month, database),
    );
    if (!validation.isValid) {
      return { ...validation, ctx: null };
    }
    if (validation.dataSource === "current") {
      return { ...validation, ctx: null };
    }
    const y = parseInt(year, 10);
    const m = parseInt(month, 10);
    const keepMasterCum = await this.monthKeptInCumulative(y, m, validation.period);
    return { ...validation, ctx: { year: y, month: m, keepMasterCum } };
  }

  /**
   * py_mastercum keeps one row per staff per month of the payroll year
   * (his_type = month). For an earlier month of the current payroll year
   * those rows hold that month's PAYE (his_taxmth), tax to date and taxable
   * pay, which older month-ends did not copy to py_payhistory.
   */
  async monthKeptInCumulative(year, month, currentPeriod) {
    try {
      if (!currentPeriod) return false;
      const y = parseInt(year, 10);
      const m = parseInt(month, 10);
      if (
        y !== parseInt(currentPeriod.year, 10) ||
        m >= parseInt(currentPeriod.month, 10)
      ) {
        return false;
      }
      const query = this.originalQuery || pool.query.bind(pool);
      const [rows] = await query(
        "SELECT COUNT(*) AS n FROM py_mastercum WHERE his_type = ?",
        [m],
      );
      return Number((rows && rows[0] && rows[0].n) || 0) > 0;
    } catch (err) {
      console.warn(`   ⚠️ [WRAPPER] Could not check py_mastercum: ${err.message}`);
      return false;
    }
  }

  /**
   * Kept for callers written for the old global switch. History mode is now
   * per request (runWithPeriod), so there is nothing global to reset.
   */
  deactivate() {
    this.currentYear = null;
    this.currentMonth = null;
    this.cumulativeKept = false;
  }

  getStatus() {
    const ctx = this.getContext();
    return {
      isActive: !!ctx,
      currentMonth: ctx ? ctx.month : null,
      currentYear: ctx ? ctx.year : null,
      keepMasterCum: ctx ? ctx.keepMasterCum : false,
      queryCount: ctx ? ctx.queryCount : 0,
      transformCount: ctx ? ctx.transformCount : 0,
    };
  }

  truncateSQL(sql, maxLength = 150) {
    const cleaned = String(sql).replace(/\s+/g, " ").trim();
    if (cleaned.length <= maxLength) return cleaned;
    return cleaned.substring(0, maxLength) + "...";
  }
}

module.exports = new HistoricalReportWrapper();
module.exports.HistoricalReportWrapper = HistoricalReportWrapper;
module.exports.NHF_CODE = NHF_CODE;
