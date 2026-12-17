// ============================================================================
// History mode belongs to one request only, ends with it, and failures give
// a clear message (wrapper + middleware, fake pool, no MySQL).
// Run: npm run test:history
// ============================================================================
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { installFakePool } = require("./harness");

const pool = installFakePool(); // before anything loads config/db
const basePool = { query: pool.query };
const wrapper = require("../../services/helpers/historicalReportWrapper");
const validator = require("../../services/helpers/periodValidatorService");
const middleware = require("../../middware/historicalReportsmiddleware");

const tick = () => new Promise((r) => setTimeout(r, 1));
const lastSql = () => pool.captured[pool.captured.length - 1].sql;
const Q = "SELECT his_netmth FROM py_mastercum WHERE his_type = ?";

test.before(async () => {
  await wrapper.initialize();
  await wrapper.initialize(); // second call does nothing
});

test.afterEach(() => {
  pool.responder = null;
});

test("outside history mode queries pass through unchanged", async () => {
  await pool.query(Q, [5]);
  assert.equal(lastSql(), Q);
  assert.equal(wrapper.getStatus().isActive, false);
});

test("history mode rewrites only inside its own request, also across awaits and timers", async () => {
  const seenInside = [];
  const seenOutside = [];
  pool.responder = (sql) => [[{ n: 1 }], []];

  const historical = wrapper.runWithPeriod({ year: 2026, month: 3 }, async () => {
    for (let i = 0; i < 5; i++) {
      await tick();
      await new Promise((r) => setImmediate(r));
      await pool.query(Q, [3]);
      seenInside.push(lastSql());
      await Promise.all([pool.query(Q, [3]), pool.query(Q, [3])]);
    }
    return wrapper.getStatus();
  });
  const current = (async () => {
    for (let i = 0; i < 5; i++) {
      await tick();
      await pool.query(Q, [3]);
      seenOutside.push(lastSql());
    }
  })();

  const [status] = await Promise.all([historical, current]);
  assert.equal(status.isActive, true);
  assert.equal(status.currentMonth, 3);
  assert.equal(status.transformCount, 15);
  assert.ok(seenInside.every((s) => /py_payhistory/.test(s)));
  assert.ok(seenOutside.every((s) => s === Q), "another request saw history mode");

  // and nothing is left behind afterwards
  await pool.query(Q, [3]);
  assert.equal(lastSql(), Q);
  assert.equal(wrapper.getStatus().isActive, false);
});

test("a failing report does not leave history mode on", async () => {
  await assert.rejects(
    wrapper.runWithPeriod({ year: 2026, month: 3 }, async () => {
      await pool.query(Q, [3]);
      throw new Error("report crashed");
    }),
    /report crashed/,
  );
  await pool.query(Q, [3]);
  assert.equal(lastSql(), Q);
});

test("a SQL error in history mode names the month", async () => {
  pool.responder = () => {
    const e = new Error("Unknown column 'x' in 'field list'");
    e.code = "ER_BAD_FIELD_ERROR";
    throw e;
  };
  await assert.rejects(
    wrapper.runWithPeriod({ year: 2026, month: 3 }, () => pool.query(Q, [3])),
    (err) => {
      assert.match(err.message, /report for March 2026 could not be read from pay history/);
      assert.match(err.message, /Unknown column/);
      assert.equal(err.code, "ER_BAD_FIELD_ERROR");
      return true;
    },
  );
});

test("object form { sql } is rewritten too", async () => {
  await wrapper.runWithPeriod({ year: 2026, month: 3 }, () =>
    pool.query({ sql: Q, values: [3] }),
  );
  assert.match(lastSql(), /py_payhistory/);
});

test("legacy copy: Object.create(wrapper) with currentYear/currentMonth", () => {
  const tx = Object.create(wrapper);
  tx.currentYear = 2026;
  tx.currentMonth = 2;
  assert.match(tx.transformQuery(Q), /amtthismth2\b/);
  assert.equal(wrapper.transformQuery(Q), Q); // the shared instance is untouched
});

// ── middleware ─────────────────────────────────────────────────────────────

function fakeRes() {
  return {
    statusCode: 200,
    body: null,
    status(c) {
      this.statusCode = c;
      return this;
    },
    json(b) {
      this.body = b;
      return this;
    },
  };
}

async function runMiddleware(query, validation, { database = "hicaddata" } = {}) {
  const orig = validator.validateAndGetDataSource;
  validator.validateAndGetDataSource =
    typeof validation === "function" ? validation : async () => validation;
  const req = { query, method: "GET", path: "/generate", current_class: database };
  const res = fakeRes();
  let nextCtx;
  let nextCalled = false;
  try {
    await middleware(req, res, async () => {
      nextCalled = true;
      nextCtx = wrapper.getStatus();
      await tick();
      // still in history mode after an await inside the route
      nextCtx.afterAwait = wrapper.getStatus().isActive;
    });
  } finally {
    validator.validateAndGetDataSource = orig;
  }
  await tick();
  return { res, nextCalled, nextCtx, after: wrapper.getStatus() };
}

const CURRENT = { year: 2026, month: 6 };

test("middleware: no year/month -> current month, no history mode", async () => {
  const r = await runMiddleware({}, null);
  assert.equal(r.nextCalled, true);
  assert.equal(r.nextCtx.isActive, false);
});

