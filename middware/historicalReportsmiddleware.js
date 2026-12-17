// middware/historicalReportsmiddleware.js
//
// Put on report routes (after verifyToken). When the request asks for a
// year and month (?year=2026&month=5):
//   - a malformed period, a future month, a current month whose calculation
//     is not finished, or a past month with no pay history gets a 400 with
//     a message the screen can show, instead of a SQL error later;
//   - a past month runs the rest of the request in history mode (see
//     services/helpers/historicalReportWrapper.js). History mode belongs to
//     this request only and ends with it.
const seamlessWrapper = require("../services/helpers/historicalReportWrapper");

const MONTHS = [
  "", "January", "February", "March", "April", "May", "June", "July",
  "August", "September", "October", "November", "December",
];

function parsePeriod(year, month) {
  const ys = String(year).trim();
  const ms = String(month).trim();
  if (!/^\d{4}$/.test(ys)) {
    return { error: `Invalid year "${ys}". Choose a year such as 2026.` };
  }
  if (!/^\d{1,2}$/.test(ms) || Number(ms) < 1 || Number(ms) > 12) {
    return { error: `Invalid month "${ms}". Choose a month from 1 (January) to 12 (December).` };
  }
  return { year: Number(ys), month: Number(ms) };
}

function fail(res, status, message, code) {
  return res.status(status).json({
    success: false,
    error: message,
    message,
    code,
  });
}

async function historicalReportMiddleware(req, res, next) {
  const { year, month } = req.query;

  // No period asked for: the report uses the current month as before
  if (!year || !month) return next();

  const period = parsePeriod(year, month);
  if (period.error) return fail(res, 400, period.error, "INVALID_PERIOD");

  const database = req.current_database || req.current_class;
  if (!database) {
    return fail(
      res,
      400,
      "No payroll class selected. Please sign in again and choose a payroll class.",
      "NO_PAYROLL_CLASS",
    );
  }

  let resolved;
  try {
    resolved = await seamlessWrapper.resolvePeriod(
      period.year,
      period.month,
      database,
    );
  } catch (err) {
    console.error("❌ [HISTORY] Period check failed:", err);
    return fail(
      res,
      500,
      `Could not check the payroll period ${MONTHS[period.month]} ${period.year}: ${err.message}`,
      "PERIOD_CHECK_FAILED",
    );
  }

  if (!resolved.isValid) {
    const status = resolved.code === "ERROR" ? 500 : 400;
    return fail(
      res,
      status,
      resolved.errorMessage ||
        `Reports for ${MONTHS[period.month]} ${period.year} are not available.`,
      resolved.code || "PERIOD_NOT_AVAILABLE",
    );
  }

  if (!resolved.ctx) return next(); // current month

  if (process.env.DB_TRACE_QUERIES === "1") {
    console.log(
      `📜 [HISTORY] ${req.method} ${req.path}: ${MONTHS[period.month]} ${period.year}` +
        (resolved.ctx.keepMasterCum ? " (tax from py_mastercum)" : ""),
    );
  }
  return seamlessWrapper.runWithPeriod(resolved.ctx, () => next());
}

module.exports = historicalReportMiddleware;
module.exports.parsePeriod = parsePeriod;
