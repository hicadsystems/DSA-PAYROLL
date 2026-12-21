const express = require('express');
const router = express.Router();
const pool = require('../../config/db'); // mysql2 pool
const verifyToken = require('../../middware/authentication');

// ========================================================================
// HELPER: Get Payroll Class from Current Database
// ========================================================================
/**
 * Maps database name to payroll class code from py_payrollclass
 * @param {string} dbName - Current database name
 * @returns {string} Payroll class code
 */
async function getPayrollClassFromDb(dbName) {
  const masterDb = pool.getMasterDb();
  const connection = await pool.getConnection();
  
  try {
    await connection.query(`USE \`${masterDb}\``);
    const [rows] = await connection.query(
      'SELECT classcode FROM py_payrollclass WHERE db_name = ?',
      [dbName]
    );
    
    const result = rows.length > 0 ? rows[0].classcode : null;
    console.log('🔍 Database:', dbName, '→ Payroll Class:', result);
    return result;
  } finally {
    connection.release();
  }
}


router.get('/total-personnels', verifyToken, async (req, res) => {
  try {
    // Get database from pool using user_id as session
    const currentDb = pool.getCurrentDatabase(req.user_id.toString());
    const payrollClass = await getPayrollClassFromDb(currentDb);

    const query = `
      SELECT COUNT(*) AS totalPersonnels FROM hr_employees
      WHERE (
        -- same rule as Current Personnel: a future exit date keeps the person
        -- current whatever the exit type; no exit date and no exit type is current
        REPLACE(COALESCE(DateLeft, ''), '-', '') > DATE_FORMAT(CURDATE(), '%Y%m%d')
        OR (REPLACE(COALESCE(DateLeft, ''), '-', '') = '' AND (exittype IS NULL OR exittype = ''))
      )
        AND payrollclass = ?
    `;

    const [result] = await pool.query(query, [payrollClass]);

    res.json({
      success: true,
      data: result[0]
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
});


// Get current payroll period
router.get('/payroll-period', verifyToken, async (req, res) => {
  try {
    const userId = req.user_id;
    const currentClass = req.current_class;
    
    if (!currentClass) {
      return res.status(400).json({ 
        success: false, 
        error: 'No active payroll class' 
      });
    }
    
    const [rows] = await pool.query(
      `SELECT ord AS year, mth AS month FROM ${currentClass}.py_stdrate WHERE type = 'BT05' LIMIT 1`
    );
    
    if (rows.length === 0) {
      return res.status(404).json({ 
        success: false, 
        error: 'Payroll period not found' 
      });
    }
    
    res.json({
      success: true,
      year: rows[0].year,
      month: rows[0].month
    });
    
  } catch (error) {
    console.error('Error fetching payroll period:', error);
    res.status(500).json({ 
      success: false, 
      error: 'Failed to fetch payroll period' 
    });
  }
});

router.get('/nominal-processed', verifyToken, async (req, res) => {
  try {
    const currentClass = req.current_class;

    if (!currentClass) {
      return res.status(400).json({ success: false, error: 'No active payroll class' });
    }

    // Get BT05 config (sun, ord, mth, pmth)
    const [bt05Rows] = await pool.query(
      `SELECT sun, ord, mth, pmth FROM ${currentClass}.py_stdrate WHERE type = 'BT05' LIMIT 1`
    );

    if (bt05Rows.length === 0) {
      return res.status(404).json({ success: false, error: 'BT05 config not found' });
    }

    const { sun, ord, mth, pmth } = bt05Rows[0];

    // Staff calculated for the current month: the same figure the calculation
    // screen shows as "Employees Processed". Counted straight from the
    // calculation's own results, so it is right however the month was run.
    const [calcRows] = await pool.query(
      `SELECT COUNT(DISTINCT his_empno) AS n FROM ${currentClass}.py_mastercum WHERE his_type = ?`,
      [mth]
    );
    const calculated = Number(calcRows[0] && calcRows[0].n) || 0;
    if (calculated > 0) {
      return res.json({
        success: true,
        data: { nominalProcessed: calculated, period: 'current', year: ord, month: mth }
      });
    }

    // New month not calculated yet: show last month's calculated staff.
    // February-December: last month's rows are still in py_mastercum.
    // January: last month is December of the previous year, in pay history.
    const curMonth = Number(mth) || 0;
    const curYear = Number(ord) || 0;
    let prevYear = curYear;
    let prevMonth = curMonth - 1;
    let previous = 0;
    if (prevMonth >= 1) {
      const [rows] = await pool.query(
        `SELECT COUNT(DISTINCT his_empno) AS n FROM ${currentClass}.py_mastercum WHERE his_type = ?`,
        [prevMonth]
      );
      previous = Number(rows[0] && rows[0].n) || 0;
    } else {
      prevYear = curYear - 1;
      prevMonth = 12;
      const [rows] = await pool.query(
        `SELECT COUNT(DISTINCT his_empno) AS n FROM ${currentClass}.py_payhistory
         WHERE his_year = ? AND IFNULL(amtthismth12, 0) <> 0`,
        [prevYear]
      );
      previous = Number(rows[0] && rows[0].n) || 0;
    }

    res.json({
      success: true,
      data: { nominalProcessed: previous, period: 'previous', year: prevYear, month: prevMonth }
    });

  } catch (error) {
    console.error('Error fetching nominal processed:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch nominal processed' });
  }
});

module.exports = router;