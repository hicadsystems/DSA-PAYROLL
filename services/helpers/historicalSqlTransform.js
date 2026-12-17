// ============================================================================
// services/helpers/historicalSqlTransform.js
//
// Rewrites a report query that was written for the CURRENT payroll month so
// that it reads a closed (past) month from py_payhistory instead.
//
//   py_wkemployees   -> hr_employees                (staff master file)
//   py_tempsumm      -> derived table over py_payhistory (control sheet)
//   py_masterpayded  -> derived table over py_payhistory (month N columns)
//   py_mastercum     -> derived table over py_payhistory (per staff totals),
//                       unless the month's rows are still in py_mastercum
//                       (keepMasterCum, see below)
//   (SELECT ord, mth FROM py_stdrate WHERE type = 'BT05') -> literal year/month
//
// The query is split into tokens (strings, comments, `quoted` names, words,
// punctuation), so table names inside strings or comments are left alone,
// schema-qualified names (db.table, `db`.table) and aliases (with or without
// AS) are handled, column references written as table.column are pointed at
// the alias, and statements that write (INSERT/UPDATE/DELETE...) never have
// their target table replaced.
//
// keepMasterCum: py_mastercum keeps one row per staff per month of the
// payroll year (his_type = month). PAYE is calculated there (his_taxmth),
// and older month-ends never copied it to py_payhistory as PY02. For an
// earlier month of the current payroll year whose rows are still in
// py_mastercum, py_mastercum is therefore read as it is (the query's own
// "his_type = month" picks the month), and the control sheet's PY02 line is
// taken from py_mastercum.his_taxmth instead of py_payhistory (never both,
// so tax is not counted twice).
//
// This file is the same in NAVY, DIA and DSA. App differences (the NHF
// deduction code) are passed in by historicalReportWrapper.js.
// ============================================================================

const TARGETS = ["py_wkemployees", "py_tempsumm", "py_masterpayded", "py_mastercum"];

const DEFAULT_ALIAS = {
  py_wkemployees: "we",
  py_tempsumm: "ts",
  py_masterpayded: "mpd_hist",
  py_mastercum: "mc",
};

// Words that can follow a table name but are not an alias
const NOT_ALIAS = new Set([
  "where", "group", "order", "limit", "having", "union", "join", "left",
  "right", "inner", "outer", "cross", "natural", "straight_join", "full",
  "on", "using", "and", "or", "set", "values", "value", "for", "lock",
  "window", "into", "partition", "use", "ignore", "force", "except",
  "intersect", "select", "from", "when", "then", "else", "end", "as",
  "procedure", "returning", "with", "is", "not", "in", "between", "like",
]);

// Words after which a table name is a table reference we may replace
const TABLE_CONTEXT = new Set(["from", "join", "straight_join", ","]);

// ── Tokenizer ───────────────────────────────────────────────────────────────

function tokenize(sql) {
  const tokens = [];
  const n = sql.length;
  let i = 0;
  const push = (type, end) => {
    tokens.push({ type, text: sql.slice(i, end) });
    i = end;
  };
  const isWordChar = (ch) => /[A-Za-z0-9_$]/.test(ch) || ch > "\x7f";

  while (i < n) {
    const c = sql[i];
    const d = sql[i + 1];

    if (/\s/.test(c)) {
      let j = i + 1;
      while (j < n && /\s/.test(sql[j])) j++;
      push("ws", j);
    } else if (
      (c === "-" && d === "-" && (i + 2 >= n || /\s/.test(sql[i + 2]))) ||
      c === "#"
    ) {
      let j = sql.indexOf("\n", i);
      if (j === -1) j = n;
      push("comment", j);
    } else if (c === "/" && d === "*") {
      let j = sql.indexOf("*/", i + 2);
      j = j === -1 ? n : j + 2;
      push("comment", j);
    } else if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < n) {
        if (sql[j] === "\\") {
          j += 2;
        } else if (sql[j] === c) {
          if (sql[j + 1] === c) j += 2;
          else {
            j++;
            break;
          }
        } else j++;
      }
      push("string", Math.min(j, n));
    } else if (c === "`") {
      let j = i + 1;
      while (j < n) {
        if (sql[j] === "`") {
          if (sql[j + 1] === "`") j += 2;
          else {
            j++;
            break;
          }
        } else j++;
      }
      push("qident", Math.min(j, n));
    } else if (isWordChar(c)) {
      let j = i + 1;
      while (j < n && isWordChar(sql[j])) j++;
      push("word", j);
    } else {
      push("punct", i + 1);
    }
  }
  return tokens;
}

