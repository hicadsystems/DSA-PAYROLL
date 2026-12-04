// ============================================================================
// lib/superAdmin.js
//
// The overall admin role(s) of this installation. Not written into the code,
// because it differs between installations (HICAD in one, Administrator in
// another). Two places, in this order:
//
//   1. Role Management: roles ticked "Super admin" (roles.is_super_admin).
//      Only a super admin can tick or untick it.
//   2. Fallback, while no role is ticked: SUPER_ADMIN_ROLES in .env, e.g.
//        SUPER_ADMIN_ROLES=HICAD
//      (comma list for more than one).
//
// When neither names a role, nobody is a super admin: restoring master data
// or program code, approving sync exporters and managing super-admin
// accounts stay closed. The server logs a warning.
//
// Role names compare the way MySQL compares them: case, accents and spaces at
// either end are ignored.
//
// The ticked roles are read from the master database and kept for 30
// seconds. Every access check calls refresh() first; a change made in Role
// Management calls refresh(true), so it applies at once.
//
// The roles table gets the is_super_admin column the first time a super
// admin ticks a role (ensureColumn). Until then, .env applies.
// ============================================================================

const TTL_MS = 30 * 1000;

let ticked = []; // role names as spelled in the roles table
let loadedAt = 0;
let loading = null;
let columnPresent = null; // null until known
let warned = false;

/** "  Hicàd " → "hicad": how MySQL's default collation compares names. */
function normalize(name) {
  return String(name == null ? "" : name)
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .trim()
    .toLowerCase();
}

function envNames() {
  return String(process.env.SUPER_ADMIN_ROLES || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Where the super admin comes from now: "roles", "env" or "none". */
function source() {
  if (ticked.length) return "roles";
  return envNames().length ? "env" : "none";
}

/** Normalised names of the super-admin roles in force. */
function superAdminRoles() {
  return (ticked.length ? ticked : envNames()).map(normalize).filter(Boolean);
}

function isSuperAdminRole(name) {
  const r = normalize(name);
  return !!r && superAdminRoles().includes(r);
}

/** The role in the caller's login token. Call refresh() first. */
function isSuperAdmin(req) {
  return isSuperAdminRole(req && req.user_role);
}

/**
 * Would `role` be a super admin if exactly `tickedAfter` (role names) were
 * ticked? Used to stop a super admin from locking themselves out.
 */
function wouldBeSuperAdmin(role, tickedAfter) {
  const list = (tickedAfter.length ? tickedAfter : envNames()).map(normalize);
  const r = normalize(role);
  return !!r && list.includes(r);
}

function rolesTable(pool) {
  return "`" + String(pool.getMasterDb()).replace(/`/g, "``") + "`.roles";
}

/** Re-read the ticked roles (at most every 30 s unless force). */
async function refresh(force = false) {
  if (!force && loadedAt && Date.now() - loadedAt < TTL_MS) return;
  if (loading) return loading;
  loading = (async () => {
    const pool = require("../config/db");
    try {
      const [rows] = await pool.query(
        `SELECT name FROM ${rolesTable(pool)} WHERE is_super_admin = 1 ORDER BY name`,
      );
      ticked = rows.map((r) => String(r.name == null ? "" : r.name).trim()).filter(Boolean);
      columnPresent = true;
    } catch (err) {
      if (err && err.code === "ER_BAD_FIELD_ERROR") {
        ticked = []; // no role ticked yet: .env applies
        columnPresent = false;
      } else {
        console.error("Could not read the super admin roles:", err.message); // keep the last known
      }
    }
    loadedAt = Date.now();
    if (source() === "none" && !warned) {
      warned = true;
      console.warn(
        "⚠️  No super admin role: none is ticked in Role Management and " +
          "SUPER_ADMIN_ROLES is not set in .env.",
      );
    }
  })().finally(() => {
    loading = null;
  });
  return loading;
}

/** Adds roles.is_super_admin if it is missing. */
async function ensureColumn() {
  const pool = require("../config/db");
  const [rows] = await pool.query(
    `SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = 'is_super_admin'`,
    [pool.getMasterDb(), "roles"],
  );
  if (!rows.length) {
    await pool.query(
      `ALTER TABLE ${rolesTable(pool)} ADD COLUMN is_super_admin TINYINT(1) NOT NULL DEFAULT 0`,
    );
    console.log("✅ Added roles.is_super_admin (Role Management → Super admin)");
  }
  columnPresent = true;
}

/** For the Role Management page. */
function info() {
  return {
    source: source(),
    roles: ticked.length ? ticked.slice() : envNames(),
    ticked: ticked.slice(),
    env: envNames(),
  };
}

module.exports = {
  normalize,
  superAdminRoles,
  isSuperAdminRole,
  isSuperAdmin,
  wouldBeSuperAdmin,
  refresh,
  ensureColumn,
  source,
  info,
};
