// ============================================================================
// Edge cases of the past-month SQL rewrite (historicalSqlTransform.js).
// Run: npm run test:history
// ============================================================================
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { Parser } = require("node-sql-parser");
const {
  transformSql,
  transformSqlDetailed,
} = require("../../services/helpers/historicalSqlTransform");

const parser = new Parser();
const P = { year: 2026, month: 3, nhfCode: "PR309" };
const tx = (sql, extra = {}) => transformSql(sql, { ...P, ...extra });
const squash = (s) => s.replace(/\s+/g, " ").trim();
const assertParses = (sql) => {
  assert.doesNotThrow(() => parser.astify(sql, { database: "MySQL" }), sql);
};

test("py_wkemployees with and without alias", () => {
  assert.equal(squash(tx("SELECT we.empl_id FROM py_wkemployees we")), "SELECT we.empl_id FROM hr_employees we");
  assert.equal(squash(tx("SELECT x.empl_id FROM py_wkemployees AS x")), "SELECT x.empl_id FROM hr_employees x");
  assert.equal(squash(tx("SELECT empl_id FROM py_wkemployees WHERE 1=1")), "SELECT empl_id FROM hr_employees we WHERE 1=1");
});

test("py_wkemployees.column (no alias) becomes we.column", () => {
  const sql = `SELECT empl_id, COALESCE(cc.unitdesc, py_wkemployees.location) AS location_name
    FROM py_wkemployees
    LEFT JOIN ac_costcentre cc ON cc.unitcode = py_wkemployees.location
    WHERE py_wkemployees.payrollclass = ?`;
  const out = tx(sql);
  assert.doesNotMatch(out, /hr_employees we\./);
  assert.doesNotMatch(out, /py_wkemployees/);
  assert.match(out, /COALESCE\(cc\.unitdesc, we\.location\)/);
  assert.match(out, /FROM hr_employees we\s/);
  assert.match(out, /cc\.unitcode = we\.location/);
  assertParses(out);
});

test("alias already called we elsewhere: the table keeps its own name as alias", () => {
  const sql = "SELECT py_wkemployees.empl_id FROM py_wkemployees JOIN py_title we ON we.Titlecode = py_wkemployees.Title";
  const out = tx(sql);
  assert.match(out, /FROM hr_employees py_wkemployees JOIN/);
  assertParses(out);
});

test("keyword after the table is not taken as an alias", () => {
  for (const kw of ["CROSS JOIN py_title t", "NATURAL JOIN py_title", "LEFT JOIN py_title t ON 1=1", "ORDER BY 1", "LIMIT 5", "GROUP BY empl_id", "UNION SELECT 1"]) {
    const out = tx(`SELECT 1 FROM py_wkemployees ${kw}`);
    assert.match(out, /FROM hr_employees we /, kw);
  }
  // alias starting like a keyword ("onx", "orders") is still an alias
  assert.match(tx("SELECT 1 FROM py_wkemployees onx"), /hr_employees onx$/);
  assert.match(tx("SELECT 1 FROM py_wkemployees orders"), /hr_employees orders$/);
});

test("schema-qualified and backticked names", () => {
  const a = tx("SELECT mc.his_netmth FROM `hicaddata1`.py_mastercum mc WHERE mc.his_type = ?");
  assert.match(a, /FROM `hicaddata1`\.py_payhistory ph/);
  assert.doesNotMatch(a, /`hicaddata1`\.\(/);
  assertParses(a);

  const b = tx("SELECT mp.amtthismth FROM hicaddata1.`py_masterpayded` AS mp");
  assert.match(b, /FROM hicaddata1\.py_payhistory ph/);
  assert.match(b, /\) mp$/);
  assertParses(b);

  // hr_employees is left unqualified: the pool points it at the master DB
  const c = tx("SELECT w.empl_id FROM `hicaddata1`.`py_wkemployees` w");
  assert.equal(squash(c), "SELECT w.empl_id FROM hr_employees w");
});

test("names inside strings and comments are not touched", () => {
  const sql = "SELECT 'py_mastercum' AS t, \"py_wkemployees\" AS u /* py_tempsumm */ FROM py_title -- py_masterpayded\n WHERE 1";
  assert.equal(tx(sql), sql);
});

test("joins and subqueries", () => {
  const sql = `SELECT we.empl_id, mc.his_netmth, mpd.total
    FROM py_wkemployees we
    INNER JOIN py_mastercum mc ON mc.his_empno = we.empl_id AND mc.his_type = ?
    LEFT JOIN (SELECT his_empno, SUM(amtthismth) total FROM py_masterpayded GROUP BY his_empno) mpd
      ON mpd.his_empno = we.empl_id`;
  const out = tx(sql);
  assert.doesNotMatch(out, /py_mastercum|py_masterpayded|py_wkemployees/);
  assert.match(out, /FROM \(SELECT[\s\S]*FROM py_payhistory ph[\s\S]*\) mpd_hist GROUP BY his_empno\) mpd/);
  assertParses(out);
});

test("comma-joined FROM list", () => {
  const out = tx("SELECT a.his_empno FROM py_masterpayded a, py_wkemployees b WHERE a.his_empno = b.empl_id");
  assert.match(out, /\) a, hr_employees b WHERE/);
  assertParses(out);
});

