# Handover: Company Profile branding and export file names

Branch: `cleanup/company-profile-filenames` in NAVY-PAYROLL, DIA-PAYROLL and DSA-PAYROLL.
This file is identical in all three repositories. The work is done in all three (section 3 lists the few
things left) but has NOT been run against a database. Nothing here has been merged. Do not merge until it
has been tested on a copy of each database (merging master deploys NAVY and DIA to the live server).
Merge order across the three cleanup branches: historical-reports, then lock-screen-unsaved-warning,
then this one.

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

All three repositories now have the same changes. Everything below is syntax-checked only; nothing has
been run against a database or opened in a browser (see section 5).

### Done in NAVY, DIA and DSA

- Shared pieces in section 2.
- `public/sections/company-profile.html`: Company Name field (editable, required), heading shows the saved
  name, Processing Month/Year shown read-only (set by month-end), period and logo not sent on save,
  branding refreshed after save and after a logo upload. (DIA/DSA ported by hand; their file is formatted
  differently from NAVY.)
- Page branding: `export-filename.js` and `company-branding.js` loaded in `dashboard.html` and
  `user-dashboard.html`; `company-branding.js` in `index.html` and the login, OTP, set-password and
  reset-password pages (NAVY also in `pages/emolument-*.html` and `pages/ship-dashboard.html`). Logos are
  marked `data-company-logo`; the page title follows the agency code (`{code} Payroll`).
- Print headers and print-window watermarks built in JS (about 22 sections per repo, plus
  `input-documentation.html`, `pay-slips.html`, `salary-history.html`, `consolidated-payslip.html`) use
  `CompanyBranding.current()` with the old text and `photos/logo.png` as fallback. The documentation
  preview turns the profile logo into an absolute URL so the preview frame can load it.
- `public/pages/user-payslip.html`: payslip header name, address and logo from the profile; single,
  batch and preview downloads take the server's file name.
- Server: every report, upload template, payslip and utility download is named with
  `exportFilename.forRequest()` and sent with `setDownloadHeaders()` or `exportToResponse()`; every
  hard-coded agency name/address in titles and Excel headers reads the profile. Includes
  `controllers/Reports/*`, `controllers/audit-trail/*`, `controllers/file-update/{inputVariable,
  personnelData}.js`, `controllers/payroll-calculations/calculationReports.js`,
  `controllers/utilities/consolidatedPayslip.js` (NAVY, DSA), `controllers/helpers/excel.js` bottom
  helpers, `config/cbn-schedule.js` + `controllers/Reports/cbnSchedule.js` (profile read at render time),
  `routes/administration/irregular-oneoff/oneoff-reports.js`, `routes/data-entry/payHeadAdjustments.js`,
  `routes/file-upload-helper/*`, `routes/helpers/puppeteer-gen-reports/paydedReport.js`,
  `routes/user-dashboard/payslips/{adminpayslip,userpayslip,payslip.engine}.js`,
  `routes/utilities/ippis-payment.js` (NAVY, DSA), DIA `routes/running-cost/runningCost.js`, and in NAVY
  the emolument and ship report routes. Upload templates are named `<thing>_template` on both sides.
- Browser download names: every `a.download` takes the server's Content-Disposition name through
  `ExportFilename.fromResponse()`, or builds the same name with `ExportFilename.build()` for files made
  in the browser (CSV, HTML previews, upload templates). Also `public/script/report-format.js`
  (`filenameFrom`) and, in NAVY, `public/script/emolument-reports.js`, `ship-sections/*/reports.html`
  and the emolument admin pages.
- Calls to `getSettingsFromFile('./public/photos/logo.png')` changed to `getSettings()` where touched.

### Still left (all three unless noted)

- E-mails: `templates/password-reset-{link,otp}.html` still show the short name (`NNCPO`, `DIA`, `DSA`)
  in the header and subject line, and `routes/auth/unifiedLogin.js` sends `from: "NNCPO"` /
  `"DIA Payroll"` / `"DSA Payroll"`. Decide whether these should become the profile code.
- Login pages: logo `alt` text (e.g. "Nigerian Navy Emblem") is unchanged; the image itself follows the
  profile.
- Left as they are by design: `routes/utilities/backup-db.js` and `public/sections/database-backup.html`
  (database backup names), `routes/user-dashboard/email/*` and `public/pages/email.html` (attachments keep
  their own names), `public/sections/listing-of-payroll-files.html` (simulated listing),
  `public/sections/adjustments.html` (uses `result.file.filename`, which the server already builds).
