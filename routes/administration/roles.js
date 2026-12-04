// routes/roles.js
const express = require("express");
const path = require('path');
const pool = require('../../config/db');
const verifyToken = require('../../middware/authentication');
const { requireAdminMenu, denySuperAdmin, deny } = require('../../middware/adminAuth');
const superAdmin = require('../../lib/superAdmin');
const router = express.Router();

// Creating, renaming and deleting roles needs the Role Management menu, and
// only a super admin may touch a super-admin role (middware/adminAuth.js).
//
// A role ticked "Super admin" (is_super_admin) is the overall admin. While no
// role is ticked, SUPER_ADMIN_ROLES in .env applies (lib/superAdmin.js).
// Only a super admin may tick or untick it, and not in a way that leaves
// themselves without it.
const canManageRoles = requireAdminMenu("role-management");

/** true / false when the request says, undefined when it does not. */
function tickFrom(v) {
  if (v === undefined || v === null || v === "") return undefined;
  return v === true || v === 1 || v === "1" || v === "true" || v === "on";
}

function isTicked(row) {
  return !!Number((row && row.is_super_admin) || 0);
}

/** Ticked roles as { id, name }; none while the column does not exist. */
async function tickedRoles() {
  try {
    const [rows] = await pool.query("SELECT id, name FROM roles WHERE is_super_admin = 1");
    return rows;
  } catch (err) {
    if (err.code === "ER_BAD_FIELD_ERROR") return [];
    throw err;
  }
}

/**
 * Refuses a change to which roles are ticked unless the caller is a super
 * admin who stays one afterwards. after: ticked role names after the change.
 */
function denyTickChange(req, res, after) {
  if (!req.admin.superAdmin) {
    deny(res, 403, "Only a super admin can tick or untick Super admin.");
    return true;
  }
  if (!superAdmin.wouldBeSuperAdmin(req.admin.role, after)) {
    const env = superAdmin.info().env;
    deny(
      res,
      409,
      after.length
        ? `You would no longer be a super admin. Tick your own role (${req.admin.role}) as Super admin as well, or ask another super admin to do this.`
        : `You would no longer be a super admin: with no role ticked, the super admin comes from the server's .env file (${env.length ? env.join(", ") : "not set"}).`,
    );
    return true;
  }
  return false;
}

/** Another role whose name MySQL treats as the same (case, accents, spaces). */
async function nameTaken(name, exceptId) {
  const [rows] = await pool.query(
    "SELECT id FROM roles WHERE name = ? AND id <> ? LIMIT 1",
    [String(name).trim(), exceptId == null ? -1 : exceptId]
  );
  return rows.length > 0;
}

// Get all roles
router.get("/roles", verifyToken, async (req, res) => {
  try {
    await superAdmin.refresh();
    const [rows] = await pool.query("SELECT * FROM roles ORDER BY name ASC");
    res.json(
      rows.map((r) => ({
        id: r.id,
        name: r.name,
        description: r.description,
        is_super_admin: isTicked(r), // ticked in Role Management
        super_admin: superAdmin.isSuperAdminRole(r.name), // ticked, or from .env
      })),
    );
  } catch (err) {
    console.error("❌ Failed to fetch roles:", err.message);
    res.status(500).json({ error: "Failed to fetch roles" });
  }
});

// Where the super admin comes from, for the Role Management page
router.get("/roles/super-admin", verifyToken, canManageRoles, async (req, res) => {
  res.json({ ...superAdmin.info(), you: req.admin.superAdmin });
});

//classes for user login
router.get("/classes", async (req, res) => {
  pool.useDatabase(process.env.DB_OFFICERS);
  const [classes] = await pool.query(
    'SELECT db_name as id, classname as name FROM py_payrollclass'
  );
  res.json(classes);
});

// Get all dbs
router.get("/db_classes", verifyToken, async (req, res) => {
  try {
    const [rows] = await pool.query(
      "SELECT db_name, classname FROM py_payrollclass WHERE status = 'active' ORDER BY db_name ASC"
    );
    res.json(rows);
  } catch (err) {
    console.error("❌ Failed to fetch classname:", err.message);
    res.status(500).json({ error: "Failed to fetch db_classes" });
  }
});


