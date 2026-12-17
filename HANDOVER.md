# Handover: Company Profile branding and export file names

Branch: `cleanup/company-profile-filenames` in NAVY-PAYROLL, DIA-PAYROLL and DSA-PAYROLL.
This file is identical in all three repositories. Work is partly done and has NOT been run against a
database. Nothing here has been merged. Do not merge until the remaining items below are finished and
tested on a real database (merging master deploys NAVY and DIA to the live server).

## 1. The task

A. Everything answers to the Company Profile.
- Agency name, address and logo must come from table `py_paysystem` (master table; edited on
  Administration > Company Profile, `public/sections/company-profile.html`, served by
  `routes/administration/companyProfile.js`), not from text hard-coded in PDF templates, Excel exports,
  page headers, the login screen and e-mails.
- Company name and Address must be editable on the profile page.
- Month-end Navy-only emolument handling must not depend on the (now editable) company name.
- The processing month/year on the profile must follow the payroll period (`py_stdrate` type `BT05`,
  `ord` = year, `mth` = month) and be read-only on the page.

B. Export file names. Every downloaded file (PDF / Excel / CSV / ZIP; server `Content-Disposition` and
browser `a.download`) is named `<report>_<payroll class>_<filter>-<value>..._<month>.<ext>`, e.g.
`control_sheet_Officers_Location-Abuja_Nov-2026.pdf`. Empty filters are skipped, characters are
sanitised, names are kept short, and server and browser names agree.

## 2. Design (shared pieces, the same in all three repos)