- Excel colours stay per agency (DIA green, etc.); only text and logo follow the profile.
- Problems that were already on master/main, not changed here:
  - `controllers/Reports/staffListingControllers.js` requires
    `../../services/Reports/staffListingservices` but the file is `staffListingServices.js`, so it fails
    to load on Linux (NAVY, DSA).
  - `controllers/payroll-calculations/calculationReports.js` calls `generatePDFReport`, which is not
    defined (PDF format of that route throws).
  - `controllers/helpers/excel.js` example helpers `exportEmployeeChangeHistory` / `exportSimpleReport`
    use an undefined `className`; nothing calls them.
  - DSA `controllers/Reports/payrollRegisterController.js` has `NAVY` source columns copied from NAVY.
- Branch 2 (`cleanup/lock-screen-unsaved-warning`) also adds a script tag in `<head>` of
  `public/dashboard.html`; expect a small conflict there. Keep both sets of script tags.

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
7. Branch 2 also changes `public/dashboard.html` `<head>`; expect a small merge conflict there.
8. The call-site edits were made in bulk and only syntax-checked; review each diff, especially which
   filter values go into names (codes vs readable names). DIA/DSA server files were brought over from
   NAVY with three-way merges; where a DIA/DSA file differed (extra columns, colours, missing reports such
   as NAVY's retired chiefs list) the DIA/DSA behaviour was kept.
9. Commit author on this branch is `hicadsystems <hicadsystems@users.noreply.github.com>`, as on the
   branch's earlier commits. Recent human commits on master/main are by Oseudo; change the author before
   opening PRs if that is wanted (a squash merge makes the merger the author anyway).

## 5. How it was checked

- No database, no browser: nothing was run against MySQL and no page was opened.
- `node --check` on every changed server and browser JS file in all three repos.
- ESLint `no-undef` on every changed server file: no new undefined names (only the three pre-existing
  problems listed in section 3).
- Every relative `require()` in changed DIA/DSA server files resolves (except the pre-existing
  `staffListingservices` one).
- Every inline `<script>` in every changed HTML file parsed with `vm.Script`.
- NAVY: `node` require of the changed server modules with `config/db.js` stubbed (no DB in the container);
  every `templates/*.html` compiled with Handlebars.
- File-name rule unit-checked, e.g.
  `{report:'control_sheet', payrollClass:'OFFICERS', filters:{Location:'Abuja', Bank:''}, period:{year:2026, month:11}, ext:'pdf'}`
  -> `control_sheet_Officers_Location-Abuja_Nov-2026.pdf`; `'Ratings A'` -> `Ratings-A`; `'All'`/empty
  filters skipped; `{from:'202601', to:'2026-11'}` -> `Jan-2026_to_Nov-2026`; long filters dropped from the
  end to stay under 120 characters; `&` -> `and`; accents stripped.

Useful greps (run at the repo root) to confirm nothing is left:
```
# hard-coded branding
grep -rnE "NIGERIAN NAVY|Naval Headquarters|APAPA|POINT ROAD|DEFENCE INTELLIGENCE|INTELIGENCE|DEFENCE SPACE|OBASANJO|ASOKORO" controllers routes config templates public --include=*.js --include=*.html
# server names
grep -rn "Content-Disposition\|res.attachment(\|res.download(\|exportToResponse(" --include=*.js --exclude-dir=node_modules . | grep -v exportFilename
# browser names
grep -rn "\.download\s*=\|setAttribute(['\"]download\|XLSX.writeFile" public | grep -v ExportFilename
```

## 6. Next steps

1. Review each repo's branch diff.
2. On a copy of each database: open Company Profile, change name/address/logo, check the login page,
   dashboard header, one PDF and one Excel per report family, a payslip, an upload template and the reset
   e-mail; compare the server and browser file names for the same report; run month-end on a test class
   and check `py_paysystem.Processyear/processmonth`.
3. Confirm `comp_code` is `NAVY` on NAVY live data (risk 3) and decide which class drives the single
   profile month (risk 2).
4. Decide the e-mail short name and commit author (section 3 and risk 9).
5. Merge after branches 3 and 2; open one PR per repository against its default branch (NAVY/DIA
   `master`, DSA `main`).