// ============================
// CREATE ROLE
// ============================
router.post("/roles", verifyToken, canManageRoles, async (req, res) => {
  const { name, description } = req.body;
  const tick = tickFrom(req.body.is_super_admin) === true;

  if (!name || !description)
    return res.status(400).json({ message: "Name and description required" });

  try {
    if (denySuperAdmin(req, res, "create a super-admin role", name)) return;
    if (await nameTaken(name))
      return res.status(409).json({ message: `A role called "${name}" already exists.` });
    if (tick) {
      const after = (await tickedRoles()).map((r) => r.name).concat(String(name).trim());
      if (denyTickChange(req, res, after)) return;
      await superAdmin.ensureColumn();
      await pool.query(
        "INSERT INTO roles (name, description, is_super_admin) VALUES (?, ?, 1)",
        [name, description]
      );
      await superAdmin.refresh(true);
      return res.json({ message: "Role created" });
    }
    await pool.query(
      "INSERT INTO roles (name, description) VALUES (?, ?)",
      [name, description]
    );

    res.json({ message: "Role created" });
  } catch (err) {
    console.error("POST /roles error:", err);
    res.status(500).json({ message: "Server error" });
  }
});

// ============================
// UPDATE ROLE
// ============================
router.put("/roles/:id", verifyToken, canManageRoles, async (req, res) => {
  const { id } = req.params;
  const { name, description } = req.body;
  const want = tickFrom(req.body.is_super_admin);

  if (!name || !description)
    return res.status(400).json({ message: "Name and description required" });

  try {
    const [cur] = await pool.query("SELECT * FROM roles WHERE id = ?", [id]);
    if (!cur.length) return res.status(404).json({ message: "Role not found" });
    if (denySuperAdmin(req, res, "rename a super-admin role, or give a role a super-admin name", cur[0].name, name)) return;
    if (await nameTaken(name, id))
      return res.status(409).json({ message: `A role called "${name}" already exists.` });

    const wasTicked = isTicked(cur[0]);
    const ticked = want === undefined ? wasTicked : want;
    const renamed = superAdmin.normalize(name) !== superAdmin.normalize(cur[0].name);
    if (ticked !== wasTicked || (ticked && renamed)) {
      const others = (await tickedRoles())
        .filter((r) => String(r.id) !== String(cur[0].id))
        .map((r) => r.name);
      if (denyTickChange(req, res, ticked ? others.concat(String(name).trim()) : others)) return;
    }
    if (ticked !== wasTicked) {
      await superAdmin.ensureColumn();
      await pool.query(
        "UPDATE roles SET name = ?, description = ?, is_super_admin = ? WHERE id = ?",
        [name, description, ticked ? 1 : 0, id]
      );
    } else {
      await pool.query(
        "UPDATE roles SET name = ?, description = ? WHERE id = ?",
        [name, description, id]
      );
    }
    if (ticked !== wasTicked || (ticked && renamed)) await superAdmin.refresh(true);

    res.json({ message: "Role updated" });
  } catch (err) {
    console.error("PUT /roles/:id error:", err);
    res.status(500).json({ message: "Server error" });
  }
});

// ============================
// DELETE ROLE
// ============================
router.delete("/roles/:id", verifyToken, canManageRoles, async (req, res) => {
  const { id } = req.params;

  try {
    const [cur] = await pool.query("SELECT * FROM roles WHERE id = ?", [id]);
    if (!cur.length) return res.status(404).json({ message: "Role not found" });
    if (denySuperAdmin(req, res, "delete a super-admin role", cur[0].name)) return;
    const wasTicked = isTicked(cur[0]);
    if (wasTicked) {
      const others = (await tickedRoles())
        .filter((r) => String(r.id) !== String(cur[0].id))
        .map((r) => r.name);
      if (denyTickChange(req, res, others)) return;
    }
    await pool.query("DELETE FROM roles WHERE id = ?", [id]);
    if (wasTicked) await superAdmin.refresh(true);
    res.json({ message: "Role deleted" });
  } catch (err) {
    console.error("DELETE /roles/:id error:", err);
    res.status(500).json({ message: "Server error" });
  }
});

module.exports = router;