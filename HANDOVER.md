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
| NAVY-PAYROLL | Wrapper rewrite, middleware, period validator, test suite and npm script done; all 44 tests pass. Month-end tax helper written but not wired in. |
| DIA-PAYROLL | Branch holds this file only. Nothing ported yet. |
| DSA-PAYROLL | Branch holds this file only. DSA `main` already has the two DSA fixes (old wrapper) and `config/sql/dsa-monthend-tax-to-history.sql`. |

## Done (NAVY-PAYROLL)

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
- `services/helpers/monthendTaxHistory.js` (new, NOT wired in, NOT tested).
  `saveTaxToHistory(connection, month, year)` copies `py_mastercum.his_taxmth`
  (and `his_taxtodate`) for the month into `py_payhistory` as PY02 with
  INSERT ... ON DUPLICATE KEY UPDATE, which overwrites and never adds.

Checked against the old wrapper: on NAVY's current report queries the old
regex rewrite also produced parseable SQL. NAVY's real problems were the global
on/off switch (a past-month report rewrote other users' queries while it ran),
unclear errors, and the missing tax.

## Not done

1. Month-end tax, NAVY and DIA:
   - Call `saveTaxToHistory(connection, currentPeriod.month, currentPeriod.year)` in
     `routes/administration/monthendProcessing.js`, right after
     `CALL py_py37Monthend(...)`, on the same connection. Wrap it in try/catch:
     log the error and add a warning to the JSON reply instead of failing
     month-end, because the procedure has already committed.
   - Do not replace `py_py37Monthend` with DSA's body. The NAVY/DIA bodies are not
     in the repositories, and DIA's readme says theirs also updates `py_payded`
     (`amttd`, `nomth`, `mak1`), which DSA's does not.
2. Backfill scripts `config/sql/navy-monthend-tax-to-history.sql` and
   `config/sql/dia-monthend-tax-to-history.sql` (not written). Model them on PART 2
   and PART 3 of DSA's script (backfill PY02 for the months of the current payroll
   year below BT05 `mth` from `py_mastercum`, then a check per month), without
   PART 1. Points to settle:
   - Database names: NAVY's master is `hicaddata` (`scripts/migratePasswords.js`,
     `scripts/sync-make-migration.js`); DIA's code comments also say `hicaddata`.
     Class databases: read `SELECT db_name FROM hicaddata.py_payrollclass` rather
     than guessing; the owner must confirm them.
   - Before writing, check that `py_payhistory` has a unique key on
     `(his_empno, his_year, his_type)`. NAVY's `docs/payslip-sync/06-performance.md`
     says it does; unverified for DIA.
3. Port to DIA-PAYROLL (master). Copy from NAVY:
   - `historicalSqlTransform.js` (identical);
   - `historicalReportWrapper.js`, with `NHF_CODE = "PR306"`;
   - `historicalReportsmiddleware.js` (DIA's is identical to NAVY's old one);
   - the validator edits (DIA's validator differs from NAVY's only in `PR306`);
   - `test/history/*`, the npm script and the dev dependency;
   - then items 1 and 2.

   Then run `npm run test:history`. Scenario filter names may need adjusting where
   DIA's services differ.
4. Port to DSA-PAYROLL (main): the same files with `NHF_CODE = "PR306"`. They
   replace DSA's current wrapper, which already has fixes 1 and 2; the new
   transform keeps both, including the `loc` column. DSA's month-end already saves
   PY02 (`config/sql/dsa-monthend-tax-to-history.sql`, which the owner must have
   run), so no Node month-end step. DSA added location filters to reports
   (`63ff236`): check that the harness scenarios reach them.
5. Optional: DIA/DSA `routes/user-dashboard/payslips/payslip.engine.js` could set
   `tx.cumulativeKept = await seamlessWrapper.monthKeptInCumulative(year, month,
   v.period)`, so self-service payslips also take this year's earlier-month tax
   from `py_mastercum`. That file also holds payslip file-name code (the branding
   work), so coordinate first. After the backfill it is not needed for correct tax.
6. Nothing has been run against a real database. Recommended check: MariaDB with
   cut-down tables (`py_payhistory`, `py_mastercum`, `py_masterpayded`,
   `hr_employees`, `py_stdrate`, `py_elementtype`, `py_bank`, `py_title`,
   `ac_costcentre`, `py_tblstates`, `py_pfa`), then PREPARE every rewritten query
   from the harness. This also catches unknown columns, which the parser cannot.
7. Open PRs (one per repository, do not merge).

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

## Next steps for a developer, in order

1. NAVY: wire `saveTaxToHistory` into month-end (Not done, item 1); add a test with
   the fake pool's `getConnection`; write
   `config/sql/navy-monthend-tax-to-history.sql` (item 2); run
   `npm run test:history`.
2. DIA: port (item 3), wire month-end, write the DIA backfill script, run the tests.
3. DSA: port (item 4), run the tests.
4. MariaDB check (item 6) in each repository.
5. Merge the latest default branch into each branch, push, and open one PR per
   repository with what changed, what was tested, and the SQL script the owner
   must run (after a backup). Do not merge.
