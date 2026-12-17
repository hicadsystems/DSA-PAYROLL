const express = require("express");
const router = express.Router();
const pool = require("../../../config/db.js");
const verifyToken = require("../../../middware/authentication.js");
const ExcelJS = require("exceljs");
const chromiumPdfGenerator = require("../../../lib/chromiumPdfGenerator");
const path = require("path");
const companySettings = require("../../../controllers/helpers/companySettings");
const exportFilename = require("../../../controllers/helpers/exportFilename");

// Batch processing size
const BATCH_SIZE = 100;

// ============================================
// Helper: Fetch payroll period from py_stdrate
// ============================================
async function getPayrollPeriod() {
  try {
    const [rows] = await pool.query(
      "SELECT ord, mth FROM py_stdrate WHERE type = 'BT05' LIMIT 1",
    );
    if (rows.length > 0) {
      const year = rows[0].ord;
      const month = parseInt(rows[0].mth, 10); // ensure numeric (1–12)
      const monthName = new Date(year, month - 1, 1).toLocaleString("en-US", {
        month: "long",
      });
      return { year, month, label: `${monthName} ${year}` };
    }
  } catch (err) {
    console.error("❌ Error fetching payroll period:", err.message);
  }
  // Fallback to current date
  const now = new Date();
  return {
    year: now.getFullYear(),
    month: now.getMonth() + 1,
    label: now.toLocaleString("en-US", { month: "long", year: "numeric" }),
  };
}

