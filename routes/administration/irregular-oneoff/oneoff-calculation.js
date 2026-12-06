const express = require("express");
const router = express.Router();
const pool = require("../../../config/db.js");
const verifyToken = require("../../../middware/authentication.js");

// ============================================
// One-off amount rules (as in the original system's calculation)
// ============================================
// For each employee and each one-off type (types starting FP are skipped):
//  - "Required for all?" (one_bpay) = No: only staff who already have that
//    one-off code in their payments/deductions get it, whatever the function.
//  - S: the standard amount (one_std).
//  - R: the amount for the first two characters of the grade level in the
//    rank table (one_amountNN); no grade level counts as 01.
//  - I: individual input, entered after calculation, so nothing here.
//  - Any other function needs a dependent element (one_depend) and is
//    worked out only for grade level below 22 with one_std 100, or grade
//    level 2201 with one_std 75:
//      P: one_std % of the dependent element,
//      D: the dependent element divided by one_bpay when that is a number
//         (Yes/No count as 0, so nothing is paid),
//    then capped at one_maxi when that is above 0.
//  - Types starting PR or PL are deductions: the amount is negated.
const num = (v) => {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
};

function oneOffAmount(payType, employee, masterAmounts, rankRow) {
  const type = String(payType.one_type || "");
  const perc = String(payType.one_perc || "").trim().toUpperCase();
  const std = num(payType.one_std);
  const grade = employee.gradelevel == null ? null : String(employee.gradelevel).trim();
  const own = masterAmounts.get(type);

  if (type.toUpperCase().startsWith("FP")) return { skip: "type" };
  if (!["I", "S", "R"].includes(perc) && !String(payType.one_depend || "").trim()) {
    return { error: `Dependent payment type not specified for function ${perc || "(blank)"}` };
  }
  if (String(payType.one_bpay || "").trim().toLowerCase() === "no" && own === undefined) {
    return { skip: "not required" };
  }

  let amount = 0;
  if (perc === "S") {
    amount = std;
  } else if (perc === "R") {
    if (!rankRow) return { error: "Rank profile not found" };
    const prefix = grade ? grade.substring(0, 2).padStart(2, "0") : "01";
    const key = Object.keys(rankRow).find((k) => k.toLowerCase() === `one_amount${prefix}`);
    amount = key ? num(rankRow[key]) : 0;
  } else if (perc === "I") {
    return { skip: "individual input" };
  } else {
    const eligible =
      grade !== null && ((grade.substring(0, 2) < "22" && std === 100) || (grade === "2201" && std === 75));
    if (!eligible) return { skip: "grade" };
    const dependent = masterAmounts.get(String(payType.one_depend).trim());
    if (dependent === undefined) return { skip: "no dependent" };
    if (perc === "P") {
      amount = (std * dependent) / 100;
    } else if (perc === "D") {
      const divisor = num(payType.one_bpay);
      if (divisor !== 0) amount = dependent / divisor;
    }
    const maxi = num(payType.one_maxi);
    if (maxi > 0 && amount > maxi) amount = maxi;
  }

  if (type.toUpperCase().startsWith("PR") || type.toUpperCase().startsWith("PL")) amount = 0 - amount;
  return { amount };
}

