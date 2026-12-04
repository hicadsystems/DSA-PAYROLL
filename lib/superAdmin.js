// ============================================================================
// lib/superAdmin.js
//
// The overall admin role of this installation. It is not the same everywhere
// (one installation calls it HICAD, another Administrator), so it is never
// written into the code. Set it in .env:
//
//   SUPER_ADMIN_ROLES=HICAD
//
// More than one role: separate them with commas. Letter case, accents and
// spaces at either end are ignored, the same way MySQL compares role names.
//
// When it is not set, no role is a super admin: restoring master data or
// program code, approving sync exporters and managing super-admin accounts
// stay closed until it is. The server says so once at startup.
// ============================================================================

/** "  Hicàd " → "hicad": how MySQL's default collation compares names. */
function normalize(name) {
  return String(name == null ? "" : name)
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .trim()
    .toLowerCase();
}

function superAdminRoles() {
  return String(process.env.SUPER_ADMIN_ROLES || "")
    .split(",")
    .map(normalize)
    .filter(Boolean);
}

function isSuperAdminRole(name) {
  const r = normalize(name);
  return !!r && superAdminRoles().includes(r);
}

/** The role in the caller's login token. */
function isSuperAdmin(req) {
  return isSuperAdminRole(req && req.user_role);
}

if (!superAdminRoles().length) {
  console.warn(
    "⚠️  SUPER_ADMIN_ROLES is not set in .env, so no role is a super admin. " +
      "Set it to the overall admin role (for example SUPER_ADMIN_ROLES=HICAD).",
  );
}

module.exports = { normalize, superAdminRoles, isSuperAdminRole, isSuperAdmin };
