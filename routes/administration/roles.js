// routes/roles.js
const express = require("express");
const path = require('path');
const pool = require('../../config/db');
const verifyToken = require('../../middware/authentication');
const { requireAdminMenu, denySuperAdmin } = require('../../middware/adminAuth');
const router = express.Router();

// Creating, renaming and deleting roles needs the Role Management menu, and
// only a super admin may touch a super-admin role (middware/adminAuth.js).
const canManageRoles = requireAdminMenu("role-management");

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
    const [rows] = await pool.query("SELECT id, name, description FROM roles ORDER BY name ASC");
    res.json(rows);
  } catch (err) {
    console.error("❌ Failed to fetch roles:", err.message);
    res.status(500).json({ error: "Failed to fetch roles" });
  }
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

  if (!name || !description)
    return res.status(400).json({ message: "Name and description required" });

  try {
    if (denySuperAdmin(req, res, "create a super-admin role", name)) return;
    if (await nameTaken(name))
      return res.status(409).json({ message: `A role called "${name}" already exists.` });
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

  if (!name || !description)
    return res.status(400).json({ message: "Name and description required" });

  try {
    const [cur] = await pool.query("SELECT name FROM roles WHERE id = ?", [id]);
    if (!cur.length) return res.status(404).json({ message: "Role not found" });
    if (denySuperAdmin(req, res, "rename a super-admin role, or give a role a super-admin name", cur[0].name, name)) return;
    if (await nameTaken(name, id))
      return res.status(409).json({ message: `A role called "${name}" already exists.` });
    await pool.query(
      "UPDATE roles SET name = ?, description = ? WHERE id = ?",
      [name, description, id]
    );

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
    const [cur] = await pool.query("SELECT name FROM roles WHERE id = ?", [id]);
    if (!cur.length) return res.status(404).json({ message: "Role not found" });
    if (denySuperAdmin(req, res, "delete a super-admin role", cur[0].name)) return;
    await pool.query("DELETE FROM roles WHERE id = ?", [id]);
    res.json({ message: "Role deleted" });
  } catch (err) {
    console.error("DELETE /roles/:id error:", err);
    res.status(500).json({ message: "Server error" });
  }
});

module.exports = router;