# Handover: previous-month (historical) reports

Branch: `cleanup/historical-reports` in NAVY-PAYROLL, DIA-PAYROLL and DSA-PAYROLL.
This file is the same in all three repositories.

## The task

Reports for a past month go through `services/helpers/historicalReportWrapper.js`,
which intercepts `pool.query` and rewrites report SQL so it reads `py_payhistory`
instead of the current-month tables:

- `py_wkemployees` -> `hr_employees`
- `py_tempsumm`, `py_masterpayded`, `py_mastercum` -> derived tables over `py_payhistory`
  (month columns `amtthismth<N>` etc.)
- `(SELECT ord, mth FROM py_stdrate WHERE type = 'BT05')` -> literal year and month

The work covers all three apps:

1. Port DSA's two fixes to NAVY and DIA (DSA commits "Previous-month reports: fix
   payslip SQL error and missing tax" and "Month-end: save tax (PY02) to pay history"):
   - `py_wkemployees.column` with no alias becomes `we.column` (not the invalid
     `hr_employees we.column`);
   - for an earlier month of the current payroll year that is still in
     `py_mastercum` (`his_type` = month), tax comes from `py_mastercum`:
     `py_mastercum` is not rewritten, and the `py_tempsumm` replacement drops PY02
     from `py_payhistory` and adds PY02 from `py_mastercum.his_taxmth` (never both);
   - month-end never copied tax (PY02) to `py_payhistory`.
2. Make the wrapper robust in all three apps: a regression test suite (Node, no
   database) that takes the SQL of every report that can run for a past month,
   rewrites it, and checks it still parses and reads no current-only table; fix
   every rewrite bug found.
3. Clear failures: a past month with no history, or an invalid or future period,
   returns a clear message instead of a 500 or SQL error; history mode must never
   leak into another request or session.
4. An npm script to run the suite.

Delivery rules from the owner: commit messages, PR titles and descriptions in plain
professional text, with no tool or assistant names and no attribution lines. One PR
per repository against its default branch (NAVY `master`, DIA `master`, DSA `main`).
Do not merge: merging NAVY/DIA `master` deploys to the live server. Other work was
running in parallel on company branding/export file names (templates, report
controllers, excel helper, front-end download code) and on the lock screen
(auth.js, dashboard.js, auth middleware). Stay out of those files. If a report
query must change to be history-safe, change only its SQL text.

## Status by repository

| Repository | State of `cleanup/historical-reports` |
|---|---|
| NAVY-PAYROLL | Done: wrapper rewrite, middleware, period validator, month-end tax step, backfill script `config/sql/navy-monthend-tax-to-history.sql`, test suite. 49 tests pass. |
| DIA-PAYROLL | Done: same port as NAVY (NHF `PR306`), month-end tax step, backfill script `config/sql/dia-monthend-tax-to-history.sql`, test suite. 49 tests pass. |
| DSA-PAYROLL | Done: same port (NHF `PR306`), test suite including the location filters. 44 tests pass. Month-end unchanged: DSA's `py_py37Monthend` already saves PY02 (`config/sql/dsa-monthend-tax-to-history.sql`). |

All three branches are up to date with their default branch (NAVY `master`
4906b42, DIA `master` e1eb5bf, DSA `main` 1f70733) as of 17 December 2026.
Nothing has been run against a live database.

## Done (NAVY-PAYROLL first, then ported)

