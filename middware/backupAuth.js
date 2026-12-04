// ============================================================================
// middware/backupAuth.js
//
// Who may back up and restore. Hiding the menu is not enough: every backup
// and restore call checks the role itself.
//
//   requireMenu(key)    the user's role has that menu (database-backup or
//                       database-restore), or is a backup super admin
//   isSuperAdmin(req)   role listed in BACKUP_ADMIN_ROLES (.env, comma list,
//                       default "HICAD"). Only a super admin may restore
//                       master data (personnel, users, roles, lookups),
//                       because that changes every payroll class.
//
// Use after verifyToken.
// ============================================================================

const pool = require("../config/db");

const CACHE_MS = 60 * 1000;
const cache = new Map(); // "role|menu" → { ok, at }

function roleOf(req) {
  return String(req.user_role || "").trim();
}

function superAdminRoles() {
  const v = process.env.BACKUP_ADMIN_ROLES;
  return String(v == null || v === "" ? "HICAD" : v)
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function isSuperAdmin(req) {
  const r = roleOf(req).toLowerCase();
  return !!r && superAdminRoles().includes(r);
}

async function roleHasMenu(role, menuKey) {
  const k = `${role.toLowerCase()}|${menuKey}`;
  const hit = cache.get(k);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.ok;
  const [rows] = await pool.query(
    `SELECT 1
       FROM roles r
       JOIN role_menu_permissions p ON p.role_id = r.id
       JOIN menu_items m ON m.id = p.menu_item_id
      WHERE r.name = ? AND m.menu_key = ?
      LIMIT 1`,
    [role, menuKey],
  );
  const ok = rows.length > 0;
  cache.set(k, { ok, at: Date.now() });
  return ok;
}

function requireMenu(menuKey) {
  return async (req, res, next) => {
    try {
      if (!req.current_class) {
        return res
          .status(403)
          .json({ success: false, error: "Log in to a payroll class first." });
      }
      if (isSuperAdmin(req)) return next();
      const role = roleOf(req);
      if (role && (await roleHasMenu(role, menuKey))) return next();
      return res.status(403).json({
        success: false,
        error: "Your role is not allowed to do this. Ask an administrator for access.",
      });
    } catch (err) {
      console.error("backupAuth check failed:", err.message);
      return res
        .status(500)
        .json({ success: false, error: "Could not check your access." });
    }
  };
}

/** Forget cached role checks (after roles or permissions are restored). */
function clearCache() {
  cache.clear();
}

module.exports = { requireMenu, isSuperAdmin, superAdminRoles, clearCache };
