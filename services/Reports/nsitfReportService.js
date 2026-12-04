// ============================================================================
// services/Reports/nsitfReportService.js
//   1. Same CROSS JOIN fix as NHF/reportServices — period resolved once via
//      _getPeriod(), scalar values used in query instead of cross join.
//
//   2. Batching loop removed — single query replaces COUNT + N paginated SELECTs.
//
//   3. NEW: accepts paymentCodes[] from frontend (same format as earnings
//      analysis elements). For each employee, aggregates amtthismth and
//      totpaidtodate from py_masterpayded for those specific codes.
//
//   4. With paymentCodes, the report lists everyone who had one of those
//      deductions in the month (driven from py_masterpayded, like the
//      Earnings & Deductions analysis). Staff without a PFA or RSA code on
//      file are kept and grouped under "NO PFA".
//
//   5. paymentCodes is optional — if not supplied, report shows employee
//      info only (net_pay from mastercum) without contribution columns, for
//      employees with BOTH pfacode AND nsitfcode populated.
// ============================================================================

const pool = require("../../config/db");

class NSITFReportService {
  async _getPeriod(year, month) {
    if (year && month) return { year: String(year), month: String(month) };
    const [rows] = await pool.query(
      `SELECT ord AS year, mth AS month FROM py_stdrate WHERE type = 'BT05' LIMIT 1`,
    );
    if (!rows || rows.length === 0)
      throw new Error("Current period (BT05) not found in py_stdrate");
    return { year: String(rows[0].year), month: String(rows[0].month) };
  }