// ============================================
// Helpers: where the calculated one-off amounts are
// ============================================
// Each payroll class keeps its own py_calculation (in that class's
// database); staff and banks are shared. One class reads the database the
// user is logged into; "All Classes" reads every class's database in turn,
// as the original system did.
const qid = (name) => "`" + String(name).replace(/`/g, "``") + "`";

async function classSources(payrollClass, allClasses) {
  if (!allClasses) return [{ classcode: payrollClass, prefix: "" }];
  const [classes] = await pool.query(
    `SELECT classcode, MAX(db_name) AS db_name FROM py_payrollclass
     WHERE db_name IS NOT NULL AND db_name <> ''
     GROUP BY classcode ORDER BY classcode`,
  );
  if (!classes.length) return [];
  const [found] = await pool.query(
    `SELECT DISTINCT table_schema AS db FROM information_schema.tables
     WHERE LOWER(table_name) = 'py_calculation' AND table_schema IN (?)`,
    [classes.map((c) => c.db_name)],
  );
  const have = new Set(found.map((f) => String(f.db).toLowerCase()));
  return classes
    .filter((c) => have.has(String(c.db_name).toLowerCase()))
    .map((c) => ({ classcode: c.classcode, prefix: qid(c.db_name) + "." }));
}

// One row per employee and one-off type, sorted by bank, branch, employee
async function getReportRows({ payrollClass, allClasses = false, specificType = null }) {
  const rows = [];
  for (const src of await classSources(payrollClass, allClasses)) {
    const p = src.prefix;
    let sql = `SELECT
        e.EMPL_ID AS empno, e.surname, e.othername, e.Title AS title,
        e.BankACNumber AS acctno, e.gsm_number, e.payrollclass,
        COALESCE(b.bankname, 'Unknown Bank') AS bankname,
        COALESCE(b.branchname, 'Unknown Branch') AS bankbranch,
        COALESCE(b.cbn_code, '') AS cbn_bank,
        COALESCE(b.cbn_branch, '') AS cbn_branch,
        c.his_type AS one_type,
        COALESCE(et.elmdesc, ot.one_type, '') AS one_desc,
        c.amtthismth AS net
      FROM ${p}py_calculation c
      INNER JOIN hr_employees e ON c.his_empno = e.EMPL_ID
      LEFT JOIN py_bank b
        ON b.bankcode = COALESCE(e.bankcode, 'miscode') AND b.branchcode = COALESCE(e.bankbranch, '000')
      LEFT JOIN ${p}py_oneofftype ot ON c.his_type = ot.one_type
      LEFT JOIN ${p}py_elementtype et ON c.his_type = et.PaymentType
      WHERE e.payrollclass = ?`;
    const params = [src.classcode];
    if (specificType) {
      sql += " AND c.his_type = ?";
      params.push(specificType);
    }
    const [r] = await pool.query(sql, params);
    rows.push(...r);
  }
  const key = (r) => [r.bankname, r.bankbranch, r.empno].map((v) => String(v || "").toUpperCase());
  rows.sort((a, b) => {
    const ka = key(a), kb = key(b);
    for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return ka[i] < kb[i] ? -1 : 1;
    return 0;
  });
  return rows;
}

// Per one-off type: description, number of staff, total
async function getSummaryRows(payrollClass, allClasses = false) {
  const byType = new Map();
  for (const r of await getReportRows({ payrollClass, allClasses })) {
    if (!byType.has(r.one_type)) {
      byType.set(r.one_type, { payment_type: r.one_type, description: r.one_desc, staff: new Set(), total_amount: 0 });
    }
    const t = byType.get(r.one_type);
    t.staff.add(`${r.payrollclass}|${r.empno}`);
    t.total_amount += parseFloat(r.net) || 0;
  }
  return [...byType.values()]
    .sort((a, b) => (a.payment_type < b.payment_type ? -1 : 1))
    .map(({ staff, ...t }) => ({ ...t, employee_count: staff.size }));
}

// ============================================
// Helper: UBA bank upload sheet
// ============================================
// One credit per employee (all their one-off amounts added up). As in the
// original system, cash payees (bank name starting CASH) and nothing-to-pay
// lines are left out; so are staff whose amounts add up to less than zero.
function buildUbaWorkbook(rows, period, orgName = "") {
  const perEmp = new Map();
  for (const r of rows) {
    const k = `${r.payrollclass}|${r.empno}`;
    if (!perEmp.has(k)) perEmp.set(k, { ...r, net: 0 });
    perEmp.get(k).net += parseFloat(r.net) || 0;
  }
  const pay = [...perEmp.values()]
    .map((r) => ({ ...r, net: Math.round(r.net * 100) / 100 }))
    .filter((r) => r.net > 0 && !String(r.bankname || "").trim().toUpperCase().startsWith("CASH"));

  const workbook = new ExcelJS.Workbook();
  workbook.creator = orgName;
  workbook.created = new Date();
  const ws = workbook.addWorksheet("UBA Upload");
  const headers = [
    "S/N", "Svc No", "Beneficiary Name", "Account Number", "Bank", "Branch",
    "CBN Bank Code", "CBN Branch Code", "Amount", "Narration", "Phone",
  ];
  ws.addRow(headers).font = { bold: true };
  const narration = `ONE-OFF PAYMENT ${String(period.label || "").toUpperCase()}`.trim();
  pay.forEach((r, i) => {
    ws.addRow([
      i + 1,
      r.empno,
      [r.title, r.surname, r.othername].filter(Boolean).join(" "),
      r.acctno ? String(r.acctno) : "",
      r.bankname,
      r.bankbranch,
      r.cbn_bank ? String(r.cbn_bank) : "",
      r.cbn_branch ? String(r.cbn_branch) : "",
      r.net,
      narration,
      r.gsm_number ? String(r.gsm_number) : "",
    ]);
  });
  [6, 12, 34, 16, 26, 22, 14, 15, 16, 34, 16].forEach((w, i) => (ws.getColumn(i + 1).width = w));
  for (const c of [4, 7, 8, 11]) ws.getColumn(c).numFmt = "@";
  ws.getColumn(9).numFmt = "#,##0.00";
  return { workbook, count: pay.length, total: pay.reduce((s, r) => s + r.net, 0) };
}

// ============================================
// POST /copy-to-history - keep this period's one-off amounts
// ============================================
// Copies the calculated amounts of the class the user is logged into to
// py_oneoffhistory under the current payroll period (YYYYMM). If that
// period was copied before, it is only replaced when the user confirms.
router.post("/copy-to-history", verifyToken, async (req, res) => {
  try {
    const period = await getPayrollPeriod();
    const hisPeriod = `${period.year}${String(period.month).padStart(2, "0")}`;
    const replace = req.body && req.body.replace === true;

    const [[{ n: calculated }]] = await pool.query("SELECT COUNT(*) AS n FROM py_calculation");
    if (!calculated) {
      return res.status(400).json({ success: false, message: "Nothing has been calculated to copy." });
    }
    const [[{ n: existing }]] = await pool.query(
      "SELECT COUNT(*) AS n FROM py_oneoffhistory WHERE his_period = ?",
      [hisPeriod],
    );
    if (existing && !replace) {
      return res.status(409).json({
        success: false,
        exists: existing,
        period: hisPeriod,
        label: period.label,
        message: `${period.label} is already in history (${existing} lines). Replace it?`,
      });
    }
    let copied = 0;
    await pool.transaction(async (conn) => {
      await conn.query("DELETE FROM py_oneoffhistory WHERE his_period = ?", [hisPeriod]);
      const [r] = await conn.query(
        `INSERT INTO py_oneoffhistory (his_period, his_empno, his_type, his_amount)
         SELECT ?, his_empno, his_type, amtthismth FROM py_calculation`,
        [hisPeriod],
      );
      copied = r.affectedRows;
    });
    res.json({
      success: true,
      period: hisPeriod,
      label: period.label,
      copied,
      replaced: existing,
      message: `${copied} lines copied to history for ${period.label}.`,
    });
  } catch (err) {
    console.error("❌ Error copying one-off payments to history:", err.message);
    res.status(500).json({ success: false, message: "Failed to copy to history", error: err.message });
  }
});

// ============================================
// Helper: Launch Puppeteer browser (fixes EACCES on Sparticuz Chromium)
// No longer used: PDFs here go through lib/chromiumPdfGenerator.js withPage()
// (one shared browser, app-wide limit). Kept for reference.
// ============================================
// eslint-disable-next-line no-unused-vars
async function launchBrowser() {
  const fs = require("fs");
  const path = require("path");
  const isProduction =
    process.env.NODE_ENV === "production" || process.platform === "linux";
  // App home directory (replaces hardcoded /home/hicadng)
  const APP_HOME = process.env.PDF_APP_HOME || "/home/hicadng";

  // Coolify / Docker: system Chromium (apt). cPanel: leave unset → Sparticuz.
  const systemChromium =
    process.env.PDF_CHROMIUM_EXECUTABLE ||
    process.env.PUPPETEER_EXECUTABLE_PATH;

  if (isProduction && systemChromium) {
    const puppeteer = require("puppeteer-core");
    const tempDir = process.env.PDF_CHROMIUM_TEMP_DIR || "/tmp/.chromium-temp";
    fs.mkdirSync(tempDir, { recursive: true });
    console.log("📍 System Chromium path:", systemChromium);

    return puppeteer.launch({
      executablePath: systemChromium,
      headless: "new",
      ignoreHTTPSErrors: true,
      userDataDir: tempDir,
      args: [
        "--disable-gpu",
        "--disable-dev-shm-usage",
        "--disable-setuid-sandbox",
        "--no-sandbox",
        "--allow-file-access-from-files",
        "--disable-web-security",
        `--disk-cache-dir=${tempDir}`,
      ],
      env: {
        ...process.env,
        FONTCONFIG_PATH: process.env.PDF_SYSTEM_FONTCONFIG_PATH || "/etc/fonts",
      },
    });
  }

  if (isProduction) {
    const chromium = require("@sparticuz/chromium");
    const puppeteer = require("puppeteer-core");

    // Redirect temp dirs away from /tmp to avoid EACCES on restricted servers
    const tempDir =
      process.env.PDF_CHROMIUM_TEMP_DIR ||
      path.join(APP_HOME, "tmp/.chromium-temp");
    const extractDir = path.join(tempDir, "chromium-extract");
    [tempDir, extractDir].forEach((d) => {
      if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
    });
    process.env.TMPDIR = tempDir;
    process.env.TEMP = tempDir;
    process.env.TMP = tempDir;
    process.env.XDG_CACHE_HOME = tempDir;

    // Get Sparticuz executable path (extraction uses TMPDIR above)
    let executablePath = await chromium.executablePath();
    console.log("📍 Sparticuz Chromium path:", executablePath);

    // If it still landed in /tmp, copy it to our writable location
    if (executablePath.startsWith("/tmp")) {
      const dest = path.join(extractDir, "chromium");
      if (fs.existsSync(executablePath)) {
        fs.copyFileSync(executablePath, dest);
        console.log("✅ Chromium copied to:", dest);
      }
      executablePath = dest;
    }

    // Ensure binary is executable
    try {
      fs.chmodSync(executablePath, 0o755);
      console.log("✅ chmod 755 applied");
    } catch (e) {
      console.warn("⚠️ chmod failed:", e.message);
    }

    // --single-process breaks @font-face file loading — remove it
    const filteredArgs = chromium.args.filter(
      (a) => a !== "--single-process" && a !== "--no-zygote",
    );
    const launchArgs = [
      ...filteredArgs,
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--disable-setuid-sandbox",
      "--no-sandbox",
      "--allow-file-access-from-files",
      "--disable-web-security",
      `--user-data-dir=${tempDir}`,
      `--disk-cache-dir=${tempDir}`,
    ];
    console.log("Chromium launch args:", JSON.stringify(launchArgs));

    const fontDebugLog =
      process.env.PDF_FONT_DEBUG_LOG ||
      path.join(APP_HOME, "backend/font-debug.log");

    try {
      fs.appendFileSync(
        fontDebugLog,
        "[" +
          new Date().toISOString() +
          "] [LAUNCH] args: " +
          JSON.stringify(launchArgs) +
          "\n",
      );
    } catch (_) {}
    // Remove --headless='shell' from args — shell mode has no font renderer
    const finalArgs = launchArgs.filter((a) => !a.startsWith("--headless"));
    console.log("Final args (headless removed):", JSON.stringify(finalArgs));
    try {
      fs.appendFileSync(
        fontDebugLog,
        "[" +
          new Date().toISOString() +
          "] [LAUNCH] headless arg removed, using headless:new\n",
      );
    } catch (_) {}

    return puppeteer.launch({
      args: finalArgs,
      defaultViewport: chromium.defaultViewport,
      executablePath,
      headless: "new", // full headless — has font renderer
      ignoreHTTPSErrors: true,
    });
  } else {
    const puppeteer = require("puppeteer");
    return puppeteer.launch({
      headless: "new",
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
  }
}

// ============================================
// POST /generate-excel-report - Generate grouped Excel report
// ============================================
router.post("/generate-excel-report", verifyToken, async (req, res) => {
  try {
    const {
      payrollClass,
      reportType = "bank", // 'bank', 'analysis', 'remittance', 'summary'
      specificType = null,
      allClasses = false,
      ubaUpload = false,
    } = req.body;

    if (!payrollClass && !allClasses) {
      return res.status(400).json({
        success: false,
        message: "Payroll class is required",
      });
    }

    // Get payroll class description for display
    let classDescription = payrollClass;
    if (payrollClass) {
      const [classInfo] = await pool.query(
        "SELECT classname FROM py_payrollclass WHERE classcode = ?",
        [payrollClass],
      );
      if (classInfo.length > 0) {
        classDescription = classInfo[0].classname;
      }
    }

    if (allClasses) classDescription = "ALL CLASSES";

    const workStation = req.user_fullname || req.user_email || req.user_id;
    const company = await companySettings.getProfile();
    const period = await getPayrollPeriod();

    // UBA bank upload: a data sheet for the bank, whatever report is chosen
    if (ubaUpload) {
      const { workbook, count } = buildUbaWorkbook(
        await getReportRows({ payrollClass, allClasses }),
        period,
        company.name,
      );
      if (!count) {
        return res.status(404).json({
          success: false,
          message: "Nobody to pay by bank: no one-off amounts above zero outside CASH.",
        });
      }
      exportFilename.setDownloadHeaders(
        res,
        await exportFilename.forRequest(req, {
          report: "oneoff_uba_upload",
          payrollClass: classDescription,
          period: { year: period.year, month: period.month },
          ext: "xlsx",
        }),
      );
      await workbook.xlsx.write(res);
      res.end();
      return;
    }

    // Handle summary report differently
    if (reportType === "summary") {
      const workbook = new ExcelJS.Workbook();
      workbook.creator = company.name;
      workbook.created = new Date();

      await generateSummaryExcel(workbook, payrollClass, classDescription, allClasses);

      exportFilename.setDownloadHeaders(
        res,
        await exportFilename.forRequest(req, {
          report: "oneoff_summary",
          payrollClass: classDescription,
          period: { year: period.year, month: period.month },
          ext: "xlsx",
        }),
      );
      await workbook.xlsx.write(res);
      res.end();
      return;
    }

    // One row per employee and type, from this class or every class
    const reportData = (await getReportRows({ payrollClass, allClasses, specificType })).map((r) => ({
      ...r,
      work_station: workStation,
      rec_count: 0,
    }));

    // ✅ Fetch specificType description for remittance label
    let specificTypeLabel = null;
    if (specificType && reportType === "remittance") {
      const [typeInfo] = await pool.query(
        `SELECT COALESCE(et.elmdesc, ot.one_type, ?) as description
         FROM (SELECT ? AS dummy) d
         LEFT JOIN py_oneofftype ot ON ot.one_type = ?
         LEFT JOIN py_elementtype et ON et.PaymentType = ?
         LIMIT 1`,
        [specificType, specificType, specificType, specificType],
      );
      const desc = typeInfo[0]?.description;
      specificTypeLabel =
        desc && desc !== specificType
          ? `${specificType} - ${desc}`
          : specificType;
    }

    // Generate Excel
    const workbook = new ExcelJS.Workbook();
    workbook.creator = company.name;
    workbook.created = new Date();

    if (reportType === "bank") {
      await generateBankGroupedExcel(
        workbook,
        reportData,
        classDescription,
      );
    } else if (reportType === "analysis") {
      await generateAnalysisGroupedExcel(
        workbook,
        reportData,
        classDescription,
      );
    } else if (reportType === "remittance") {
      await generateRemittanceExcel(
        workbook,
        reportData,
        classDescription,
        specificTypeLabel,
      );
    }

    exportFilename.setDownloadHeaders(
      res,
      await exportFilename.forRequest(req, {
        report: `oneoff_${reportType}`,
        payrollClass: classDescription,
        filters: { Type: specificType },
        period: { year: period.year, month: period.month },
        ext: "xlsx",
      }),
    );
    await workbook.xlsx.write(res);
    res.end();
  } catch (err) {
    console.error("❌ Error generating Excel report:", err.message);
    res.status(500).json({
      success: false,
      message: "Failed to generate report",
      error: err.message,
    });
  }
});

// ============================================
// POST /generate-pdf-report - Generate grouped PDF report using HTML
// ============================================
router.post("/generate-pdf-report", verifyToken, async (req, res) => {
  try {
    const workStation = req.user_fullname || req.user_email || req.user_id;
    const { reportType = "bank", payrollClass, specificType = null, allClasses = false } = req.body;

    // Get payroll period from py_stdrate
    const period = await getPayrollPeriod();

    // Get payroll class description
    let classDescription = "OFFICERS";
    if (payrollClass) {
      const [classInfo] = await pool.query(
        "SELECT classname FROM py_payrollclass WHERE classcode = ?",
        [payrollClass],
      );
      if (classInfo.length > 0) {
        classDescription = classInfo[0].classname;
      }
    }

    if (allClasses) classDescription = "ALL CLASSES";

    // Handle summary report
    if (reportType === "summary") {
      const _isProdS =
        process.env.NODE_ENV === "production" || process.platform === "linux";
      const html = await generateSummaryPDFHTML(
        payrollClass,
        classDescription,
        period,
        _isProdS,
        allClasses,
      );

      // Shared Chromium, through the app-wide PDF gate (lib/pdfGate.js)
      let pdfBuffer;
      try {
        pdfBuffer = await chromiumPdfGenerator.withPage(
          async (page) => {
            const _waitS = _isProdS ? "networkidle0" : "domcontentloaded";
            await page.setContent(html, { waitUntil: _waitS, timeout: 60000 });
            await new Promise((r) => setTimeout(r, 800));
            return page.pdf({
              format: "A4",
              landscape: true,
              printBackground: true,
              timeout: 60000,
              margin: { top: "10mm", right: "10mm", bottom: "10mm", left: "10mm" },
            });
          },
          { timeout: 120000 },
        );
      } catch (err) {
        console.error("❌ One-off summary PDF failed:", err.message);
        return res.status(500).json({
          success: false,
          message: "PDF generation failed. Please try again.",
        });
      }

      exportFilename.setDownloadHeaders(
        res,
        await exportFilename.forRequest(req, {
          report: "oneoff_summary",
          payrollClass: classDescription,
          period: { year: period.year, month: period.month },
          ext: "pdf",
        }),
      );
      res.send(pdfBuffer);
      return;
    }

    const reportData = await getReportRows({ payrollClass, allClasses, specificType });

    if (reportData.length === 0) {
      return res.status(404).json({
        success: false,
        message: "No data found. Please generate report data first.",
      });
    }

    // ✅ Fetch specificType description for remittance label
    let specificTypeLabel = null;
    if (specificType && reportType === "remittance") {
      const [typeInfo] = await pool.query(
        `SELECT COALESCE(et.elmdesc, ot.one_type, ?) as description
         FROM (SELECT ? AS dummy) d
         LEFT JOIN py_oneofftype ot ON ot.one_type = ?
         LEFT JOIN py_elementtype et ON et.PaymentType = ?
         LIMIT 1`,
        [specificType, specificType, specificType, specificType],
      );
      const desc = typeInfo[0]?.description;
      specificTypeLabel =
        desc && desc !== specificType
          ? `${specificType} - ${desc}`
          : specificType;
    }

    // Group data based on report type
    let groups = [];
    if (reportType === "bank") {
      const groupMap = {};
      reportData.forEach((row) => {
        const key = `${row.bankname.toUpperCase()}|${row.bankbranch.toUpperCase()}`;
        if (!groupMap[key]) {
          groupMap[key] = {
            bankname: row.bankname,
            bankbranch: row.bankbranch,
            records: [],
          };
        }
        groupMap[key].records.push(row);
      });

      groups = Object.values(groupMap).map((group) => {
        const employeeMap = {};
        group.records.forEach((record) => {
          if (!employeeMap[record.empno]) {
            employeeMap[record.empno] = {
              empno: record.empno,
              surname: record.surname,
              othername: record.othername,
              title: record.title,
              acctno: record.acctno,
              net: 0,
            };
          }
          employeeMap[record.empno].net += parseFloat(record.net);
        });
        const aggregatedRecords = Object.values(employeeMap);
        return {
          type: "bank",
          bankname: group.bankname,
          bankbranch: group.bankbranch,
          records: aggregatedRecords,
          total: aggregatedRecords.reduce((sum, r) => sum + r.net, 0),
        };
      });
    } else if (reportType === "analysis") {
      const groupMap = {};
      reportData.forEach((row) => {
        if (!groupMap[row.one_type]) {
          groupMap[row.one_type] = {
            one_type: row.one_type,
            one_desc: row.one_desc,
            records: [],
          };
        }
        groupMap[row.one_type].records.push(row);
      });
      groups = Object.values(groupMap).map((group) => ({
        type: "analysis",
        one_type: group.one_type,
        one_desc: group.one_desc,
        records: group.records,
        total: group.records.reduce((sum, r) => sum + parseFloat(r.net), 0),
      }));
    } else if (reportType === "remittance") {
      // Group by bank-branch, then aggregate net per employee within each group
      const bankGroupMap = {};
      reportData.forEach((record) => {
        const key = `${(record.bankname || "").toUpperCase()}|${(record.bankbranch || "").toUpperCase()}`;
        if (!bankGroupMap[key]) {
          bankGroupMap[key] = {
            bankname: record.bankname || "CASH",
            bankbranch: record.bankbranch || "",
            employeeMap: {},
          };
        }
        const emp = bankGroupMap[key].employeeMap;
        if (!emp[record.empno]) {
          emp[record.empno] = {
            empno: record.empno,
            surname: record.surname,
            othername: record.othername,
            title: record.title,
            acctno: record.acctno,
            net: 0,
          };
        }
        emp[record.empno].net += parseFloat(record.net);
      });
      groups = Object.values(bankGroupMap).map((group) => {
        const records = Object.values(group.employeeMap);
        return {
          type: "remittance",
          bankname: group.bankname,
          bankbranch: group.bankbranch,
          records,
          total: records.reduce((sum, r) => sum + r.net, 0),
        };
      });
    }

    const _isProd =
      process.env.NODE_ENV === "production" || process.platform === "linux";
    const html = generatePDFHTML(
      groups,
      reportType,
      classDescription,
      period,
      specificTypeLabel,
      _isProd,
      await companySettings.getProfile(),
    );

    // Shared Chromium, through the app-wide PDF gate (lib/pdfGate.js)
    const pdfBuffer = await chromiumPdfGenerator.withPage(
      async (page) => {
        const _wait2 = _isProd ? "networkidle0" : "domcontentloaded";
        await page.setContent(html, { waitUntil: _wait2, timeout: 60000 });
        await new Promise((r) => setTimeout(r, 800));
        return page.pdf({
          format: "A4",
          landscape: false,
          printBackground: true,
          timeout: 60000,
          margin: { top: "10mm", right: "10mm", bottom: "10mm", left: "10mm" },
        });
      },
      { timeout: 120000 },
    );

    exportFilename.setDownloadHeaders(
      res,
      await exportFilename.forRequest(req, {
        report: `oneoff_${reportType}`,
        payrollClass: classDescription,
        filters: { Type: specificType },
        period: { year: period.year, month: period.month },
        ext: "pdf",
      }),
    );
    res.send(pdfBuffer);
  } catch (err) {
    console.error("❌ Error generating PDF report:", err.message);
    res.status(500).json({
      success: false,
      message: "Failed to generate PDF",
      error: err.message,
    });
  }
});

// ============================================
// Helper: Generate Bank Grouped Excel (AGGREGATED PER EMPLOYEE)
// ============================================
async function generateBankGroupedExcel(
  workbook,
  data,
  classDescription,
) {
  const groups = {};

  data.forEach((row) => {
    const key = `${row.bankname.toUpperCase()}|${row.bankbranch.toUpperCase()}`;
    if (!groups[key]) {
      groups[key] = {
        bankname: row.bankname,
        bankbranch: row.bankbranch,
        cbn_bank: row.cbn_bank,
        cbn_branch: row.cbn_branch,
        records: [],
      };
    }
    groups[key].records.push(row);
  });

  const sheetNames = new Map();
  const company = await companySettings.getProfile();

  Object.values(groups).forEach((group) => {
    const employeeMap = {};
    group.records.forEach((record) => {
      if (!employeeMap[record.empno]) {
        employeeMap[record.empno] = {
          empno: record.empno,
          surname: record.surname,
          othername: record.othername,
          title: record.title,
          acctno: record.acctno,
          net: 0,
        };
      }
      employeeMap[record.empno].net += parseFloat(record.net);
    });

    const aggregatedRecords = Object.values(employeeMap);

    const cleanBankName = group.bankname.trim().toUpperCase();
    const cleanBranchName = group.bankbranch.trim().toUpperCase();

    let sheetName = `${cleanBankName}-${cleanBranchName}`
      .replace(/[\\\/\?\*\[\]]/g, "")
      .substring(0, 31);

    let finalSheetName = sheetName;
    let counter = 2;
    while (sheetNames.has(finalSheetName)) {
      const suffix = `-${counter}`;
      finalSheetName = sheetName.substring(0, 31 - suffix.length) + suffix;
      counter++;
    }
    sheetNames.set(finalSheetName, true);

    const worksheet = workbook.addWorksheet(finalSheetName);

    worksheet.mergeCells("A1:F1");
    worksheet.getCell("A1").value = company.name;
    worksheet.getCell("A1").font = { bold: true, size: 14 };
    worksheet.getCell("A1").alignment = { horizontal: "center" };

    worksheet.mergeCells("A2:F2");
    worksheet.getCell("A2").value =
      `PAYMENTS BY BANK - DETAILED (ONE-OFF) - Payroll Class: ${classDescription}`;
    worksheet.getCell("A2").font = { bold: true, size: 12 };
    worksheet.getCell("A2").alignment = { horizontal: "center" };

    const totalAmount = aggregatedRecords.reduce((sum, r) => sum + r.net, 0);
    const employeeCount = aggregatedRecords.length;

    worksheet.mergeCells("A3:F3");
    worksheet.getCell("A3").value =
      `Bank: ${group.bankname} | Branch: ${group.bankbranch} | Employees: ${employeeCount} | Total: ₦${totalAmount.toLocaleString("en-NG", { minimumFractionDigits: 2 })}`;
    worksheet.getCell("A3").font = { bold: true, size: 11 };
    worksheet.getCell("A3").fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FFE0E0E0" },
    };

    const headers = [
      "S/N",
      "Svc No.",
      "Full Name",
      "Rank",
      "Net Payment",
      "Account Number",
    ];

    const headerRow = worksheet.getRow(5);
    headerRow.values = headers;
    headerRow.height = 20;

    headers.forEach((header, index) => {
      const cell = headerRow.getCell(index + 1);

      cell.font = { bold: true, color: { argb: "FFFFFFFF" } };

      cell.fill = {
        type: "pattern",
        pattern: "solid",
        fgColor: { argb: "FF0B2F6B" }, // darker blue
      };

      cell.alignment = {
        horizontal: "center",
        vertical: "middle",
      };
    });

    worksheet.views = [{ state: "frozen", xSplit: 0, ySplit: 5 }];
    worksheet.columns = [
      { key: "sn", width: 8 },
      { key: "empno", width: 15 },
      { key: "name", width: 35 },
      { key: "rank", width: 12 },
      { key: "net", width: 18 },
      { key: "acctno", width: 18 },
    ];

    let sn = 1;
    aggregatedRecords.forEach((record) => {
      const row = worksheet.addRow({
        sn: sn++,
        empno: record.empno,
        name: `${record.surname} ${record.othername}`,
        rank: record.title,
        net: record.net,
        acctno: record.acctno,
      });
      row.getCell(5).numFmt = "₦#,##0.00";
    });
  });
}

// ============================================
// Helper: Generate Analysis Grouped Excel (by Payment Type)
// ============================================
async function generateAnalysisGroupedExcel(workbook, data, classDescription) {
  const groups = {};

  data.forEach((row) => {
    if (!groups[row.one_type]) {
      groups[row.one_type] = {
        one_type: row.one_type,
        one_desc: row.one_desc,
        records: [],
      };
    }
    groups[row.one_type].records.push(row);
  });

  const company = await companySettings.getProfile();

  Object.values(groups).forEach((group) => {
    const sheetName = `${group.one_type} - ${group.one_desc || ""}`.substring(
      0,
      31,
    );
    const worksheet = workbook.addWorksheet(sheetName);
    const totalAmount = group.records.reduce(
      (sum, r) => sum + parseFloat(r.net),
      0,
    );

    worksheet.mergeCells("A1:D1");
    worksheet.getCell("A1").value = company.name;
    worksheet.getCell("A1").font = { bold: true, size: 14 };
    worksheet.getCell("A1").alignment = { horizontal: "center" };

    worksheet.mergeCells("A2:D2");
    worksheet.getCell("A2").value =
      `ANALYSIS OF EARNINGS & DEDUCTIONS (ONE-OFF) - Payroll Class: ${classDescription}`;
    worksheet.getCell("A2").font = { bold: true, size: 12 };
    worksheet.getCell("A2").alignment = { horizontal: "center" };

    worksheet.mergeCells("A3:D3");
    worksheet.getCell("A3").value =
      `${group.one_type} - ${group.one_desc || "N/A"} | ${group.records.length} Personnel | Total: ₦${totalAmount.toLocaleString("en-NG", { minimumFractionDigits: 2 })}`;
    worksheet.getCell("A3").font = { bold: true, size: 11 };
    worksheet.getCell("A3").fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FFE0E0E0" },
    };

    const headers = ["Service No.", "Full Name", "Rank", "Amount"];

    const headerRow = worksheet.getRow(5);
    headerRow.values = headers;
    headerRow.height = 20;

    headers.forEach((header, index) => {
      const cell = headerRow.getCell(index + 1);

      cell.font = { bold: true, color: { argb: "FFFFFFFF" } };

      cell.fill = {
        type: "pattern",
        pattern: "solid",
        fgColor: { argb: "FF0B2F6B" }, // darker blue
      };

      cell.alignment = {
        horizontal: "center",
        vertical: "middle",
      };
    });

    worksheet.views = [{ state: "frozen", xSplit: 0, ySplit: 5 }];
    worksheet.columns = [
      { key: "empno", width: 15 },
      { key: "name", width: 35 },
      { key: "rank", width: 12 },
      { key: "amount", width: 18 },
    ];

    group.records.forEach((record) => {
      const row = worksheet.addRow({
        empno: record.empno,
        name: `${record.surname} ${record.othername}`,
        rank: record.title,
        amount: parseFloat(record.net),
      });
      row.getCell(4).numFmt = "₦#,##0.00";
    });
  });
}

// ============================================
// Helper: Generate Remittance Excel (grouped by bank-branch)
// ============================================
async function generateRemittanceExcel(
  workbook,
  data,
  classDescription,
  specificTypeLabel = null,
) {
  // Group by bank-branch, aggregate net per employee within each group
  const bankGroupMap = {};
  data.forEach((record) => {
    const key = `${(record.bankname || "").toUpperCase()}|${(record.bankbranch || "").toUpperCase()}`;
    if (!bankGroupMap[key]) {
      bankGroupMap[key] = {
        bankname: record.bankname || "CASH",
        bankbranch: record.bankbranch || "",
        employeeMap: {},
      };
    }
    const emp = bankGroupMap[key].employeeMap;
    if (!emp[record.empno]) {
      emp[record.empno] = {
        empno: record.empno,
        surname: record.surname,
        othername: record.othername,
        title: record.title,
        acctno: record.acctno,
        net: 0,
      };
    }
    emp[record.empno].net += parseFloat(record.net);
  });

  const sheetNames = new Map();
  const company = await companySettings.getProfile();

  Object.values(bankGroupMap).forEach((group) => {
    const aggregatedData = Object.values(group.employeeMap);
    const totalAmount = aggregatedData.reduce((sum, r) => sum + r.net, 0);

    const cleanBankName = group.bankname.trim().toUpperCase();
    const cleanBranchName = group.bankbranch.trim().toUpperCase();
    let sheetName = `${cleanBankName}-${cleanBranchName}`
      .replace(/[\\/\?\*\[\]]/g, "")
      .substring(0, 31);
    let finalSheetName = sheetName;
    let counter = 2;
    while (sheetNames.has(finalSheetName)) {
      const suffix = `-${counter}`;
      finalSheetName = sheetName.substring(0, 31 - suffix.length) + suffix;
      counter++;
    }
    sheetNames.set(finalSheetName, true);

    const worksheet = workbook.addWorksheet(finalSheetName);

    worksheet.mergeCells("A1:E1");
    worksheet.getCell("A1").value = company.name;
    worksheet.getCell("A1").font = { bold: true, size: 14 };
    worksheet.getCell("A1").alignment = { horizontal: "center" };

    worksheet.mergeCells("A2:E2");
    worksheet.getCell("A2").value =
      `REMITTANCE ADVICE (ONE-OFF) - Payroll Class: ${classDescription}`;
    worksheet.getCell("A2").font = { bold: true, size: 12 };
    worksheet.getCell("A2").alignment = { horizontal: "center" };

    worksheet.mergeCells("A3:E3");
    worksheet.getCell("A3").value =
      `${group.bankname} (${group.bankbranch}) - ${aggregatedData.length} Personnel | Total: ₦${totalAmount.toLocaleString("en-NG", { minimumFractionDigits: 2 })}`;
    worksheet.getCell("A3").font = { bold: true };
    worksheet.getCell("A3").fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FFE0E0E0" },
    };

    // ✅ Row 4: Payment type filter (only when a specific type was selected)
    if (specificTypeLabel) {
      worksheet.mergeCells("A4:E4");
      worksheet.getCell("A4").value = `Payment Type: ${specificTypeLabel}`;
      worksheet.getCell("A4").font = {
        bold: true,
        size: 10,
        color: { argb: "FF0B2F6B" },
      };
      worksheet.getCell("A4").alignment = { horizontal: "center" };
    }

    const headers = [
      "Svc No.",
      "Full Name",
      "Rank",
      "Net Payment",
      "Account Number",
    ];
    const headerRowNum = specificTypeLabel ? 6 : 5;
    const headerRow = worksheet.getRow(headerRowNum);
    headerRow.values = headers;
    headerRow.height = 20;

    headers.forEach((header, index) => {
      const cell = headerRow.getCell(index + 1);
      cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
      cell.fill = {
        type: "pattern",
        pattern: "solid",
        fgColor: { argb: "FF0B2F6B" },
      };
      cell.alignment = { horizontal: "center", vertical: "middle" };
    });

    worksheet.views = [{ state: "frozen", xSplit: 0, ySplit: headerRowNum }];
    worksheet.columns = [
      { key: "empno", width: 15 },
      { key: "name", width: 35 },
      { key: "rank", width: 12 },
      { key: "net", width: 18 },
      { key: "acctno", width: 20 },
    ];

    aggregatedData.forEach((record) => {
      const row = worksheet.addRow({
        empno: record.empno,
        name: `${record.surname} ${record.othername}`,
        rank: record.title,
        net: record.net,
        acctno: record.acctno,
      });
      row.getCell(4).numFmt = "₦#,##0.00";
    });
  });
}