const isSig = (t) => t.type !== "ws" && t.type !== "comment";
const isIdent = (t) => t && (t.type === "word" || t.type === "qident");

function identName(t) {
  if (!t) return "";
  if (t.type === "qident") return t.text.slice(1, -1).replace(/``/g, "`").toLowerCase();
  if (t.type === "word") return t.text.toLowerCase();
  return "";
}

function stringValue(t) {
  if (!t || t.type !== "string") return null;
  const q = t.text[0];
  return t.text.slice(1, -1).split(q + q).join(q);
}

// ── Period checks ───────────────────────────────────────────────────────────

function checkPeriod(opts) {
  const year = Number(opts && opts.year);
  const month = Number(opts && opts.month);
  if (!Number.isInteger(year) || year < 1900 || year > 2999) {
    throw new Error(`Invalid report year: ${opts && opts.year}`);
  }
  if (!Number.isInteger(month) || month < 1 || month > 12) {
    throw new Error(`Invalid report month: ${opts && opts.month}`);
  }
  return { year, month };
}

const NHF_CODE_RE = /^[A-Za-z0-9]{1,10}$/;

// ── Replacement SQL ─────────────────────────────────────────────────────────
// prefix: the schema qualifier of the original table ("" or "db." / "`db`."),
// carried over to py_payhistory / py_mastercum so the same database is read.

function tempSummSql(prefix, opts) {
  const { year, month } = opts;
  const amt = `ph.amtthismth${month}`;
  const fromHistory = `SELECT
        ${year} AS cyear,
        ${month} AS pmonth,
        ph.his_type AS type1,
        ph.his_type AS desc1,
        CASE WHEN LEFT(ph.his_type, 2) IN ('BP', 'BT', 'PT', 'FP') THEN CAST(${amt} AS DECIMAL(15,2)) ELSE 0.00 END AS amt1,
        CASE WHEN LEFT(ph.his_type, 2) IN ('PR', 'PL') THEN CAST(${amt} AS DECIMAL(15,2)) ELSE 0.00 END AS amt2,
        CASE WHEN ph.his_type = 'PY02' THEN CAST(${amt} AS DECIMAL(15,2)) ELSE 0.00 END AS tax,
        CASE WHEN ph.his_type = 'PY01' THEN CAST(${amt} AS DECIMAL(15,2)) ELSE 0.00 END AS net,
        CASE WHEN ph.his_type = 'PY03' THEN CAST(${amt} AS DECIMAL(15,2)) ELSE 0.00 END AS roundup,
        '' AS ledger1,
        COALESCE(he_ts.Location, '00') AS loc
      FROM ${prefix}py_payhistory ph
      LEFT JOIN hr_employees he_ts ON he_ts.Empl_ID = ph.his_empno
      WHERE ph.his_year = ${year}`;

  if (!opts.keepMasterCum) return `(${fromHistory})`;

  // Tax for this month comes from py_mastercum only (see file header)
  return `(${fromHistory}
        AND ph.his_type <> 'PY02'
      UNION ALL
      SELECT
        ${year}, ${month}, 'PY02', 'PY02',
        0.00, 0.00, CAST(mc_ts.his_taxmth AS DECIMAL(15,2)), 0.00, 0.00,
        '', COALESCE(he_ts2.Location, '00')
      FROM ${prefix}py_mastercum mc_ts
      LEFT JOIN hr_employees he_ts2 ON he_ts2.Empl_ID = mc_ts.his_empno
      WHERE mc_ts.his_type = ${month} AND mc_ts.his_taxmth <> 0)`;
}