// ============================================
// POST /calculate - Calculate one-off payments
// ============================================
router.post("/calculate", verifyToken, async (req, res) => {
  try {
    const { payrollClass, allMembers = true, specificEmployees = [] } = req.body;

    if (!payrollClass) {
      return res.status(400).json({
        success: false,
        message: "Payroll class is required",
      });
    }

    const createdby = req.user_fullname || "System";

    let employeeQuery = `
      SELECT EMPL_ID, gradelevel
      FROM hr_employees
      WHERE payrollclass = ?
        AND (dateleft IS NULL OR dateleft = '' OR dateleft = '0000-00-00')
    `;
    const employeeParams = [payrollClass];
    if (!allMembers && specificEmployees.length > 0) {
      employeeQuery += " AND EMPL_ID IN (?)";
      employeeParams.push(specificEmployees);
    }
    employeeQuery += " ORDER BY EMPL_ID";

    const [employees] = await pool.query(employeeQuery, employeeParams);
    if (employees.length === 0) {
      return res.status(404).json({
        success: false,
        message: "No active employees found",
      });
    }

    const [paymentTypes] = await pool.query(
      `SELECT * FROM py_oneofftype WHERE LEFT(one_type, 2) != 'FP' ORDER BY one_type`,
    );

    // Everything the rules read, loaded once
    const [rankRows] = await pool.query("SELECT * FROM py_oneoffrank");
    const rankByType = new Map();
    for (const r of rankRows) if (!rankByType.has(r.one_type)) rankByType.set(r.one_type, r);

    const neededTypes = [
      ...new Set(
        paymentTypes.flatMap((t) => [t.one_type, t.one_depend]).map((t) => String(t || "").trim()).filter(Boolean),
      ),
    ];
    const masterByEmp = new Map();
    if (neededTypes.length) {
      const [masterRows] = await pool.query(
        `SELECT his_Empno AS emp, his_type AS typ, amtthismth AS amt
         FROM py_masterpayded WHERE his_type IN (?)`,
        [neededTypes],
      );
      for (const m of masterRows) {
        const key = String(m.emp).trim().toUpperCase();
        if (!masterByEmp.has(key)) masterByEmp.set(key, new Map());
        const forEmp = masterByEmp.get(key);
        if (!forEmp.has(m.typ)) forEmp.set(m.typ, num(m.amt));
      }
    }

    let processedCount = 0;
    let skippedZero = 0;
    let skippedType = 0;
    const errors = [];
    const sampleResults = [];
    const rows = [];
    const noMaster = new Map();

    for (const employee of employees) {
      const empId = employee.EMPL_ID;
      const masterAmounts = masterByEmp.get(String(empId).trim().toUpperCase()) || noMaster;
      for (const payType of paymentTypes) {
        const r = oneOffAmount(payType, employee, masterAmounts, rankByType.get(payType.one_type));
        if (r.error) {
          errors.push({ employee: empId, paymentType: payType.one_type, error: r.error });
          continue;
        }
        if (r.skip) {
          skippedType++;
          continue;
        }
        if (r.amount === 0) {
          skippedZero++;
          continue;
        }
        rows.push([empId, payType.one_type, r.amount, createdby]);
        if (sampleResults.length < 10) sampleResults.push({ empId, paymentType: payType.one_type, amount: r.amount });
      }
      processedCount++;
    }

    await pool.transaction(async (conn) => {
      await conn.query("DELETE FROM py_calculation");
      for (let i = 0; i < rows.length; i += 1000) {
        await conn.query(
          `INSERT INTO py_calculation (his_empno, his_type, amtthismth, createdby, datecreated) VALUES ?`,
          [rows.slice(i, i + 1000).map((r) => [...r, new Date()])],
        );
      }
    });

    console.log(
      `One-off calculation (class ${payrollClass}): ${processedCount} employees, ${rows.length} amounts, ${errors.length} errors`,
    );

    res.json({
      success: true,
      message: "Calculation completed successfully",
      data: {
        employeesProcessed: processedCount,
        totalCalculations: rows.length,
        skippedZero,
        skippedType,
        errorCount: errors.length,
        errors: errors.slice(0, 10),
        sampleResults,
      },
    });
  } catch (err) {
    console.error("❌ Error calculating one-off payments:", err.message);
    console.error(err.stack);
    res.status(500).json({
      success: false,
      message: "Calculation failed",
      error: err.message,
    });
  }
});

// ============================================
// GET /calculation-results - Get calculation results with pagination
// ============================================
router.get("/calculation-results", verifyToken, async (req, res) => {
  try {
    const { page = 1, limit = 100, empno, one_type } = req.query;
    const offset = (page - 1) * limit;

    let query = `
      SELECT 
        c.*,
        e.surname,
        e.othername,
        e.gradelevel,
        et.elmDesc as one_desc
      FROM py_calculation c
      LEFT JOIN hr_employees e ON c.his_empno = e.EMPL_ID
      LEFT JOIN py_oneofftype ot ON c.his_type = ot.one_type
      LEFT JOIN py_elementtype et ON ot.one_type = et.PaymentType
      WHERE 1=1
    `;

    const params = [];

    if (empno) {
      query += " AND c.his_empno = ?";
      params.push(empno);
    }

    if (one_type) {
      query += " AND c.his_type = ?";
      params.push(one_type);
    }

    query += " ORDER BY c.his_empno, c.his_type LIMIT ? OFFSET ?";
    params.push(parseInt(limit), offset);

    const [results] = await pool.query(query, params);

    let countQuery = "SELECT COUNT(*) as total FROM py_calculation WHERE 1=1";
    const countParams = [];

    if (empno) {
      countQuery += " AND his_empno = ?";
      countParams.push(empno);
    }

    if (one_type) {
      countQuery += " AND his_type = ?";
      countParams.push(one_type);
    }

    const [[{ total }]] = await pool.query(countQuery, countParams);

    res.json({
      success: true,
      data: results,
      pagination: {
        currentPage: parseInt(page),
        totalRecords: total,
        totalPages: Math.ceil(total / limit),
        limit: parseInt(limit),
      },
    });
  } catch (err) {
    console.error("❌ Error fetching calculation results:", err.message);
    res.status(500).json({
      success: false,
      message: "Failed to fetch results",
      error: err.message,
    });
  }
});

// ============================================
// DELETE /clear-calculation - Clear calculation results
// ============================================
router.delete("/clear-calculation", verifyToken, async (req, res) => {
  try {
    const [result] = await pool.query("DELETE FROM py_calculation");

    res.json({
      success: true,
      message: "Calculation results cleared successfully",
      data: {
        deletedRecords: result.affectedRows,
      },
    });
  } catch (err) {
    console.error("❌ Error clearing calculation:", err.message);
    res.status(500).json({
      success: false,
      message: "Failed to clear calculation",
      error: err.message,
    });
  }
});

module.exports = router;
module.exports.oneOffAmount = oneOffAmount;