// ============================================
// Helper: Generate Summary Excel
// ============================================
async function generateSummaryExcel(workbook, payrollClass, classDescription, allClasses = false) {
  const summaryData = await getSummaryRows(payrollClass, allClasses);
  const company = await companySettings.getProfile();

  const worksheet = workbook.addWorksheet("Summary");

  worksheet.mergeCells("A1:D1");
  worksheet.getCell("A1").value = company.name;
  worksheet.getCell("A1").font = { bold: true, size: 14 };
  worksheet.getCell("A1").alignment = { horizontal: "center" };

  worksheet.mergeCells("A2:D2");
  worksheet.getCell("A2").value = "ONE-OFF PAYMENTS SUMMARY";
  worksheet.getCell("A2").font = { bold: true, size: 12 };
  worksheet.getCell("A2").alignment = { horizontal: "center" };

  worksheet.mergeCells("A3:D3");
  worksheet.getCell("A3").value = `Payroll Class: ${classDescription}`;
  worksheet.getCell("A3").font = { bold: true, size: 11 };
  worksheet.getCell("A3").fill = {
    type: "pattern",
    pattern: "solid",
    fgColor: { argb: "FFE0E0E0" },
  };

  const headers = ["Payment Type", "Description", "Employees", "Total Amount"];

  const headerRow = worksheet.getRow(5);
  headerRow.values = headers;
  headerRow.height = 20;

  headers.forEach((header, index) => {
    const cell = headerRow.getCell(index + 1);

    cell.font = { bold: true, color: { argb: "FFFFFFFF" } };

    cell.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FF0B2F6B" }, // darker blue
    };

    cell.alignment = {
      horizontal: "center",
      vertical: "middle",
    };
  });

  worksheet.views = [{ state: "frozen", xSplit: 0, ySplit: 5 }];
  worksheet.columns = [
    { key: "type", width: 15 },
    { key: "desc", width: 40 },
    { key: "count", width: 15 },
    { key: "amount", width: 20 },
  ];

  let grandTotal = 0;
  summaryData.forEach((record) => {
    const row = worksheet.addRow({
      type: record.payment_type,
      desc: record.description,
      count: record.employee_count,
      amount: parseFloat(record.total_amount),
    });
    row.getCell(4).numFmt = "₦#,##0.00";
    grandTotal += parseFloat(record.total_amount);
  });

  const totalRow = worksheet.addRow({
    type: "",
    desc: "GRAND TOTAL",
    count: "",
    amount: grandTotal,
  });

  totalRow.font = { bold: true };
  totalRow.getCell(4).numFmt = "₦#,##0.00";

  [1, 2, 3, 4].forEach((col) => {
    const cell = totalRow.getCell(col);

    cell.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FFF4B400" }, // darker yellow
    };
  });
}

