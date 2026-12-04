// ============================================================================
// middware/adminAuth.js
//
// Who may manage users, roles and role permissions. Hiding the menu is not
// enough: these routes check it themselves on every call.
//
//   requireAdminMenu(...keys)   payroll login whose role has one of these
//                               menus (role-management, create-user,
//                               control-user), or is a super admin
//   adminAccess(req, keys)      the same check without answering, for routes
//                               that also serve a user's own profile
//   denySuperAdmin(req, res, what, ...roleNames)
//                               refuses (403) when one of the roles is a
//                               super-admin role and the caller is not a
//                               super admin
//
// The caller's role and status are read from the users table on every call,
// not from the login token, so taking a role away, or suspending someone,
// takes effect at once here.
//
// Super-admin roles (ticked in Role Management, else SUPER_ADMIN_ROLES in
// .env; lib/superAdmin.js) are protected:
// only a super admin may give someone one, change or delete a super admin's
// account, create, rename or delete a super-admin role, or change its
// permissions. Without that, anyone who manages users could make themselves
// a super admin.
//
// Use after verifyToken.
// ============================================================================

const pool = require("../config/db");
const { isSuperAdminRole, refresh: refreshSuperAdmin } = require("../lib/superAdmin");

function deny(res, status, msg) {
  return res.status(status).json({ success: false, error: msg, message: msg });
}

function sameUser(a, b) {
  const x = String(a == null ? "" : a).trim().toLowerCase();
  return !!x && x === String(b == null ? "" : b).trim().toLowerCase();
}

/** The caller's current role from the users table; null when not active. */
async function currentRole(req) {
  const [rows] = await pool.query(
    "SELECT user_role, status FROM users WHERE user_id = ? LIMIT 1",
    [req.user_id],
  );
  if (!rows.length) return null;
  const status = String(rows[0].status || "active").trim().toLowerCase();
  if (status !== "active") return null;
  return String(rows[0].user_role || "").trim() || null;
}

async function roleHasMenu(role, keys) {
  const [rows] = await pool.query(
    `SELECT 1
       FROM roles r
       JOIN role_menu_permissions p ON p.role_id = r.id
       JOIN menu_items m ON m.id = p.menu_item_id
      WHERE r.name = ? AND m.menu_key IN (?)
      LIMIT 1`,
    [role, keys],
  );
  return rows.length > 0;
}

/**
 * { role, superAdmin, allowed } for the caller. allowed: a payroll login
 * whose role has one of the menu keys, or a super admin.
 */
async function adminAccess(req, keys) {
  if (!req.current_class || !req.user_id) {
    return { role: null, superAdmin: false, allowed: false, reason: "login" };
  }
  const role = await currentRole(req);
  if (!role) return { role: null, superAdmin: false, allowed: false, reason: "inactive" };
  await refreshSuperAdmin();
  const superAdmin = isSuperAdminRole(role);
  const allowed = superAdmin || (await roleHasMenu(role, keys));
  return { role, superAdmin, allowed, reason: allowed ? null : "menu" };
}

const REASONS = {
  login: "Log in to a payroll class first.",
  inactive: "Your account is not active. Log in again or ask an administrator.",
  menu: "Your role is not allowed to do this. Ask an administrator for access.",
};

function requireAdminMenu(...keys) {
  return async (req, res, next) => {
    try {
      const access = await adminAccess(req, keys);
      if (!access.allowed) return deny(res, 403, REASONS[access.reason]);
      req.admin = access;
      return next();
    } catch (err) {
      console.error("adminAuth check failed:", err.message);
      return deny(res, 500, "Could not check your access.");
    }
  };
}

/**
 * Refuses when any of roleNames is a super-admin role and the caller (after
 * requireAdminMenu or adminAccess) is not a super admin. Returns true when it
 * has answered.
 */
function denySuperAdmin(req, res, what, ...roleNames) {
  if (req.admin && req.admin.superAdmin) return false;
  if (!roleNames.some((r) => isSuperAdminRole(r))) return false;
  deny(res, 403, `Only a super admin can ${what}.`);
  return true;
}

/**
 * The role's name as the roles table spells it, or null when there is no
 * such role. MySQL compares names ignoring case, accents and trailing
 * spaces, so "hicad " finds HICAD.
 */
async function canonicalRole(name) {
  const n = String(name == null ? "" : name).trim();
  if (!n) return null;
  const [rows] = await pool.query("SELECT name FROM roles WHERE name = ? LIMIT 1", [n]);
  return rows.length ? rows[0].name : null;
}

module.exports = {
  requireAdminMenu,
  adminAccess,
  denySuperAdmin,
  canonicalRole,
  sameUser,
  deny,
  REASONS,
};