test("middleware: malformed period -> 400 with a clear message", async () => {
  for (const [year, month] of [["2026", "13"], ["2026", "0"], ["2026", "5x"], ["26", "5"], ["2026", "1;DROP"]]) {
    const r = await runMiddleware({ year, month }, { isValid: true, dataSource: "current" });
    assert.equal(r.nextCalled, false, `${year}/${month}`);
    assert.equal(r.res.statusCode, 400);
    assert.equal(r.res.body.success, false);
    assert.equal(r.res.body.code, "INVALID_PERIOD");
    assert.match(r.res.body.error, /Invalid (year|month)/);
  }
});

test("middleware: future month / no history / not calculated -> 400 with the validator's message", async () => {
  for (const v of [
    { isValid: false, code: "FUTURE_PERIOD", errorMessage: "Cannot select future period. Current period is June 2026." },
    { isValid: false, code: "NO_HISTORY", errorMessage: "There is no pay history for May 2025" },
    { isValid: false, code: "NOT_CALCULATED", dataSource: "current", errorMessage: "Calculation not completed for June 2026." },
  ]) {
    const r = await runMiddleware({ year: "2026", month: "5" }, v);
    assert.equal(r.nextCalled, false);
    assert.equal(r.res.statusCode, 400);
    assert.equal(r.res.body.error, v.errorMessage);
    assert.equal(r.res.body.message, v.errorMessage);
    assert.equal(r.res.body.code, v.code);
  }
});

test("middleware: database error while checking -> 500 with a message, not a crash", async () => {
  const r1 = await runMiddleware({ year: "2026", month: "5" }, { isValid: false, code: "ERROR", errorMessage: "Validation error: connect ECONNREFUSED" });
  assert.equal(r1.res.statusCode, 500);
  assert.match(r1.res.body.error, /ECONNREFUSED/);
  const r2 = await runMiddleware({ year: "2026", month: "5" }, async () => {
    throw new Error("boom");
  });
  assert.equal(r2.res.statusCode, 500);
  assert.match(r2.res.body.error, /Could not check the payroll period May 2026: boom/);
});

test("middleware: no payroll class on the request -> 400", async () => {
  const r = await runMiddleware({ year: "2026", month: "5" }, { isValid: true, dataSource: "history", period: CURRENT }, { database: null });
  assert.equal(r.res.statusCode, 400);
  assert.equal(r.res.body.code, "NO_PAYROLL_CLASS");
});

test("middleware: current month -> route runs without history mode", async () => {
  const r = await runMiddleware({ year: "2026", month: "6" }, { isValid: true, dataSource: "current", period: CURRENT });
  assert.equal(r.nextCalled, true);
  assert.equal(r.nextCtx.isActive, false);
});

test("middleware: past month -> route runs in history mode, which ends with the request", async () => {
  pool.responder = () => [[{ n: 0 }], []];
  const r = await runMiddleware({ year: "2025", month: "11" }, { isValid: true, dataSource: "history", period: CURRENT });
  assert.equal(r.nextCalled, true);
  assert.equal(r.nextCtx.isActive, true);
  assert.equal(r.nextCtx.currentYear, 2025);
  assert.equal(r.nextCtx.currentMonth, 11);
  assert.equal(r.nextCtx.keepMasterCum, false); // other year: not in py_mastercum
  assert.equal(r.nextCtx.afterAwait, true);
  assert.equal(r.after.isActive, false);
});

test("middleware: earlier month of this payroll year still in py_mastercum -> keepMasterCum", async () => {
  pool.responder = (sql) => (/COUNT\(\*\) AS n FROM py_mastercum/.test(sql) ? [[{ n: 42 }], []] : [[], []]);
  const r = await runMiddleware({ year: "2026", month: "4" }, { isValid: true, dataSource: "history", period: CURRENT });
  assert.equal(r.nextCtx.keepMasterCum, true);
  assert.equal(lastSql(), "SELECT COUNT(*) AS n FROM py_mastercum WHERE his_type = ?");

  pool.responder = () => [[{ n: 0 }], []];
  const r2 = await runMiddleware({ year: "2026", month: "4" }, { isValid: true, dataSource: "history", period: CURRENT });
  assert.equal(r2.nextCtx.keepMasterCum, false); // rows gone: read py_payhistory
});

test("validator: a malformed month never reaches SQL", async () => {
  const before = pool.captured.length;
  const v = await validator.validateAndGetDataSource("2026", "5; DROP TABLE py_payhistory");
  assert.equal(v.isValid, false);
  assert.equal(v.code, "INVALID_PERIOD");
  assert.equal(pool.captured.length, before);
});

test("validator: past month without history -> NO_HISTORY with a readable message", async () => {
  pool.responder = (sql) => {
    if (/FROM py_stdrate/.test(sql)) return [[{ year: 2026, month: 6, prev_month: 5, status: 0 }], []];
    return [[{ count: 0 }], []];
  };
  const v = await validator.validateAndGetDataSource(2026, 2);
  assert.equal(v.isValid, false);
  assert.equal(v.code, "NO_HISTORY");
  assert.match(v.errorMessage, /no pay history for February 2026/);

  const f = await validator.validateAndGetDataSource(2026, 9);
  assert.equal(f.code, "FUTURE_PERIOD");
});