// ============================================
// Helper: Load logo as base64
// ============================================
function getLogoDataUrl(company) {
  if (company && company.logo) return company.logo;
  return "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
}

// Company name/address text for the HTML headers
function escapeHtml(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// ============================================
// Helper: Generate PDF HTML Template
// ============================================
function generatePDFHTML(
  groups,
  reportType,
  classDescription,
  period,
  specificTypeLabel = null,
  isProduction = false,
  company = null,
) {
  const now = new Date();
  const formatDate = (date) =>
    new Date(date).toLocaleDateString("en-GB", {
      day: "numeric",
      month: "long",
      year: "numeric",
    });
  const formatTime = (date) =>
    new Date(date).toLocaleTimeString("en-GB", {
      hour: "2-digit",
      minute: "2-digit",
    });

  company = company || companySettings.getProfileSync();
  const logoDataUrl = getLogoDataUrl(company);

  let contentHTML = "";

  groups.forEach((group, index) => {
    const pageBreakClass = index === 0 ? "" : "page-break";

    if (reportType === "bank") {
      contentHTML += `
        <div class="bank-group${pageBreakClass ? " " + pageBreakClass : ""}">
          <div class="bank-header">
            ${group.bankname} (${group.bankbranch}) - ${group.records.length} Personnel | Total: ₦${group.total.toLocaleString("en-NG", { minimumFractionDigits: 2 })}
          </div>
          <table class="details">
            <thead>
              <tr>
                <th style="width: 15%;">Svc. No.</th>
                <th style="width: 35%;">Full Name</th>
                <th style="width: 15%;">Rank</th>
                <th class="amount" style="width: 20%;">Net Payment</th>
                <th style="width: 20%;">Account Number</th>
              </tr>
            </thead>
            <tbody>
              ${group.records
                .map(
                  (record) => `
                <tr>
                  <td class="emp-id">${record.empno}</td>
                  <td>${record.surname} ${record.othername}</td>
                  <td>${record.title}</td>
                  <td class="amount">₦${record.net.toLocaleString("en-NG", { minimumFractionDigits: 2 })}</td>
                  <td class="account-no">${record.acctno || ""}</td>
                </tr>
              `,
                )
                .join("")}
            </tbody>
          </table>
        </div>
      `;
    } else if (reportType === "analysis") {
      contentHTML += `
        <div class="bank-group${pageBreakClass ? " " + pageBreakClass : ""}">
          <div class="bank-header">
            ${group.one_type} - ${group.one_desc || "N/A"} | ${group.records.length} Personnel | Total: ₦${group.total.toLocaleString("en-NG", { minimumFractionDigits: 2 })}
          </div>
          <table class="details">
            <thead>
              <tr>
                <th style="width: 15%;">Service No.</th>
                <th style="width: 40%;">Full Name</th>
                <th style="width: 15%;">Rank</th>
                <th class="amount" style="width: 30%;">Amount</th>
              </tr>
            </thead>
            <tbody>
              ${group.records
                .map(
                  (record) => `
                <tr>
                  <td class="emp-id">${record.empno}</td>
                  <td>${record.surname} ${record.othername}</td>
                  <td>${record.title}</td>
                  <td class="amount">₦${parseFloat(record.net).toLocaleString("en-NG", { minimumFractionDigits: 2 })}</td>
                </tr>
              `,
                )
                .join("")}
            </tbody>
          </table>
        </div>
      `;
    } else if (reportType === "remittance") {
      contentHTML += `
        <div class="bank-group${pageBreakClass ? " " + pageBreakClass : ""}">
          <div class="bank-header">
            ${group.bankname} (${group.bankbranch}) - ${group.records.length} Personnel | Total: ₦${group.total.toLocaleString("en-NG", { minimumFractionDigits: 2 })}
          </div>
          ${specificTypeLabel ? `<div class="type-label">Payment Type: ${specificTypeLabel}</div>` : ""}
          <table class="details">
            <thead>
              <tr>
                <th style="width: 15%;">Svc. No.</th>
                <th style="width: 35%;">Full Name</th>
                <th style="width: 15%;">Rank</th>
                <th class="amount" style="width: 20%;">Net Payment</th>
                <th style="width: 15%;">Account Number</th>
              </tr>
            </thead>
            <tbody>
              ${group.records
                .map(
                  (record) => `
                <tr>
                  <td class="emp-id">${record.empno}</td>
                  <td>${record.surname} ${record.othername}</td>
                  <td>${record.title}</td>
                  <td class="amount">₦${record.net.toLocaleString("en-NG", { minimumFractionDigits: 2 })}</td>
                  <td class="account-no">${record.acctno || ""}</td>
                </tr>
              `,
                )
                .join("")}
            </tbody>
          </table>
        </div>
      `;
    }
  });

  return `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="UTF-8">
      ${
        isProduction
          ? `<link rel="preconnect" href="https://fonts.googleapis.com">
      <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
      <link href="https://fonts.googleapis.com/css2?family=Libre+Baskerville:wght@400;700&family=Source+Sans+3:wght@400;600;700&family=Source+Code+Pro:wght@400;600;700&display=swap" rel="stylesheet">`
          : ""
      }

      <style>
        @page { size: A4 portrait; margin: 10mm; background-color: #f8fbff; }
        body { font-family: ${isProduction ? "'Source Sans 3', Helvetica, Arial" : "Helvetica, Arial"}, sans-serif; font-size: 9pt; margin: 0; padding: 0; }

        body::before {
          content: "";
          position: fixed;
          top: 0; left: 0; width: 100%; height: 100%;
          background-image: url('${logoDataUrl}');
          background-size: auto 100%;
          background-repeat: no-repeat;
          background-position: center center;
          opacity: 0.02;
          z-index: -1;
          pointer-events: none;
        }

        .header-wrapper {
          display: flex; align-items: flex-start;
          margin-bottom: 5px; border-bottom: 2px solid #1a1a1a; padding-bottom: 3px;
        }
        .className { flex-shrink: 0; margin-right: 20px; align-self: center; font-size: 9pt; }
        .header { flex-grow: 1; text-align: center; }
        .header h1 {
          font-size: 13pt; font-weight: bold; margin: 0 0 2px 0;
          letter-spacing: 1.5px; color: #1e40af;
          font-family: ${isProduction ? "'Libre Baskerville', Georgia" : "Georgia"}, serif;
        }
        .header h2 {
          font-size: 10pt; font-weight: normal; margin: 2px 0 0 0;
          color: #4a4a4a; font-family: ${isProduction ? "'Libre Baskerville', Georgia" : "Georgia"}, serif;
        }
        .header-info {
          display: flex; justify-content: space-between; align-items: center;
          margin: 5px 0 10px 0; font-size: 9pt;
        }
        .bank-group { margin-bottom: 15px; page-break-inside: auto; }
        .bank-group:first-of-type { page-break-before: avoid; }
        .bank-group.page-break { page-break-before: always; }
        .bank-header {
          padding: 10px; color: #1e40af; font-weight: bold; font-size: 11pt;
          text-align: center; border-bottom: .5px solid #e0e0e0;
          page-break-after: avoid; page-break-before: avoid;
        }
        .type-label {
          padding: 5px 10px; font-size: 9pt; font-weight: bold;
          color: #0b2f6b; text-align: center;
          background-color: #f0f4ff; border-bottom: 0.5px solid #c7d4f0;
        }
        table.details { width: 100%; border-collapse: collapse; margin: 10px 0; page-break-before: avoid; }
        table.details th {
          padding: 7px; color: #1e40af; text-align: left; font-size: 8.5pt;
          font-weight: 600; border-bottom: solid 1px #1e40af;
          background-color: rgba(30, 64, 175, 0.05);
        }
        table.details td { padding: 5px 6px; border-bottom: 1px solid #e0e0e0; font-size: 8.5pt; }
        table.details tbody tr:hover { background-color: rgba(30, 64, 175, 0.02); }
        .emp-id     { font-family: ${isProduction ? "'Source Code Pro', 'Courier New'" : "'Courier New'"}, monospace; font-weight: 600; }
        .amount     { font-family: ${isProduction ? "'Source Code Pro', 'Courier New'" : "'Courier New'"}, monospace; font-weight: 600; text-align: right; }
        .account-no { font-family: ${isProduction ? "'Source Code Pro', 'Courier New'" : "'Courier New'"}, monospace; font-weight: 600; }
        .footer     { margin-top: 20px; padding-top: 5px; border-top: 0.5px solid #1a1a1a; text-align: center; font-size: 8pt; color: #64748b; }

        @media print {
          body { print-color-adjust: exact; -webkit-print-color-adjust: exact; }
          body::before {
            content: "";
            position: fixed; top: 0; left: 0; width: 100%; height: 100%;
            background-image: url('${logoDataUrl}');
            background-size: auto 100%; background-repeat: no-repeat;
            background-position: center center; opacity: 0.02;
            z-index: -1; pointer-events: none;
          }
        }
      </style>
    </head>
    <body>
      <div class="header-wrapper">
        <div class="className">${classDescription}</div>
        <div class="header">
          <h1>${escapeHtml(company.name)}</h1>
          <h2>${escapeHtml(company.address)}</h2>
        </div>
      </div>

      <div class="header-info">
        <div class="left">
          ${reportType === "bank" ? "SALARY CREDIT VOUCHER LISTING (ONE-OFF)" : reportType === "analysis" ? "ANALYSIS OF EARNINGS & DEDUCTIONS (ONE-OFF)" : "REMITTANCE ADVICE (ONE-OFF)"}
        </div>
        <div class="center">
          <span>PRODUCED ON</span>
          <strong>${formatDate(now)}</strong>
          <span>AT</span>
          <strong>${formatTime(now)}</strong>
        </div>
        <div class="period-info">
          FOR PERIOD: ${period.label}
        </div>
      </div>

      ${contentHTML}

      <div class="footer">
        <p>All rights reserved &#xA9; Hicad Systems Limited.</p>
      </div>
    </body>
    </html>
  `;
}

// ============================================
// Helper: Generate Summary PDF HTML
// ============================================
async function generateSummaryPDFHTML(
  payrollClass,
  classDescription,
  period,
  isProduction = false,
  allClasses = false,
) {
  const summaryData = await getSummaryRows(payrollClass, allClasses);

  const grandTotal = summaryData.reduce(
    (sum, r) => sum + parseFloat(r.total_amount),
    0,
  );
  const now = new Date();
  const company = await companySettings.getProfile();
  const logoDataUrl = getLogoDataUrl(company);

  return `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="UTF-8">
      ${
        isProduction
          ? `<link rel="preconnect" href="https://fonts.googleapis.com">
      <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
      <link href="https://fonts.googleapis.com/css2?family=Libre+Baskerville:wght@400;700&family=Source+Sans+3:wght@400;600;700&family=Source+Code+Pro:wght@400;600;700&display=swap" rel="stylesheet">`
          : ""
      }

      <style>
        @page { size: A4 portrait; margin: 10mm; background-color: #f8fbff; }
        body { font-family: ${isProduction ? "'Source Sans 3', Helvetica, Arial" : "Helvetica, Arial"}, sans-serif; font-size: 9pt; margin: 0; padding: 0; }

        body::before {
          content: "";
          position: fixed; top: 0; left: 0; width: 100%; height: 100%;
          background-image: url('${logoDataUrl}');
          background-size: auto 100%; background-repeat: no-repeat;
          background-position: center center; opacity: 0.02;
          z-index: -1; pointer-events: none;
        }

        .header-wrapper {
          display: flex; align-items: flex-start;
          margin-bottom: 8px; border-bottom: 2px solid #1a1a1a; padding-bottom: 5px;
        }
        .className { flex-shrink: 0; margin-right: 20px; align-self: center; font-size: 9pt; }
        .header { flex-grow: 1; text-align: center; }
        .header h1 {
          font-size: 13pt; font-weight: bold; margin: 0 0 2px 0;
          letter-spacing: 1.5px; color: #1e40af;
          font-family: ${isProduction ? "'Libre Baskerville', Georgia" : "Georgia"}, serif;
        }
        .header h2 {
          font-size: 10pt; font-weight: normal; margin: 2px 0 0 0;
          color: #4a4a4a; font-family: ${isProduction ? "'Libre Baskerville', Georgia" : "Georgia"}, serif;
        }
        .header-info {
          display: flex; justify-content: space-between; align-items: center;
          margin: 10px 0 20px 0; font-size: 9pt;
        }
        table.summary { width: 100%; border-collapse: collapse; margin: 20px 0; }
        table.summary th {
          padding: 10px; color: #1e40af; text-align: left; font-size: 9pt;
          font-weight: 600; border-bottom: solid 2px #1e40af;
          background-color: rgba(30, 64, 175, 0.05);
        }
        table.summary td { padding: 8px; border-bottom: 1px solid #e0e0e0; font-size: 9pt; }
        .amount    { font-family: ${isProduction ? "'Source Code Pro', 'Courier New'" : "'Courier New'"}, monospace; font-weight: 600; text-align: right; }
        .total-row { background-color: #ffffeb; font-weight: bold; }
        .footer    { margin-top: 20px; padding-top: 5px; border-top: 0.5px solid #1a1a1a; text-align: center; font-size: 8pt; color: #64748b; }
      </style>
    </head>
    <body>
      <div class="header-wrapper">
        <div class="className">${classDescription}</div>
        <div class="header">
          <h1>${escapeHtml(company.name)}</h1>
          <h2>${escapeHtml(company.address)}</h2>
        </div>
      </div>

      <div class="header-info">
        <div class="left">ONE-OFF PAYMENTS SUMMARY</div>
        <div class="center">
          <span>PRODUCED ON</span>
          <strong>${now.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" })}</strong>
          <span>AT</span>
          <strong>${now.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}</strong>
        </div>
        <div class="period-info">
          FOR PERIOD: ${period.label}
        </div>
      </div>

      <table class="summary">
        <thead>
          <tr>
            <th>Payment Type</th>
            <th>Description</th>
            <th style="text-align: center;">Employees</th>
            <th class="amount">Total Amount</th>
          </tr>
        </thead>
        <tbody>
          ${summaryData
            .map(
              (record) => `
            <tr>
              <td>${record.payment_type}</td>
              <td>${record.description}</td>
              <td style="text-align: center;">${record.employee_count}</td>
              <td class="amount">₦${parseFloat(record.total_amount).toLocaleString("en-NG", { minimumFractionDigits: 2 })}</td>
            </tr>
          `,
            )
            .join("")}
          <tr class="total-row">
            <td colspan="2">GRAND TOTAL</td>
            <td></td>
            <td class="amount">₦${grandTotal.toLocaleString("en-NG", { minimumFractionDigits: 2 })}</td>
          </tr>
        </tbody>
      </table>

      <div class="footer">
        <p>All rights reserved &#xA9; Hicad Systems Limited.</p>
      </div>
    </body>
    </html>
  `;
}

module.exports = router;