// Pay elements only: PY01 (net) and PY02 (tax) are written to py_payhistory
// by month-end from py_mastercum and are not rows of py_masterpayded.
function masterPaydedSql(prefix, opts) {
  const { year, month } = opts;
  return `(SELECT
        ph.his_empno,
        ph.his_type,
        ph.amtthismth${month} AS amtthismth,
        ph.totamtpayable${month} AS totamtpayable,
        ph.totpaidtodate${month} AS totpaidtodate,
        ph.Initialloan${month} AS initialloan,
        ph.payindic${month} AS payindic,
        ph.nmth${month} AS nmth,
        ph.loan${month} AS loan,
        ph.bankcode${month} AS bankcode,
        ph.bankbranch${month} AS bankbranch,
        ph.bankacnumber${month} AS bankacnumber,
        ph.createdby,
        ph.datecreated,
        ph.modifiedby,
        ph.datemodified
      FROM ${prefix}py_payhistory ph
      WHERE ph.his_year = ${year}
        AND ph.amtthismth${month} > 0
        AND ph.his_type NOT IN ('PY01', 'PY02'))`;
}

function masterCumSql(prefix, opts) {
  const { year, month } = opts;
  const nhf = opts.nhfCode;
  const amt = `ph.amtthismth${month}`;
  const toDate = [];
  for (let m = 1; m <= month; m++) toDate.push(`COALESCE(ph.amtthismth${m}, 0)`);
  const td = `(${toDate.join(" + ")})`;
  const isGross = `LEFT(ph.his_type, 2) IN ('BP', 'BT')`;

  // One pass over the year's rows with conditional sums (one row per staff
  // who has any positive amount this month, as before).
  return `(SELECT
        ph.his_empno,
        ${month} AS his_type,
        SUM(CASE WHEN ${isGross} AND ${amt} > 0 THEN ${amt} ELSE 0 END) AS his_grossmth,
        SUM(CASE WHEN ph.his_type = 'PY02' THEN COALESCE(${amt}, 0) ELSE 0 END) AS his_taxmth,
        SUM(CASE WHEN ph.his_type = 'PY01' THEN COALESCE(${amt}, 0) ELSE 0 END) AS his_netmth,
        SUM(CASE WHEN ph.his_type = 'PY03' THEN COALESCE(${amt}, 0) ELSE 0 END) AS his_roundup,
        SUM(CASE WHEN ph.his_type = '${nhf}' THEN COALESCE(${amt}, 0) ELSE 0 END) AS his_nhfmth,
        SUM(CASE WHEN ph.his_type LIKE 'PR3%' AND ph.his_type <> '${nhf}' THEN COALESCE(${amt}, 0) ELSE 0 END) AS his_pensionmth,
        SUM(CASE WHEN ${isGross} THEN ${td} ELSE 0 END) AS his_grosstodate,
        SUM(CASE WHEN ph.his_type = 'PY02' THEN ${td} ELSE 0 END) AS his_taxtodate,
        SUM(CASE WHEN ph.his_type = 'PY01' THEN ${td} ELSE 0 END) AS his_nettodate,
        SUM(CASE WHEN ph.his_type LIKE 'FP%' THEN ${td} ELSE 0 END) AS his_taxfreepaytodate,
        SUM(CASE WHEN ph.his_type = 'PT05' THEN ${td} ELSE 0 END) AS his_taxabletodate,
        MAX(ph.datecreated) AS datecreated,
        MAX(ph.datemodified) AS datemodified
      FROM ${prefix}py_payhistory ph
      WHERE ph.his_year = ${year}
      GROUP BY ph.his_empno
      HAVING SUM(CASE WHEN ${amt} > 0 THEN 1 ELSE 0 END) > 0)`;
}

// ── BT05 period subquery ────────────────────────────────────────────────────
// (SELECT ord, mth FROM py_stdrate WHERE type = 'BT05') [alias]
// -> (SELECT <year> AS ord, <month> AS mth) [alias]
// Only a parenthesised subquery is replaced: the period lookups the app makes
// for itself (SELECT ... FROM py_stdrate WHERE type = 'BT05' LIMIT 1) are not.