  // ==========================================================================
  // NSITF REPORT
  //
  // filters.paymentCodes — string or array of payment type codes from frontend
  //   e.g. 'PR306' or ['PR306','PR310']
  //   These are the specific deduction codes whose amtthismth + totpaidtodate
  //   should appear on the report.
  //
  // With codes: everyone who had one of the deductions this month.
  // Without codes: only employees with BOTH he.pfacode and we.NSITFcode
  // populated are included.
  // ==========================================================================
  async getNSITFReport(filters = {}) {
    const { year, month, pfaCode, summaryOnly, paymentCodes } = filters;
    const isSummary =
      summaryOnly === true || summaryOnly === "1" || summaryOnly === "true";
    const period = await this._getPeriod(year, month);
    // Year used for the grade step, as Master File Update does: the year of
    // the month after the payroll period.
    const stepYear =
      Number(period.year) + (Number(period.month) === 12 ? 1 : 0) ||
      new Date().getFullYear();

    // Normalise paymentCodes to an array (frontend may send string or array)
    const codes = paymentCodes
      ? (Array.isArray(paymentCodes)
          ? paymentCodes
          : String(paymentCodes)
              .split(",")
              .map((s) => s.trim())
        ).filter(Boolean)
      : [];

    const hasCodes = codes.length > 0;

    // ── Who is on the report ─────────────────────────────────────────────────
    // With payment codes: everyone who had one of those deductions this
    // month — the same people the Earnings & Deductions analysis lists for
    // the code. The query starts from py_masterpayded (one row per employee,
    // amounts summed over the chosen codes) and joins the employee, net pay
    // and PFA details where they exist. Nobody is dropped for having no PFA
    // or RSA (NSITFcode) on file, no hr_employees row or no py_mastercum row.
    //
    // Without payment codes: employees with net pay this month who have both
    // a PFA code and an RSA code, as before.
    const fromClause = hasCodes
      ? `
         FROM (
           SELECT
             his_empno,
             ROUND(SUM(amtthismth),    2) AS contribution_this_month,
             ROUND(SUM(totpaidtodate), 2) AS contribution_paid_todate
           FROM py_masterpayded
           WHERE his_type IN (${codes.map(() => "?").join(",")})
             AND amtthismth > 0
           GROUP BY his_empno
         ) pd_nsitf
         LEFT  JOIN py_wkemployees we ON we.empl_id   = pd_nsitf.his_empno
         LEFT  JOIN py_mastercum   mc ON mc.his_empno = pd_nsitf.his_empno
                                     AND mc.his_type  = ?
         LEFT  JOIN hr_employees   he ON he.Empl_ID   = pd_nsitf.his_empno`
      : `
         FROM py_wkemployees we
         INNER JOIN py_mastercum mc
                 ON mc.his_empno = we.empl_id
                AND mc.his_type  = ?
         INNER JOIN hr_employees he ON he.Empl_ID = we.empl_id`;

    const whereClause = hasCodes
      ? "WHERE 1 = 1"
      : `WHERE he.pfacode   IS NOT NULL AND he.pfacode   != ''
           AND we.NSITFcode IS NOT NULL AND we.NSITFcode != ''`;

    // Placeholders appear in this order: codes (derived table), month
    // (py_mastercum join), then the optional PFA filter.
    const params = [...(hasCodes ? codes : []), period.month];
    if (pfaCode) params.push(pfaCode);

    // Staff with no PFA code are grouped under "NO PFA".
    const pfaCodeExpr = "NULLIF(TRIM(he.pfacode), '')";
    const pfaNameExpr = `CASE WHEN ${pfaCodeExpr} IS NULL THEN 'NO PFA'
                              ELSE COALESCE(pfa.pfadesc, '') END`;

    const paymentSelect = hasCodes
      ? `,
          COALESCE(pd_nsitf.contribution_this_month,  0) AS contribution_this_month,
          COALESCE(pd_nsitf.contribution_paid_todate, 0) AS contribution_paid_todate`
      : "";

    if (isSummary) {
      // ── Summary: aggregate by PFA ─────────────────────────────────────────
      const [rows] = await pool.query(
        `SELECT
           '${period.year}'  AS year,
           '${period.month}' AS month,
           ${pfaCodeExpr}                          AS pfa_code,
           ${pfaNameExpr}                          AS pfa_name,
           COUNT(DISTINCT ${hasCodes ? "pd_nsitf.his_empno" : "mc.his_empno"}) AS employee_count,
           ROUND(SUM(mc.his_netmth), 2)            AS total_net_pay,
           ROUND(AVG(mc.his_netmth), 2)            AS avg_net_pay,
           ROUND(MIN(mc.his_netmth), 2)            AS min_net_pay,
           ROUND(MAX(mc.his_netmth), 2)            AS max_net_pay
           ${
             hasCodes
               ? `,
           ROUND(SUM(COALESCE(pd_nsitf.contribution_this_month,  0)), 2) AS total_contribution_this_month,
           ROUND(SUM(COALESCE(pd_nsitf.contribution_paid_todate, 0)), 2) AS total_contribution_paid_todate`
               : ""
           }
         ${fromClause}
         LEFT  JOIN py_pfa        pfa ON pfa.pfacode  = he.pfacode
         ${whereClause}
           ${pfaCode ? "AND he.pfacode = ?" : ""}
         GROUP BY pfa_code, pfa_name
         ORDER BY pfa_name, total_net_pay DESC`,
        params,
      );
      return rows;
    } else {
      // ── Detail: one row per employee ──────────────────────────────────────
      // Single query — no loop, no pagination, no COUNT pre-flight.
      const [rows] = await pool.query(
        `SELECT
           '${period.year}'  AS year,
           '${period.month}' AS month,
           ${hasCodes ? "COALESCE(we.empl_id, pd_nsitf.his_empno)" : "we.empl_id"} AS employee_id,
           CONCAT(TRIM(we.Surname), ' ', TRIM(IFNULL(we.OtherName, '')))       AS full_name,
           st.Statename                                                         AS state,
           we.Sex,
           we.Title,
           tt.Description                                                       AS title,
           DATE_FORMAT(we.dateempl, '%Y-%m-%d')                                AS date_employed,
           we.NSITFcode                                                         AS nsitf_code,
           we.gradetype                                                         AS grade_type,
           -- Grade level + step, worked out the way Master File Update pays
           -- it (py_updatepayroll_05): stored step + calendar years since the
           -- promotion year, at least 1, capped at the scale's top step
           -- (step20, 20 if blank); no increase for location 103. When the
           -- step cannot be worked out properly, show the stored grade level.
           CASE
             WHEN we.gradelevel REGEXP '^[0-9]{4}$'
              AND we.datepmted REGEXP '^[0-9]{8}$'
              AND CAST(LEFT(we.datepmted, 4) AS SIGNED) BETWEEN 1900 AND ${stepYear}
              AND IFNULL(we.Location, '') <> '103'
              AND ss.grade IS NOT NULL
              AND COALESCE(ss.top_step, 20) >= 1
              AND COALESCE(ss.top_step, 20) < 100
             THEN CONCAT(LEFT(we.gradelevel, 2), LPAD(
                    CAST(LEAST(COALESCE(ss.top_step, 20),
                               GREATEST(1, CAST(RIGHT(we.gradelevel, 2) AS SIGNED)
                                           + (${stepYear} - CAST(LEFT(we.datepmted, 4) AS SIGNED))))
                         AS SIGNED),
                    2, '0'))
             ELSE we.gradelevel
           END                                                                 AS grade_level,
           CASE
             WHEN we.datepmted REGEXP '^[0-9]{8}$'
              AND STR_TO_DATE(we.datepmted, '%Y%m%d') <= CURDATE()
             THEN TIMESTAMPDIFF(YEAR, STR_TO_DATE(we.datepmted, '%Y%m%d'), CURDATE())
           END                                                                 AS years_in_level,
           ${pfaCodeExpr}                                                       AS pfa_code,
           ${pfaNameExpr}                                                       AS pfa_name,
           ROUND(mc.his_netmth, 2)                                              AS net_pay
           ${paymentSelect}
         ${fromClause}
         LEFT  JOIN py_pfa        pfa ON pfa.pfacode  = he.pfacode
         LEFT  JOIN py_tblstates  st  ON st.Statecode = we.StateofOrigin
         LEFT  JOIN py_title      tt  ON tt.Titlecode = we.Title
         LEFT  JOIN (SELECT salcode, grade, MAX(step20) AS top_step
                       FROM py_salaryscale
                      GROUP BY salcode, grade) ss
                 ON ss.salcode = we.gradetype
                AND ss.grade   = LEFT(we.gradelevel, 2)
         ${whereClause}
           ${pfaCode ? "AND he.pfacode = ?" : ""}
         ORDER BY ${pfaCode ? "mc.his_netmth DESC" : "pfa_name, mc.his_netmth DESC"}`,
        params,
      );
      return rows;
    }
  }

