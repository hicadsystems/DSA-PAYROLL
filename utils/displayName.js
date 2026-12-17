// ============================================================================
// Display name: "Rank Surname O."
// ----------------------------------------------------------------------------
// One formatter for the name shown in the welcome greeting, the dashboard
// header and lists such as Payment/Deductions, so they always agree.
// Built from hr_employees (Title = rank, Surname, OtherName).
// ============================================================================
const pool = require("../config/db");

const clean = (v) => (v === null || v === undefined ? "" : String(v).replace(/\s+/g, " ").trim());

// { Title, Surname, OtherName } -> "Lt Cdr. ADEBAYO J."
// A rank already ending in "." ("Capt.") does not get a second one.
function formatDisplayName(emp = {}) {
  const rank = clean(emp.Title ?? emp.title).replace(/\.+$/, "");
  const surname = clean(emp.Surname ?? emp.surname);
  const other = clean(emp.OtherName ?? emp.othername ?? emp.otherName);
  return [rank ? `${rank}.` : "", surname, other ? `${other.charAt(0).toUpperCase()}.` : ""]
    .filter(Boolean)
    .join(" ");
}

// The user's name as it is in hr_employees now, so a rank or name change
// shows without logging in again. Falls back to `fallback` (the name in the
// token) when the user has no personnel record.
async function currentDisplayName(userId, fallback = "") {
  if (!userId) return fallback || "";
  try {
    const [rows] = await pool.query(
      "SELECT Title, Surname, OtherName FROM hr_employees WHERE Empl_ID = ? LIMIT 1",
      [userId],
    );
    const name = rows.length ? formatDisplayName(rows[0]) : "";
    return name || fallback || "";
  } catch (err) {
    console.error("Display name lookup failed:", err.message);
    return fallback || "";
  }
}

module.exports = { formatDisplayName, currentDisplayName };
