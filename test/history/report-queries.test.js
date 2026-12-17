// ============================================================================
// Every SQL statement the report services send (recorded with a fake pool,
// see harness.js) is rewritten for past months and must:
//   - still parse as MySQL (node-sql-parser), whenever the original does;
//   - read no current-month table (py_wkemployees, py_tempsumm,
//     py_masterpayded, py_mastercum*, BT05 period subquery);
//   - keep the same number of ? placeholders (the parameters still line up).
// * py_mastercum stays when the month is still held there (keepMasterCum).
//
// Run: npm run test:history
// ============================================================================
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { Parser } = require("node-sql-parser");

const { installFakePool, captureReportQueries } = require("./harness");

installFakePool(); // before anything loads config/db
const {
  transformSqlDetailed,
  tokenize,
  CURRENT_ONLY_TABLES,
} = require("../../services/helpers/historicalSqlTransform");
const { NHF_CODE } = require("../../services/helpers/historicalReportWrapper");

const parser = new Parser();
const OPT = { database: "MySQL" };

const PERIODS = [
  { name: "past month (history)", year: 2026, month: 5 },
  { name: "earlier month still in py_mastercum", year: 2026, month: 5, keepMasterCum: true },
  { name: "December of last year", year: 2025, month: 12 },
  { name: "January", year: 2026, month: 1 },
];

function parses(sql) {
  try {
    parser.astify(sql, OPT);
    return true;
  } catch (_) {
    return false;
  }
}

function placeholders(sql) {
  return tokenize(sql).filter((t) => t.type === "punct" && t.text === "?").length;
}

function tablesRead(sql) {
  // "select::db::table" -> "table"
  return parser
    .tableList(sql, OPT)
    .map((t) => t.split("::").pop().toLowerCase());
}

let captured;

test.before(async () => {
  const origLog = console.log;
  console.log = () => {}; // the services are chatty
  try {
    captured = await captureReportQueries();
  } finally {
    console.log = origLog;
  }
});

test("all report scenarios ran", () => {
  assert.deepEqual(captured.errors, [], "a report service failed against the fake pool");
  assert.ok(captured.queries.length > 50, `only ${captured.queries.length} queries recorded`);
});

test("report queries read current-month tables (the suite exercises the rewrite)", () => {
  const affected = captured.queries.filter(
    (q) => transformSqlDetailed(q.sql, { year: 2026, month: 5, nhfCode: NHF_CODE }).changes.length,
  );
  assert.ok(affected.length >= 25, `only ${affected.length} queries are rewritten`);
});

for (const period of PERIODS) {
  test(`every report query is valid for: ${period.name}`, () => {
    const problems = [];
    const seen = new Set();
    for (const q of captured.queries) {
      if (seen.has(q.sql)) continue;
      seen.add(q.sql);

      let out;
      try {
        out = transformSqlDetailed(q.sql, { ...period, nhfCode: NHF_CODE });
      } catch (err) {
        problems.push(`${q.label}: rewrite threw ${err.message}`);
        continue;
      }
      const sql = out.sql;

      if (placeholders(sql) !== placeholders(q.sql)) {
        problems.push(`${q.label}: ? placeholders changed`);
      }

      // Nothing left to rewrite: no current-month table in a readable spot
      const again = transformSqlDetailed(sql, { ...period, nhfCode: NHF_CODE });
      if (again.changes.length) {
        problems.push(`${q.label}: still reads ${again.changes.join(", ")}`);
      }

      const originalParses = parses(q.sql);
      if (originalParses) {
        if (!parses(sql)) {
          let msg = "";
          try {
            parser.astify(sql, OPT);
          } catch (e) {
            msg = e.message.slice(0, 200);
          }
          problems.push(`${q.label}: rewritten SQL does not parse: ${msg}\n${sql}`);
          continue;
        }
        if (out.changes.length) {
          const allowed = period.keepMasterCum ? ["py_mastercum"] : [];
          const bad = tablesRead(sql).filter(
            (t) => CURRENT_ONLY_TABLES.includes(t) && !allowed.includes(t),
          );
          if (bad.length) problems.push(`${q.label}: reads ${[...new Set(bad)].join(", ")}`);
        }
      }
    }
    assert.deepEqual(problems, []);
  });
}

test("statements the parser cannot read are only ones the rewrite leaves alone", () => {
  // e.g. INSERT ... VALUES ? (mysql2 bulk insert) and CALL: if one of these
  // ever needs rewriting, it must be checked another way.
  const unparsed = captured.queries.filter((q) => !parses(q.sql));
  for (const q of unparsed) {
    const out = transformSqlDetailed(q.sql, { year: 2026, month: 5, nhfCode: NHF_CODE });
    assert.equal(out.changes.length, 0, `${q.label} is rewritten but cannot be parsed:\n${q.sql}`);
  }
});

test("control sheet: tax line comes from py_mastercum only when the month is kept there", () => {
  const q = captured.queries.find((x) => /py_tempsumm/i.test(x.sql));
  assert.ok(q, "control sheet query not recorded");
  const hist = transformSqlDetailed(q.sql, { year: 2026, month: 5, nhfCode: NHF_CODE }).sql;
  assert.doesNotMatch(hist, /py_mastercum/i);
  assert.doesNotMatch(hist, /his_type <> 'PY02'/);

  const kept = transformSqlDetailed(q.sql, {
    year: 2026,
    month: 5,
    keepMasterCum: true,
    nhfCode: NHF_CODE,
  }).sql;
  assert.match(kept, /AND ph\.his_type <> 'PY02'/);
  assert.match(kept, /UNION ALL/);
  assert.match(kept, /mc_ts\.his_taxmth/);
  assert.match(kept, /mc_ts\.his_type = 5\b/);
});

test("payslip: cumulative figures read py_mastercum as is when the month is kept there", () => {
  const q = captured.queries.find((x) => /FROM\s+py_mastercum\s+WHERE\s+his_empno\s+IN/i.test(x.sql));
  assert.ok(q, "payslip cumulative query not recorded");
  const kept = transformSqlDetailed(q.sql, {
    year: 2026,
    month: 5,
    keepMasterCum: true,
    nhfCode: NHF_CODE,
  });
  assert.equal(kept.sql, q.sql);
  const hist = transformSqlDetailed(q.sql, { year: 2026, month: 5, nhfCode: NHF_CODE }).sql;
  assert.match(hist, /FROM py_payhistory ph/);
  assert.match(hist, /AS his_taxmth/);
});

test("period subquery becomes the requested year and month", () => {
  const q = captured.queries.find((x) => /CROSS JOIN \(SELECT ord, mth FROM py_stdrate WHERE type = 'BT05'\) sr/.test(x.sql));
  assert.ok(q, "no BT05 subquery recorded");
  const out = transformSqlDetailed(q.sql, { year: 2025, month: 11, nhfCode: NHF_CODE }).sql;
  assert.match(out, /CROSS JOIN \(SELECT 2025 AS ord, 11 AS mth\) sr/);
});