- `services/helpers/historicalSqlTransform.js` (new). The SQL rewrite, written to
  be the same file in all three apps. It splits the query into tokens (strings,
  comments, backticked names, words, punctuation), so it:
  - leaves table names inside strings and comments alone;
  - handles `db.table` and `` `db`.table ``: the schema is carried over to
    `py_payhistory`; `hr_employees` is left unqualified so `config/db.js` points it
    at the master database;
  - detects aliases with or without `AS`, and never takes a keyword
    (`CROSS`, `NATURAL`, `LIMIT`, `UNION`, ...) as an alias;
  - turns `py_x.column` into `alias.column`. The default aliases are `we`, `ts`,
    `mpd_hist` and `mc`; if a default alias is already used in the query, the
    table's own name is used as the alias instead;
  - only replaces table references (after FROM, JOIN or a comma); for
    INSERT ... SELECT it rewrites only the SELECT part; UPDATE, DELETE and
    other writes are left untouched;
  - rewrites each statement of a multi-statement string separately;
  - replaces the BT05 period subquery (columns `ord`, `mth`, `pmth`, with or
    without aliases, qualifiers or LIMIT) only when it is a parenthesised
    subquery, so the app's own current-period lookups still read BT05;
  - refuses a year or month that is not a whole number (the month becomes part of
    a column name);
  - implements DSA fix 2 as the `keepMasterCum` option.

  Other changes in the rewritten SQL:
  - the `py_mastercum` replacement is now one pass with conditional sums instead
    of nine correlated subqueries (same figures intended), and also returns
    `his_roundup` and `his_nettodate`;
  - the `py_tempsumm` replacement now has a `loc` column (`hr_employees.Location`),
    as DSA's has.
- `services/helpers/historicalReportWrapper.js` (rewritten). History mode is kept
  in an AsyncLocalStorage context opened by `runWithPeriod(ctx, fn)` around one
  request. There is no global on/off flag any more:
  - concurrent requests (other users, data entry, calculation) are never
    rewritten, and nothing carries over to the next request;
  - `resolvePeriod()` runs the validator outside history mode, then decides
    `keepMasterCum` (same year as BT05, an earlier month, and rows with
    `his_type` = month still in `py_mastercum`);
  - a SQL error in history mode is re-thrown as "The report for May 2026 could
    not be read from pay history: <reason>", keeping `code` and `cause`;
  - kept for compatibility: `originalQuery`, `transformQuery(sql)` (also on an
    `Object.create(wrapper)` copy with `currentYear`, `currentMonth` and
    `cumulativeKept`, as DIA/DSA `payslip.engine.js` uses it), `deactivate()`
    (now a no-op) and `getStatus()`;
  - `NHF_CODE` is `PR309` here (DIA and DSA use `PR306`);
  - per-query logging only when `DB_TRACE_QUERIES=1`.
- `middware/historicalReportsmiddleware.js` (rewritten). It strictly checks the
  year (four digits) and month (1 to 12), then answers in one place:
  - success: calls `next()` inside `runWithPeriod`;
  - malformed period: 400 `INVALID_PERIOD`;
  - no payroll class on the request: 400 `NO_PAYROLL_CLASS`;
  - future month, no history, or current month not yet calculated: 400 with the
    validator's message and code;
  - the period check itself fails: 500.

  Errors are returned as `{ success: false, error, message, code }`.
- `services/helpers/periodValidatorService.js`. Validates the year and month
  before any SQL. Every result now has a `code`: `INVALID_PERIOD`,
  `NO_CURRENT_PERIOD`, `FUTURE_PERIOD`, `NOT_CALCULATED`, `NO_DATA`, `NO_HISTORY`
  or `ERROR`. The no-history message is clearer. The "Calculation not completed"
  text is unchanged, because DIA/DSA `payslip.engine.js` matches on it.