test("BT05 period subquery: plain, aliased columns, LIMIT, qualified", () => {
  assert.match(tx("SELECT sr.ord FROM py_title CROSS JOIN (SELECT ord, mth FROM py_stdrate WHERE type = 'BT05') sr"), /\(SELECT 2026 AS ord, 3 AS mth\) sr/);
  assert.match(tx("SELECT p.y FROM (SELECT ord AS y, mth AS m FROM py_stdrate WHERE type='BT05' LIMIT 1) p"), /\(SELECT 2026 AS y, 3 AS m\) p/);
  assert.match(tx("SELECT 1 FROM (SELECT s.ord, s.mth, s.pmth FROM `db`.py_stdrate s WHERE s.type = \"BT05\") sr"), /\(SELECT 2026 AS ord, 3 AS mth, 2 AS pmth\) sr/);
  assert.match(tx("SELECT 1 FROM (SELECT pmth FROM py_stdrate WHERE type = 'BT05') x", { month: 1 }), /\(SELECT 12 AS pmth\) x/);
});

test("the app's own current-period lookups are left alone", () => {
  for (const sql of [
    "SELECT ord AS year, mth AS month FROM py_stdrate WHERE type = 'BT05' LIMIT 1",
    "SELECT ord, mth, pmth FROM py_stdrate WHERE type = 'BT05' AND ord = ? AND mth = ? LIMIT 1",
    "SELECT * FROM (SELECT ord, mth, sun FROM py_stdrate WHERE type = 'BT05') x", // sun: not rewritten
  ]) {
    assert.equal(tx(sql), sql);
  }
});

test("py_masterpayded from history holds pay elements only, not PY01/PY02", () => {
  const out = tx("SELECT SUM(mp.amtthismth) FROM py_masterpayded mp");
  assert.match(out, /AND ph\.his_type NOT IN \('PY01', 'PY02'\)\) mp$/);
  assertParses(out);
});

test("writes keep their target table; INSERT ... SELECT reads history", () => {
  for (const sql of [
    "UPDATE py_masterpayded SET amtthismth = 0 WHERE his_empno = ?",
    "DELETE FROM py_mastercum WHERE his_type = ?",
    "INSERT INTO py_tempsumm (type1) VALUES (?)",
    "TRUNCATE TABLE py_tempsumm",
  ]) {
    assert.equal(tx(sql), sql);
  }
  const ins = tx("INSERT INTO py_tempslip (empno, amt) SELECT his_empno, amtthismth FROM py_masterpayded WHERE his_type = ?");
  assert.match(ins, /^INSERT INTO py_tempslip \(empno, amt\) SELECT his_empno, amtthismth FROM \(SELECT/);
  const ins2 = tx("INSERT INTO py_masterpayded (his_empno) SELECT empl_id FROM py_wkemployees");
  assert.match(ins2, /^INSERT INTO py_masterpayded \(his_empno\) SELECT empl_id FROM hr_employees we$/);
});

test("multiple statements are rewritten one by one", () => {
  const out = tx("DELETE FROM py_mastercum WHERE 1=0; SELECT his_netmth FROM py_mastercum WHERE his_type = 3;");
  const [first, second] = out.split(";");
  assert.equal(first, "DELETE FROM py_mastercum WHERE 1=0");
  assert.match(second, /FROM \(SELECT[\s\S]*\) mc WHERE his_type = 3/);
});

test("month columns and year are those of the requested period", () => {
  const out = tx("SELECT his_netmth FROM py_mastercum", { year: 2024, month: 12 });
  assert.match(out, /ph\.his_year = 2024/);
  assert.match(out, /ph\.amtthismth12/);
  assert.match(out, /COALESCE\(ph\.amtthismth1, 0\) \+ [\s\S]*COALESCE\(ph\.amtthismth12, 0\)/);
  assert.doesNotMatch(out, /amtthismth13/);
});

test("NHF code of the app is used for his_nhfmth", () => {
  const out = transformSql("SELECT his_nhfmth FROM py_mastercum", { ...P, nhfCode: "PR306" });
  assert.match(out, /ph\.his_type = 'PR306'/);
  assert.doesNotMatch(out, /PR309/);
});

test("keepMasterCum leaves py_mastercum and py_mastercum.column alone", () => {
  const sql = "SELECT py_mastercum.his_taxmth FROM py_mastercum WHERE his_type = 3";
  assert.equal(tx(sql, { keepMasterCum: true }), sql);
  assert.match(tx(sql), /SELECT mc\.his_taxmth FROM \(SELECT/);
});

test("control sheet tax: py_payhistory PY02 or py_mastercum, never both", () => {
  const sql = "SELECT SUM(ts.tax) FROM py_tempsumm ts WHERE ts.cyear = ? AND ts.pmonth = ?";
  const hist = tx(sql);
  assert.match(hist, /WHEN ph\.his_type = 'PY02' THEN/);
  assert.doesNotMatch(hist, /py_mastercum/);
  const kept = tx(sql, { keepMasterCum: true });
  assert.match(kept, /AND ph\.his_type <> 'PY02'\s+UNION ALL/);
  assert.match(kept, /FROM py_mastercum mc_ts/);
  assertParses(hist);
  assertParses(kept);
});

test("bad period or code is refused, not put into SQL", () => {
  assert.throws(() => tx("SELECT 1 FROM py_mastercum", { month: "3; DROP TABLE x" }));
  assert.throws(() => tx("SELECT 1 FROM py_mastercum", { month: 13 }));
  assert.throws(() => tx("SELECT 1 FROM py_mastercum", { year: "20x6" }));
  assert.throws(() => transformSql("SELECT 1 FROM py_mastercum", { ...P, nhfCode: "x' OR 1" }));
});

test("queries without current-month tables are returned unchanged", () => {
  const sql = "SELECT classname FROM py_payrollclass WHERE db_name = ?";
  const r = transformSqlDetailed(sql, P);
  assert.equal(r.sql, sql);
  assert.deepEqual(r.changes, []);
  assert.equal(transformSql({ sql: "x" }, P).sql, "x"); // non-string passes through
});
