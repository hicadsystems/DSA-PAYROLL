// ============================================================================
// routes/helpers/emplHistoryLogger.js
//
// Supplies the "Changes in Personnel Details" report (Audit Trail) and the
// personnel data step of File Update. Call logEmployeeHistory(emplId) BEFORE
// changing an employee's hr_employees record:
//
//   - the first change in a calendar month copies the record as it was into
//     py_emplhistory, with period = YYYYMMDDHHMM;
//   - later changes that month only move that row's period forward, so the
//     copy keeps showing the record as it was before the month's changes.
//
// The report compares that copy with the current record, field by field.
// An employee with no hr_employees row yet (a new one) has nothing to copy:
// that is not an error.
//
// py_emplhistory is one table for every payroll class, in the master
// database next to hr_employees (it is listed in MASTER_TABLES in
// config/db.js). If it does not exist it is created, with the columns below
// that hr_employees has. Only columns both tables have are copied, so an
// older history table with fewer columns keeps working.
// ============================================================================

const pool = require("../../config/db");

// The columns a history row holds (period is set separately).
const HISTORY_COLUMNS = [
  "Empl_ID", "Surname", "OtherName", "Title", "TITLEDESC", "Sex", "JobClass",
  "Jobtitle", "MaritalStatus", "Factory", "Location", "Birthdate", "DateEmpl",
  "DateLeft", "TELEPHONE", "HOMEADDR", "nok_name", "Bankcode", "bankbranch",
  "BankACNumber", "InternalACNo", "StateofOrigin", "LocalGovt", "TaxCode",
  "NSITFcode", "NHFcode", "seniorno", "command", "nok_addr", "Language1",
  "Fluency1", "Language2", "Fluency2", "Language3", "Fluency3", "Country",
  "Height", "Weight", "BloodGroup", "Genotype", "entry_mode", "Status",
  "datepmted", "dateconfirmed", "taxed", "gradelevel", "gradetype",
  "entitlement", "town", "createdby", "datecreated", "nok_relation",
  "specialisation", "accomm_type", "qual_allow", "sp_qual_allow",
  "rent_subsidy", "instruction_allow", "command_allow", "award",
  "payrollclass", "email", "pfacode", "state", "emolumentform", "exittype",
  "dateadded",
];
const ALLOWED = new Set(HISTORY_COLUMNS.map((c) => c.toLowerCase()));

let historyCols = null; // lower-case name → name as py_emplhistory spells it

/** Columns of a master-database table: lower-case name → { name, type }. */
async function columnsOf(table) {
  const [rows] = await pool.query(
    `SELECT COLUMN_NAME AS c, COLUMN_TYPE AS t FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`,
    [pool.getMasterDb(), table],
  );
  return new Map(rows.map((r) => [String(r.c).toLowerCase(), { name: String(r.c), type: String(r.t) }]));
}

/** Create py_emplhistory from the hr_employees columns it should hold. */
async function createHistoryTable() {
  const db = pool.getMasterDb();
  const hr = await columnsOf("hr_employees");
  const copy = HISTORY_COLUMNS.filter((c) => hr.has(c.toLowerCase()));
  if (!copy.some((c) => c === "Empl_ID")) {
    throw new Error(`hr_employees in ${db} has no Empl_ID column`);
  }
  // Same types as hr_employees, all nullable: a history row is a plain copy.
  const columns = copy.map((c) => `\`${c}\` ${hr.get(c.toLowerCase()).type} NULL`);
  const indexes = ["KEY idx_emplhistory_empl (Empl_ID, period)"];
  if (copy.includes("payrollclass")) indexes.push("KEY idx_emplhistory_class (payrollclass, period)");
  // The table name comes after "`db`." so config/db.js does not qualify it again.
  const create = (withIndexes) =>
    pool.query(
      `CREATE TABLE IF NOT EXISTS \`${db}\`.py_emplhistory (
         period VARCHAR(15) NOT NULL,
         ${columns.concat(withIndexes ? indexes : []).join(",\n         ")}
       )`,
    );
  try {
    await create(true);
  } catch (err) {
    console.warn("⚠️  [emplHistory] creating py_emplhistory without indexes:", err.message);
    await create(false);
  }
  console.log(`📜 [emplHistory] Created ${db}.py_emplhistory (${copy.length} columns + period)`);
}

async function historyColumns() {
  if (historyCols) return historyCols;
  let cols = await columnsOf("py_emplhistory");
  if (!cols.size) {
    await createHistoryTable();
    cols = await columnsOf("py_emplhistory");
  }
  if (!cols.has("period") || !cols.has("empl_id")) {
    throw new Error("py_emplhistory has no period or Empl_ID column");
  }
  historyCols = new Map([...cols].map(([k, v]) => [k, v.name]));
  return historyCols;
}

function periodParts(now = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  const yyyymm = `${now.getFullYear()}${p(now.getMonth() + 1)}`;
  return { yyyymm, period: `${yyyymm}${p(now.getDate())}${p(now.getHours())}${p(now.getMinutes())}` };
}

/**
 * Record an employee's current record before it changes (see top of file).
 * @returns {Promise<{logged: boolean, action?: 'snapshotted'|'bumped', period?: string, reason?: string}>}
 */
async function logEmployeeHistory(emplId) {
  try {
    return await record(emplId);
  } catch (err) {
    if (!historyCols || !["ER_BAD_FIELD_ERROR", "ER_NO_SUCH_TABLE"].includes(err.code)) throw err;
    historyCols = null; // the table changed since its columns were read: read them again
    return record(emplId);
  }
}

async function record(emplId) {
  const cols = await historyColumns();

  const [rows] = await pool.query("SELECT * FROM hr_employees WHERE Empl_ID = ? LIMIT 1", [emplId]);
  if (!rows.length) return { logged: false, reason: "no_existing_record" };

  const { yyyymm, period } = periodParts();
  const [existing] = await pool.query(
    `SELECT period FROM py_emplhistory
      WHERE Empl_ID = ? AND period LIKE ?
      ORDER BY period DESC LIMIT 1`,
    [emplId, `${yyyymm}%`],
  );
  if (existing.length) {
    await pool.query("UPDATE py_emplhistory SET period = ? WHERE Empl_ID = ? AND period = ?", [
      period,
      emplId,
      existing[0].period,
    ]);
    console.log(`📜 [emplHistory] ${emplId}: already recorded this month, period moved to ${period}`);
    return { logged: true, action: "bumped", period };
  }

  const data = { [cols.get("period")]: period };
  for (const [field, value] of Object.entries(rows[0])) {
    const key = field.toLowerCase();
    if (key === "period" || value === undefined || !ALLOWED.has(key) || !cols.has(key)) continue;
    data[cols.get(key)] = value;
  }
  const fields = Object.keys(data);
  await pool.query(
    `INSERT INTO py_emplhistory (${fields.map((f) => `\`${f}\``).join(", ")})
     VALUES (${fields.map(() => "?").join(", ")})`,
    Object.values(data),
  );
  console.log(`📜 [emplHistory] ${emplId}: record as it was saved (period ${period})`);
  return { logged: true, action: "snapshotted", period };
}

module.exports = { logEmployeeHistory };