function bt05Literal(sig, open, close, opts) {
  // sig[open] is "(", sig[close] is the matching ")"
  let k = open + 1;
  if (identName(sig[k]) !== "select") return null;
  k++;
  const values = {
    ord: String(opts.year),
    mth: String(opts.month),
    pmth: String(opts.month === 1 ? 12 : opts.month - 1),
  };
  const cols = [];
  for (;;) {
    // optional qualifier x.col
    if (isIdent(sig[k]) && sig[k + 1] && sig[k + 1].text === ".") k += 2;
    const col = identName(sig[k]);
    if (!(col in values) || sig[k].type === "string") return null;
    k++;
    let alias = col;
    if (identName(sig[k]) === "as" && isIdent(sig[k + 1])) {
      alias = sig[k + 1].text;
      k += 2;
    } else if (isIdent(sig[k]) && !NOT_ALIAS.has(identName(sig[k]))) {
      alias = sig[k].text;
      k++;
    }
    cols.push(`${values[col]} AS ${alias}`);
    if (sig[k] && sig[k].text === ",") {
      k++;
      continue;
    }
    break;
  }
  if (identName(sig[k]) !== "from") return null;
  k++;
  if (isIdent(sig[k]) && sig[k + 1] && sig[k + 1].text === ".") k += 2;
  if (identName(sig[k]) !== "py_stdrate") return null;
  k++;
  let tableAlias = null;
  if (identName(sig[k]) === "as") k++;
  if (isIdent(sig[k]) && !NOT_ALIAS.has(identName(sig[k]))) {
    tableAlias = identName(sig[k]);
    k++;
  }
  if (identName(sig[k]) !== "where") return null;
  k++;
  if (isIdent(sig[k]) && sig[k + 1] && sig[k + 1].text === ".") {
    if (tableAlias && identName(sig[k]) !== tableAlias && identName(sig[k]) !== "py_stdrate") return null;
    k += 2;
  }
  if (identName(sig[k]) !== "type") return null;
  if (!sig[k + 1] || sig[k + 1].text !== "=") return null;
  if (stringValue(sig[k + 2]) !== "BT05") return null;
  k += 3;
  if (identName(sig[k]) === "limit" && sig[k + 1] && /^\d+$/.test(sig[k + 1].text)) k += 2;
  if (k !== close) return null;
  return `(SELECT ${cols.join(", ")})`;
}

// ── Statement rewrite ───────────────────────────────────────────────────────

function statementKind(sig) {
  let k = 0;
  while (sig[k] && sig[k].text === "(") k++;
  const w = identName(sig[k]);
  if (w === "select" || w === "with") return "select";
  if (w === "insert" || w === "replace") return "insert";
  return "other";
}