- Test suite in `test/history/` (no database needed):
  - `harness.js` replaces `config/db` with a fake pool, runs the real report
    services with the filter combinations the screens send, and records every SQL
    statement. It covers:
    - control sheet, payments by bank (summary, detail, CBN, bank, all classes),
      earnings/deductions, loans, payments/deductions by bank, salary summary
      and locations;
    - NHF, NSITF/pension (PFA, payment codes);
    - tax, range payments, payslips (all options), payroll register and salary
      history.
  - `report-queries.test.js` rewrites every recorded query for four cases: a past
    month, an earlier month kept in `py_mastercum`, December of the previous year,
    and January. For each it checks that:
    - the query parses (node-sql-parser, MySQL), whenever the original does;
    - no current-only table is read;
    - the `?` placeholder count is unchanged;
    - nothing is left to rewrite.
  - `transform.test.js` covers the edge cases: aliases, `py_wkemployees.column`,
    schema and backticks, strings and comments, joins and subqueries, comma joins,
    BT05 variants, writes, multiple statements, month columns, NHF code,
    `keepMasterCum`, no double tax, and bad input.
  - `isolation.test.js` checks that:
    - history mode stays in its own request across awaits, timers and
      `Promise.all`, and is gone afterwards, even when the route throws;
    - SQL errors name the month;
    - the legacy `Object.create(wrapper)` copy works;
    - every middleware and validator response above is returned as described;
    - a malformed month never reaches SQL.
- `package.json`: script `test:history`, dev dependency `node-sql-parser` (^5.4.0).
  `package-lock.json` updated.
- `services/helpers/monthendTaxHistory.js` (new).
  `saveTaxToHistory(connection, month, year)` copies `py_mastercum.his_taxmth`
  (and `his_taxtodate`) for the month into `py_payhistory` as PY02 with
  INSERT ... ON DUPLICATE KEY UPDATE, which overwrites and never adds.
  `saveTaxStep(...)` runs it and turns a failure into a warning.