  // ==========================================================================
  // GET AVAILABLE PFAs (unchanged)
  // ==========================================================================
  async getAvailablePFAs() {
    const [rows] = await pool.query(
      `SELECT DISTINCT
         pfa.pfacode                  AS pfa_code,
         COALESCE(pfa.pfadesc, '')    AS pfa_name
       FROM py_pfa pfa
       LEFT JOIN hr_employees he ON he.pfacode = pfa.pfacode
       WHERE pfa.pfacode IS NOT NULL
       ORDER BY pfa_code`,
    );
    return rows;
  }

  // ==========================================================================
  // GET AVAILABLE PAYMENT CODES for NSITF
  // Returns deduction-type codes (PR/PL) so the frontend can populate its
  // payment element selector — same data shape as earnings analysis uses.
  // ==========================================================================
  async getNSITFPaymentCodes() {
    const [rows] = await pool.query(
      `SELECT DISTINCT
         mp.his_type          AS payment_code,
         et.elmDesc           AS payment_description,
         'Deductions'         AS category
       FROM py_masterpayded mp
       LEFT JOIN py_elementtype et ON et.PaymentType = mp.his_type
       WHERE LEFT(mp.his_type, 2) IN ('PR', 'PL')
         AND mp.amtthismth > 0
       ORDER BY mp.his_type`,
    );
    return rows;
  }

  // ==========================================================================
  // HELPER: Get Current Period
  // ==========================================================================
  async getCurrentPeriod() {
    const [rows] = await pool.query(
      `SELECT ord AS year, mth AS month, pmth AS prev_month
       FROM py_stdrate WHERE type = 'BT05' LIMIT 1`,
    );
    return rows[0];
  }
}

module.exports = new NSITFReportService();