function rewriteStatement(tokens, opts) {
  // tokens: all tokens of one statement (incl. whitespace/comments)
  const sigIdx = [];
  tokens.forEach((t, i) => {
    if (isSig(t)) sigIdx.push(i);
  });
  const sig = sigIdx.map((i) => tokens[i]);
  const kind = statementKind(sig);
  if (kind === "other") return { text: tokens.map((t) => t.text).join(""), changes: [] };

  // For INSERT ... SELECT only the SELECT part is read from history
  let firstReadable = 0;
  if (kind === "insert") {
    firstReadable = sig.findIndex((t) => identName(t) === "select");
    if (firstReadable === -1) {
      return { text: tokens.map((t) => t.text).join(""), changes: [] };
    }
  }

  const usedWords = new Set(sig.filter(isIdent).map(identName));
  const aliasFor = (name) =>
    usedWords.has(DEFAULT_ALIAS[name]) ? name : DEFAULT_ALIAS[name];

  // Edits on the sig index space: { from, to (inclusive), text }
  const edits = [];
  const changes = [];

  // 1. BT05 subqueries
  const stack = [];
  const pairs = [];
  sig.forEach((t, k) => {
    if (t.type !== "punct") return;
    if (t.text === "(") stack.push(k);
    else if (t.text === ")" && stack.length) pairs.push([stack.pop(), k]);
  });
  for (const [open, close] of pairs) {
    if (open < firstReadable) continue;
    const lit = bt05Literal(sig, open, close, opts);
    if (lit) {
      edits.push({ from: open, to: close, text: lit });
      changes.push("BT05 period -> literal year/month");
    }
  }
  const insideEdit = (k) => edits.some((e) => k >= e.from && k <= e.to);

  // 2. Current-period tables
  for (let k = firstReadable; k < sig.length; k++) {
    const name = identName(sig[k]);
    if (!TARGETS.includes(name) || insideEdit(k)) continue;
    if (name === "py_mastercum" && opts.keepMasterCum) continue;

    // Schema qualifier: db.table / `db`.table
    let start = k;
    let prefix = "";
    if (sig[k - 1] && sig[k - 1].text === "." && isIdent(sig[k - 2])) {
      start = k - 2;
      prefix = `${sig[k - 2].text}.`;
    }

    // table.column -> alias.column
    if (sig[k + 1] && sig[k + 1].text === ".") {
      if (name === "py_mastercum" && opts.keepMasterCum) continue;
      edits.push({ from: start, to: k, text: aliasFor(name) });
      changes.push(`${name}.column -> ${aliasFor(name)}.column`);
      continue;
    }

    // Only a table reference (FROM / JOIN / comma list) is replaced
    const before = sig[start - 1];
    const ctx = before ? (before.type === "punct" ? before.text : identName(before)) : "";
    if (!TABLE_CONTEXT.has(ctx)) continue;

    // Alias, with or without AS
    let end = k;
    let alias = null;
    if (identName(sig[k + 1]) === "as" && isIdent(sig[k + 2])) {
      alias = sig[k + 2].text;
      end = k + 2;
    } else if (isIdent(sig[k + 1]) && !NOT_ALIAS.has(identName(sig[k + 1]))) {
      alias = sig[k + 1].text;
      end = k + 1;
    }
    const finalAlias = alias || aliasFor(name);

    let replacement;
    if (name === "py_wkemployees") {
      // hr_employees lives in the master database: leave it unqualified so
      // the pool points it there (config/db.js qualifyMasterTables).
      replacement = `hr_employees ${finalAlias}`;
    } else if (name === "py_tempsumm") {
      replacement = `${tempSummSql(prefix, opts)} ${finalAlias}`;
    } else if (name === "py_masterpayded") {
      replacement = `${masterPaydedSql(prefix, opts)} ${finalAlias}`;
    } else {
      replacement = `${masterCumSql(prefix, opts)} ${finalAlias}`;
    }
    edits.push({ from: start, to: end, text: replacement });
    changes.push(`${name} -> ${name === "py_wkemployees" ? "hr_employees" : "py_payhistory"} (${finalAlias})`);
    k = end;
  }

  if (edits.length === 0) {
    return { text: tokens.map((t) => t.text).join(""), changes };
  }

  // Apply edits (sig index -> token index)
  edits.sort((a, b) => a.from - b.from);
  let out = "";
  let pos = 0;
  for (const e of edits) {
    const tFrom = sigIdx[e.from];
    const tTo = sigIdx[e.to];
    if (tFrom < pos) continue; // overlapping (should not happen)
    out += tokens.slice(pos, tFrom).map((t) => t.text).join("");
    out += e.text;
    pos = tTo + 1;
  }
  out += tokens.slice(pos).map((t) => t.text).join("");
  return { text: out, changes };
}

/**
 * Rewrite one SQL string for a past month.
 * @param {string} sql
 * @param {{year:number, month:number, keepMasterCum?:boolean, nhfCode?:string}} options
 * @returns {{sql:string, changes:string[]}}
 */
function transformSqlDetailed(sql, options) {
  if (typeof sql !== "string") return { sql, changes: [] };
  const { year, month } = checkPeriod(options);
  const nhfCode = (options && options.nhfCode) || "PR309";
  if (!NHF_CODE_RE.test(nhfCode)) throw new Error(`Invalid NHF code: ${nhfCode}`);
  const opts = { year, month, nhfCode, keepMasterCum: !!(options && options.keepMasterCum) };

  // Quick exit: nothing to do
  if (!/py_wkemployees|py_tempsumm|py_masterpayded|py_mastercum|BT05/i.test(sql)) {
    return { sql, changes: [] };
  }

  const tokens = tokenize(sql);
  // Split into statements on ";" (multi-statement strings)
  const statements = [];
  let current = [];
  for (const t of tokens) {
    current.push(t);
    if (t.type === "punct" && t.text === ";") {
      statements.push(current);
      current = [];
    }
  }
  if (current.length) statements.push(current);

  let out = "";
  const changes = [];
  for (const st of statements) {
    const r = rewriteStatement(st, opts);
    out += r.text;
    changes.push(...r.changes);
  }
  return { sql: out, changes };
}

function transformSql(sql, options) {
  return transformSqlDetailed(sql, options).sql;
}

/** Table names (lower case) a query reads as tables, ignoring strings/comments. */
function referencedNames(sql) {
  return new Set(tokenize(String(sql)).filter(isIdent).map(identName));
}

module.exports = {
  transformSql,
  transformSqlDetailed,
  tokenize,
  referencedNames,
  CURRENT_ONLY_TABLES: TARGETS.slice(),
};