- Month-end tax step (NAVY and DIA), in
  `routes/administration/monthendProcessing.js`: right after
  `CALL py_py37Monthend(...)`, on the same connection, before the period
  moves on. If it fails, month-end still completes: the error is logged and
  the reply carries `warnings: [...]` (empty on success) and
  `data.taxRowsAffected` (MySQL's affected-row count, not a staff count).
  `public/sections/monthly-yearly-processing.html` shows each warning as an
  extra step in the processing window (as text, not HTML).
  `py_py37Monthend` itself is not changed.
- Backfill scripts `config/sql/navy-monthend-tax-to-history.sql` and
  `config/sql/dia-monthend-tax-to-history.sql` (same logic, different header).
  Run once per class database after `USE <db>`. They:
  - stop and write nothing if `py_payhistory` has no unique key on exactly
    `(his_empno, his_year, his_type)`;
  - stop if BT05 has no valid period;
  - copy PY02 for months 1 to BT05 `mth` - 1 of the BT05 year from
    `py_mastercum`, overwriting (safe to run twice);
  - finish with a check, per month, of the tax in `py_mastercum` next to the
    PY02 total in `py_payhistory`.
  They do not touch `py_py37Monthend` or `py_payded`.
- DIA and DSA ports: `historicalSqlTransform.js`, `historicalReportsmiddleware.js`
  and `test/history/*` are the same files as NAVY (the harness differs only in
  the NHF code of one scenario); the wrapper differs only in `NHF_CODE`; the
  validator change is the same patch. The test harness now also runs payslips
  with a location and DSA's `getAvailableLocations` / `getLocationName`
  (skipped where an app lacks them). DSA's location queries rewrite correctly
  (`py_wkemployees.location` becomes `we.location`).

Checked against the old wrapper: on NAVY's current report queries the old
regex rewrite also produced parseable SQL. NAVY's real problems were the global
on/off switch (a past-month report rewrote other users' queries while it ran),
unclear errors, and the missing tax.

## Checked offline

- `npm run test:history`: NAVY 49 pass, DIA 49 pass, DSA 44 pass (DSA has no
  month-end tests because its month-end is unchanged).
- Local MariaDB 10.11, no real data:
  - every report query the harness records, before and after the rewrite
    (past month, earlier month kept in `py_mastercum`, December of the previous
    year, January), was prepared in an empty database. All parse; the only
    syntax error is the payslip `INSERT ... VALUES ?` bulk insert, which is
    expanded by mysql2 on the client and is the same before and after (it is
    a write and is never rewritten). This does not check column names.
  - the backfill script on cut-down `py_stdrate`, `py_mastercum` and
    `py_payhistory` tables: correct PY02 per month, a second run changes
    nothing, a stale PY02 value is overwritten, and with no unique key it
    stops without writing.
  - `saveTaxToHistory` through mysql2 on the same tables.

## Not done

1. Test-server pass on each app with a copy of real data, in particular:
   - run a past-month control sheet, payslips and payroll register and compare
     with the printouts of that month (this also checks the column assumptions
     below, which the offline checks cannot);
   - run month-end on a test copy and check the PY02 line for the month;
   - run the backfill script on a test copy first and read its check.
2. Confirm the class databases (`SELECT classcode, classname, db_name FROM
   hicaddata.py_payrollclass`) and that `py_payhistory` has the unique key on
   each; the script checks the key itself and stops if it is missing.
3. Optional: DIA/DSA `routes/user-dashboard/payslips/payslip.engine.js` could set
   `tx.cumulativeKept = await seamlessWrapper.monthKeptInCumulative(year, month,
   v.period)`, so self-service payslips also take this year's earlier-month tax
   from `py_mastercum` before the backfill is run. After the backfill (DIA) or
   DSA's script it is not needed. That file also holds payslip file-name code
   (the branding work), so coordinate first.
4. Open PRs (one per repository, do not merge).

## Known risks and assumptions

- Column assumptions in the rewritten SQL, unverified against the live schema:
  - `py_payhistory`: `createdby`, `datecreated`, `modifiedby`, `datemodified`
    (as in the old wrapper);
  - `hr_employees.Location` (as DSA);
  - `py_mastercum`: `createdby`, `datecreated`, `his_taxtodate`.
- `keepMasterCum` assumes `py_mastercum` keeps one row per staff per month of the
  payroll year (primary key `his_empno, his_type`, per NAVY's docs) and that month
  N's rows are from the current year when BT05 is later in the same year.
- `py_wkemployees` becomes the master `hr_employees` (all classes), as before;
  reports join it to the class database's history, which limits the rows.
- The validator now rejects months that are not whole numbers (`"5x"`), which
  `parseInt` used to accept.
- Tax report: its screen sends only a month and its route has no history
  middleware, so past months are not supported there (it answers "No tax collected
  in ..."). Supporting them needs a year field on the screen, the middleware on
  `/generate`, and a change to the BT05 check query. Left as is; the tax queries
  are covered by the tests anyway.
- Control sheet `payroll_class` filter (`ts.loc = ?`): the screen does not send it.
  In history mode `loc` is the staff location, as in DSA.
- Existing, not changed: month-end in `monthendProcessing.js` caps the next month
  at 12 (`if (nextMonth > 12) nextMonth = 12`). The year roll-over is presumably
  handled elsewhere; worth confirming.

## How to run the tests

```
npm install          # installs node-sql-parser (dev dependency)
npm run test:history # node --test "test/history/*.test.js", no database needed
```

## Merging with the other cleanup branches

Checked on 17 December 2026 by test merges with the current
`cleanup/lock-screen-unsaved-warning` and `cleanup/company-profile-filenames`
in all three repositories:

- `HANDOVER.md` conflicts every time, because each cleanup branch adds its own
  at the root. Keep the notes you still need elsewhere (or under
  `docs/`) and resolve by deleting or rewriting `HANDOVER.md`.
- Nothing else conflicts. `routes/administration/monthendProcessing.js` is also
  changed on `cleanup/company-profile-filenames` (an import and a call after the
  commit); the two changes merge cleanly and both remain.

## Next steps for a developer, in order

1. Merge the latest default branch into each branch if it has moved, and run
   `npm install` and `npm run test:history`.
2. Test-server pass (Not done, items 1 and 2), backfill script after a backup.
3. Open one PR per repository with what changed, what was tested, and the SQL
   script the owner must run (after a backup). Do not merge: merging NAVY/DIA
   `master` deploys to the live server.