| File | Purpose |
|---|---|
| `controllers/helpers/companySettings.js` | The one source. `getProfile()` returns `{name, address, addressLines, code, logo (data URL), logoBuffer, logoMime, logoExtension, processYear, processMonth, companyName, companyAddress, logoDataUrl}` from `py_paysystem`, cached 5 min and cleared on every profile save. Falls back to the app's old name/address and `public/photos/logo.png` when the table/field is empty or unreachable. Reads `company_image` in every stored shape (data URL, bare base64, BLOB bytes, base64 text in a BLOB). Uses `pool.rawQuery` with the table qualified by `pool.getMasterDb()`, so it works without a login session (login page, e-mails). Also `getTemplateFields()`, legacy `getSettings()` / `getSettingsFromFile()` (now DB-backed, path ignored), `clearCache()`, `syncProcessPeriod(year, month)`. Per-app fallback values are the only difference between repos (`DEFAULT_NAME/ADDRESS/CODE`). |
| `controllers/Reports/reportsFallbackController.js` | `generatePDFWithFallback` and `generateBatchedPDF` merge the company fields into every template's data (caller values win; blanks do not blank the header). |
| `templates/*.html` | Header name/address replaced by `{{@root.companyName}}` / `{{@root.companyAddress}}`; logo is `{{{@root.logoDataUrl}}}` (`@root` so it also works inside `{{#each}}`). Reset e-mails use `{{COMPANY_NAME}}`. |
| `controllers/helpers/excel.js` | `GenericExcelExporter` loads name/address from the profile before each workbook (`loadCompany()`); row 1 shows name and address in one wrapped cell (row count unchanged, so callers' row maths still hold). `exportToResponse()` uses the safe header helper. |
| `public/script/export-filename.js` | The naming rule, written once as a UMD file: the browser loads it as `window.ExportFilename`, the server `require`s it. `build({report, payrollClass, filters, period, ext})`, `formatPeriod()`, browser `fromResponse(response, opts)` (uses the server's Content-Disposition name, else builds the same name), `payrollClass()`, `download(blob, name)`. |
| `controllers/helpers/exportFilename.js` | Server wrapper: `forRequest(req, opts)` (adds the payroll class name of `req.current_class` from `py_payrollclass`, cached), `build()`, `setDownloadHeaders(res, name[, type])` (Content-Type from extension + RFC 6266 Content-Disposition with `filename*`). |
| `public/script/company-branding.js` | Browser: fetches `GET /company/branding` (no login) and fills `[data-company-name]`, `[data-company-address]`, `[data-company-code]`, `img[data-company-logo]`, optional `<html data-company-title="{code} Payroll">`; caches in localStorage, re-applies to sections loaded later; `CompanyBranding.get()/refresh()/current()`. |
| `routes/administration/companyProfile.js` | New public `GET /company/branding` (name, address, code, period, logo URL only - never e-mail settings) and `GET /company/branding/logo?v=<hash>`. PUT now updates only the fields sent, never takes `processmonth/Processyear` from the form, only replaces `company_image` when a new image string is sent (a Buffer echoed back from GET can no longer corrupt the logo), rejects an empty company name, and clears the cache. POST/DELETE clear the cache. |
| `routes/administration/monthendProcessing.js` | Year-end Navy-only `emolumentform` reset now checks `comp_code === 'NAVY'` (trimmed, upper-cased) instead of `comp_name === 'NAVY'`. Evidence: `services/payroll-calculations/payrollCalculation.js` and `services/file-update/masterFileUpdate.js` pass `comp_code` (default `'NAVY'`) to the stored procedures, and `sp_extractrec_optimized.sql` branches on `p_globalcoy = 'NAVY'`. Month-end and year-end call `syncProcessPeriod` after commit. |
| `services/file-update/masterFileUpdate.js`, `routes/refrence-tables/overtime.js` | Call `syncProcessPeriod` wherever BT05 month/year is set (period set in master file update; BT05 create; the old `/status/monthend`). |
| `server.js` | CORS `exposedHeaders: ["Content-Disposition"]` so the browser can read the server's file name. |
| `routes/auth/unifiedLogin.js` | Password-reset link e-mail footer uses the profile name (HTML-escaped). Only that one replacement call was touched. |

## 3. Status by repository

### NAVY-PAYROLL - most advanced

Done (all files below pass `node` require/syntax checks with a stubbed DB; all templates compile):
- Shared pieces in section 2, all of them.
- `public/sections/company-profile.html`: Company Name field (editable, required), heading shows the saved
  name, Processing Month/Year shown read-only "(set by month-end)", period/logo not sent on save,
  branding refreshed after save and after a logo upload.
- Server call sites converted to the profile and/or the filename helper: `config/cbn-schedule.js`,
  `controllers/Reports/cbnSchedule.js`, `controlSheetController.js`, `reportsControllers.js` (partly - see
  below), `controllers/audit-trail/*` (changesPersonnelDetails, duplicateAccno, inputVariation,
  rangePayment, varianceAnalysis), `controllers/payroll-calculations/calculationReports.js`,
  `controllers/helpers/excel.js` bottom helpers, `routes/administration/irregular-oneoff/oneoff-reports.js`,
  `routes/data-entry/payHeadAdjustments.js`, `routes/file-upload-helper/{inputDocumentationUpload,
  paydedUpload,personnelUpload,salaryscaleupload,variationUpload}.js`.
- Browser branding: script tags added to `dashboard.html`, `user-dashboard.html`, `index.html`,
  `personnel-login.html`, `personnel-user-login.html`, `otp-verify.html`, `set-password.html`,
  `reset-password.html`, `pages/emolument-admin.html`, `pages/emolument-form.html`,
  `pages/emolument-personnel.html`, `pages/ship-dashboard.html`; logos/names marked with `data-company-*`;
  the print headers built in JS in these sections now use `CompanyBranding.current()` with the old text
  as fallback: bank-details, command, consolidated-payslip, cumulative-payroll, department,
  fixed-amount-rank, individual-payment-input, input-documentation, local-government, mutually-exclusive,
  one-off-fixed-amount, pay-element-description, pay-slips, payments-deductions-upload,
  payments-deductions, pension-fund-administrator, report-requirement-setup, salary-history,
  salary-scale-information, state-codes, tax-table-information, variation-payments;
  `public/script/emolument-dashboard.js`.

NOT done in NAVY:
- Hard-coded name/address/logo still in:
  - `controllers/Reports/salarySummaryController.js:183` title `NIGERIAN NAVY - SALARY SUMMARY REPORT`
  - `controllers/Reports/staffListingControllers.js:121`, `personnelReportController.js:169,365`,
    `emolumentReportController.js:169,365`, `oldPersonnelReportsController.js:196`,
    `nsitfReportController.js:201,265` - `NIGERIAN NAVY - ...` titles (drop the prefix where the
    GenericExcelExporter already prints the name in row 1; else use `p.name.toUpperCase()`)
  - `controllers/Reports/salaryHistoryController.js:162` (reads logo.png from disk), `:229` (name text)
  - `controllers/Reports/payrollRegisterController.js:265` (logo.png from disk)
  - `controllers/utilities/consolidatedPayslip.js:193` (logo.png), `:562,569` (name/address rows)
  - `routes/user-dashboard/payslips/adminpayslip.js:565`, `userpayslip.js:416` (logo.png from disk;
    also pass companyName/companyAddress into the payslip template root data)
  - `routes/user-dashboard/emolument/report-excel.helper.js:60`,
    `form-reports/reports.controller.js:179` (`NIGERIAN NAVY - ...` titles),
    `form/form-download.controller.js:27` (logo path - fine if it goes through getSettingsFromFile)
  - `routes/user-dashboard/emolument/admin/{personnel,commission,ship-users}-template.js` A1 text
    `NIGERIAN NAVY E-EMOLUMENT`: check `admin.routes.js` (comment at line ~141) - its upload parser may
    look for this title row; make the parser tolerant (match `/E-EMOLUMENT/`) before changing the text.
  - Browser: `public/pages/user-payslip.html` (payslip HTML string with name/address, `fetch('photos/logo.png')`),
    `public/pages/emolument-form.html`, `public/emolument-sections/admin/ships.html`,
    `public/emolument-sections/personnel/home.html`, `public/ship-sections/{cpo,do,fo}/reports.html`,
    `public/ship-sections/cpo/home.html`, `public/script/emolument-reports.js`.
  - Calls `companySettings.getSettingsFromFile('./public/photos/logo.png')` remain in many controllers;
    they are correct now (DB-backed), they can be simplified to `getSettings()` at leisure.
- Server download names still hard-coded (convert with `exportFilename.forRequest` +
  `setDownloadHeaders` or `exportToResponse(workbook, res, name)`):
  `controllers/Reports/{emolumentReport(2),nhfReport(1),nsitfReport(3),oldPersonnelReports(1),
  payrollRegister(1),personnelReport(2),reconciliation(1),salaryHistory(2),salarySummary(2),
  staffListing(2),taxReport(2)}Controller(s).js`, the rest of `reportsControllers.js` (check every
  `Content-Disposition`), `controllers/file-update/{inputVariable,personnelData}.js` (2 each),
  `controllers/utilities/consolidatedPayslip.js` (2), `routes/helpers/puppeteer-gen-reports/paydedReport.js`,
  `routes/user-dashboard/emolument/admin/{admin.routes(3),form-listing.controller,ship-users-report.controller}.js`,
  `routes/user-dashboard/emolument/{form-reports/reports.controller(2),form/form-download.controller,
  report-excel.helper,reports/progress-report.controller,system/ships-report.controller}.js`,
  `routes/user-dashboard/payslips/{adminpayslip(2),userpayslip}.js`, `routes/utilities/ippis-payment.js`.
  Leave as they are: `routes/utilities/backup-db.js` (database backup), `routes/user-dashboard/email/*`
  (e-mail attachments).
- Browser download names: none of the `a.download` sites are converted yet (about 55, list with
  `grep -rn "\.download\s*=\|setAttribute(['\"]download\|XLSX.writeFile" public`). Pattern:
  `a.download = ExportFilename.fromResponse(response, { report: '<same name as server>', filters: {...}, period: {year, month}, ext })`.
  Also `public/script/report-format.js` `filenameFrom()` and `public/script/emolument-reports.js`.
  Skip `public/sections/database-backup.html`.
- `templates/password-reset-*.html` still say `NNCPO` (Navy Central Pay Office short name) in the
  header/sender; decide whether that should become `{{COMPANY_CODE}}`.

### DIA-PAYROLL and DSA-PAYROLL - core ported, call sites not started

Done (same code as NAVY unless noted; syntax-checked; templates compile):
- `controllers/helpers/companySettings.js` (fallbacks: DIA = "DEFENCE INTELLIGENCE AGENCY" /
  "ASOKORO - ABUJA - DEFENCE INTELIGENCE AGENCY" / code DIA; DSA = "DEFENCE SPACE ADMINISTRATION" /
  "OBASANJO SPACE CENTRE, ABUJA" / code DSA), `controllers/helpers/exportFilename.js`,
  `public/script/export-filename.js`, `public/script/company-branding.js`.
- `controllers/Reports/reportsFallbackController.js`, `controllers/helpers/excel.js` (class part),
  `routes/administration/companyProfile.js`, `routes/administration/monthendProcessing.js`
  (comp_code check + period sync), `routes/refrence-tables/overtime.js`,
  `services/file-update/masterFileUpdate.js`, `server.js` (CORS exposed header),
  `routes/auth/unifiedLogin.js` + `templates/password-reset-{link,otp}.html` footer,
  all `templates/*.html` headers and logo (`@root`).

NOT done in DIA and DSA:
- `public/sections/company-profile.html` (DIA/DSA versions are formatted differently from NAVY; apply the
  same changes by hand: add the Company Name field `name="comp_name"`, give the `<h1>` an id and fill it
  from `data.comp_name`, remove the `processmonth`/`Processyear` inputs and mark their `<dd>` with
  `data-readonly`, change the edit toggle to `dd:not([data-readonly])`, delete
  `processmonth`/`Processyear`/`company_image` from the saved object, call `CompanyBranding.refresh()`
  after save and after logo upload). Until this is done the PUT route simply ignores the period fields,
  so nothing breaks, but the name cannot be edited from the page.
- Browser host pages: add `script/export-filename.js` and `script/company-branding.js` to
  `dashboard.html`, `user-dashboard.html`, login pages and `pages/*.html`, and mark logos/names with
  `data-company-*` (`public/index.html`, `dashboard.html`, `user-dashboard.html`, `personnel-login.html`,
  `personnel-user-login.html`, `otp-verify.html`, `set-password.html`, `reset-password.html`).
- Print headers built in JS in the same ~22 sections as NAVY (bank-details, command, ...,
  `title.html` exists in DIA/DSA too), `public/pages/user-payslip.html`, `input-documentation.html`,
  `salary-history.html`.
- Server call sites (branding + names), about 34 (DIA) / 35 (DSA) files: `controllers/Reports/*`,
  `controllers/audit-trail/*`, `controllers/file-update/{inputVariable,personnelData}.js`,
  `controllers/payroll-calculations/calculationReports.js` (hard-coded company config),
  `controllers/utilities/consolidatedPayslip.js` (DSA), `controllers/helpers/excel.js` bottom helpers,
  `config/cbn-schedule.js` (reads `new GenericExcelExporter().config.company` at load time, which is now
  only the fallback: read `companySettings.getProfile()` at render time instead, as done in NAVY's
  `config/cbn-schedule.js` + `controllers/Reports/cbnSchedule.js`),
  `routes/administration/irregular-oneoff/oneoff-reports.js`, `routes/data-entry/payHeadAdjustments.js`,
  `routes/file-upload-helper/*`, and every other `Content-Disposition` (list with the grep in section 5).
- Browser download names: about 40 files per repo, same pattern as NAVY.

## 4. Known risks

1. Not run against a database. The SQL in `companySettings.js` (`SELECT * FROM <master>.py_paysystem
   ORDER BY Id LIMIT 1`, `UPDATE <master>.py_paysystem SET Processyear=?, processmonth=?`) and in
   `exportFilename.js` (`py_payrollclass.classname` by `db_name`) must be checked on a copy of each
   database. Column names were taken from the existing route (`comp_name`, `Address`, `Processyear`,
   `processmonth`, `company_image`).
2. `py_stdrate` is per payroll class but `py_paysystem` is one master row: the profile shows the period of
   whichever class moved last. If classes run on different months, decide which class drives it
   (e.g. only sync when `req.current_class` is the master database).
3. `comp_code` must be `NAVY` in the NAVY database for the year-end emolument reset to keep running. The
   code and stored procedures point that way, but confirm with
   `SELECT comp_code, comp_name FROM py_paysystem` on live data before merging. DIA/DSA keep their current
   behaviour (the reset only runs for code NAVY).
4. Stored procedures (`sp_extractrec_optimized`, etc.) may also change BT05; those changes do not sync
   the profile (only the JS paths listed in section 2 do).
5. `/company/branding` and `/company/branding/logo` are public by design (the login page needs them).
   They expose only name, address, code, period and logo.
6. Excel headers: the company cell in row 1 is now two lines (name + address). Row numbers are unchanged,
   but check one or two reports visually.
7. Another session was changing `public/script/auth.js`, `public/script/dashboard.js`,
   `public/sections/create-user.html`, the auth middleware, and adding a script tag to `dashboard.html`;
   expect a small merge conflict in `dashboard.html` `<head>`.
8. The call-site edits in NAVY were made in bulk and only syntax-checked; review each diff, especially
   which filter values go into names (codes vs readable names).

## 5. How it was checked

- `node` require of every changed server module with `config/db.js` replaced by an in-memory stub (no DB in
  the container): all pass (NAVY 20 files; DIA/DSA 10 each, `unifiedLogin.js` by `node --check` because a
  DIA/DSA-only dependency was not installed).
- Every inline `<script>` in changed HTML parsed with `vm.Script`; `node --check` on changed browser JS.
- Every `templates/*.html` compiled with Handlebars in all three repos.
- File-name rule unit-checked, e.g.
  `{report:'control_sheet', payrollClass:'OFFICERS', filters:{Location:'Abuja', Bank:''}, period:{year:2026, month:11}, ext:'pdf'}`
  -> `control_sheet_Officers_Location-Abuja_Nov-2026.pdf`; `'Ratings A'` -> `Ratings-A`; `'All'`/empty
  filters skipped; `{from:'202601', to:'2026-11'}` -> `Jan-2026_to_Nov-2026`; long filters dropped from the
  end to stay under 120 characters; `&` -> `and`; accents stripped.
- NOT done: rendering PDFs/Excels with stub data in Chromium, any test against MySQL, any browser test.

Useful greps for what is left (run at the repo root):
```
# hard-coded branding
grep -rnE "NIGERIAN NAVY|Naval Headquarters|APAPA|POINT ROAD|DEFENCE INTELLIGENCE|INTELIGENCE|DEFENCE SPACE|OBASANJO|ASOKORO|logo\.png" controllers routes config utils templates public --include=*.js --include=*.html
# server names
grep -rn "Content-Disposition\|res.attachment(\|res.download(\|exportToResponse(" --include=*.js --exclude-dir=node_modules . | grep -v exportFilename
# browser names
grep -rn "\.download\s*=\|setAttribute(['\"]download\|XLSX.writeFile" public | grep -v ExportFilename
```

## 6. Next steps

1. Review the NAVY branch diff; finish the NAVY "NOT done" list (server names, remaining titles/logos,
   browser `a.download` sites).
2. Apply the same call-site changes to DIA and DSA (the files have the same names; content differs in
   formatting), plus the DIA/DSA company profile page.
3. On a copy of each database: open Company Profile, change name/address/logo, check the login page,
   dashboard header, one PDF and one Excel per report family, and the reset e-mail; run month-end on a
   test class and check `py_paysystem.Processyear/processmonth`.
4. Confirm `comp_code` values on live data (risk 3) and decide risk 2.
5. Render a few PDFs/Excels and compare server and browser download names for the same report.
6. Open one PR per repository against its default branch (NAVY/DIA `master`, DSA `main`).
